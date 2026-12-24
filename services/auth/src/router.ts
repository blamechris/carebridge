import { TRPCError, initTRPC } from "@trpc/server";
import { z } from "zod";
import type { User } from "@carebridge/shared-types";
import {
  loginSchema,
  createUserSchema,
  mfaVerifySchema,
  mfaDisableSchema,
  mfaCompleteLoginSchema,
  changePasswordSchema,
} from "@carebridge/shared-types";
import { getDb, users, sessions, auditLog } from "@carebridge/db-schema";
import { eq, ne, and, gt, asc, inArray } from "drizzle-orm";
import crypto from "node:crypto";
import {
  generateSecret,
  generateTOTP,
  verifyTOTP,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
  buildOTPAuthURI,
  buildOTPAuthQRCode,
} from "./totp.js";
import {
  consumeMFAAttempt,
  clearMFAAttempts,
  incrementWindowCounter,
} from "./mfa-rate-limit.js";
import {
  consumeLoginAttempt,
  clearFailedLogins,
} from "./login-rate-limit.js";
import {
  hashPassword,
  verifyPassword,
} from "./password.js";
import { signJWT } from "./jwt.js";
import Redis from "ioredis";
import { getRedisConnection } from "@carebridge/redis-config";
import {
  isTOTPCodeUsed,
  markTOTPCodeUsed,
} from "./totp-replay-guard.js";

// ---------- Redis connection for MFA session state ----------

let _redis: Redis | null = null;

function getRedis(): Redis {
  if (!_redis) {
    const opts = getRedisConnection();
    _redis = new Redis({
      host: opts.host,
      port: opts.port,
      password: opts.password,
      tls: opts.tls,
      lazyConnect: true,
      maxRetriesPerRequest: 3,
    });
  }
  return _redis;
}

const MFA_SESSION_KEY_PREFIX = "mfa:session:";

async function setPendingMFASession(
  mfaSessionId: string,
  userId: string,
  ttlMs: number,
): Promise<void> {
  const redis = getRedis();
  const ttlSeconds = Math.ceil(ttlMs / 1000);
  await redis.set(
    `${MFA_SESSION_KEY_PREFIX}${mfaSessionId}`,
    JSON.stringify({ userId }),
    "EX",
    ttlSeconds,
  );
}

async function getPendingMFASession(
  mfaSessionId: string,
): Promise<{ userId: string } | null> {
  const redis = getRedis();
  const data = await redis.get(`${MFA_SESSION_KEY_PREFIX}${mfaSessionId}`);
  if (!data) return null;
  return JSON.parse(data) as { userId: string };
}

async function deletePendingMFASession(mfaSessionId: string): Promise<void> {
  const redis = getRedis();
  await redis.del(`${MFA_SESSION_KEY_PREFIX}${mfaSessionId}`);
}

// ---------- tRPC setup (mirrors api-gateway's context shape) ----------

export interface Context {
  db: ReturnType<typeof getDb>;
  user: User | null;
  sessionId: string | null;
  requestId: string;
}

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "You must be logged in to access this resource.",
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const publicProcedure = t.procedure;
const protectedProcedure = t.procedure.use(isAuthenticated);

// ---------- Helpers ----------

function resolveRefreshTokenHmacKey(): string {
  const key = process.env.REFRESH_TOKEN_HMAC_KEY ?? process.env.SESSION_SECRET;
  if (key) return key;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "REFRESH_TOKEN_HMAC_KEY (or SESSION_SECRET) environment variable is required in production."
    );
  }
  console.warn(
    "[auth] REFRESH_TOKEN_HMAC_KEY and SESSION_SECRET not set; using insecure development fallback."
  );
  return "carebridge-dev-hmac-key";
}

const REFRESH_TOKEN_HMAC_KEY = resolveRefreshTokenHmacKey();

/**
 * Hash a refresh token with HMAC-SHA256 before storing it in the database.
 * The raw token is returned to the client; only the hash is persisted.
 */
function hashToken(token: string): string {
  return crypto.createHmac("sha256", REFRESH_TOKEN_HMAC_KEY).update(token).digest("hex");
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const ABSOLUTE_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours — absolute max regardless of activity

/**
 * Issue a signed JWT that wraps the internal session UUID.
 * The client stores and sends this token; the gateway verifies
 * the signature and extracts the session ID for DB revocation checks.
 */
async function issueToken(userId: string, sessionId: string, expiresAt: string): Promise<string> {
  const exp = Math.floor(new Date(expiresAt).getTime() / 1000);
  return signJWT({ sub: userId, sid: sessionId, iat: Math.floor(Date.now() / 1000), exp });
}

const MFA_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes for MFA completion
const MAX_CONCURRENT_SESSIONS = 5; // max active sessions per user

/**
 * Verify a password against a stored hash, with a backward-compat fallback
 * for legacy dev seeds that used the `hashed:<plaintext>` format.
 * In production that format is unconditionally rejected.
 */
async function checkPassword(password: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith("hashed:")) {
    // Legacy dev-seed format: never accept in production.
    if (process.env.NODE_ENV === "production") return false;
    return storedHash === `hashed:${password}`;
  }
  return verifyPassword(password, storedHash);
}

/**
 * Enforce the per-user concurrent session limit.
 *
 * Fetches all non-expired sessions for `userId` ordered oldest-first.
 * If the count is at or above MAX_CONCURRENT_SESSIONS, the oldest sessions
 * are deleted so that the count drops to MAX_CONCURRENT_SESSIONS - 1,
 * leaving room for the new session about to be inserted by the caller.
 *
 * Each evicted session generates a `session_evicted` audit log entry
 * (HIPAA § 164.312(b) — record of session lifecycle events).
 */
async function enforceSessionLimit(db: ReturnType<typeof getDb>, userId: string): Promise<void> {
  const now = new Date().toISOString();

  const activeSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.user_id, userId),
        gt(sessions.expires_at, now),
      ),
    )
    .orderBy(asc(sessions.created_at));

  const overflow = activeSessions.length - (MAX_CONCURRENT_SESSIONS - 1);
  if (overflow <= 0) return;

  const toEvict = activeSessions.slice(0, overflow).map((s) => s.id);
  await db.delete(sessions).where(inArray(sessions.id, toEvict));

  const timestamp = new Date().toISOString();
  for (const evictedSessionId of toEvict) {
    // Audit writes are best-effort: an audit_log outage must not block a
    // login (sessions have already been evicted at this point — failing the
    // mutation would leave the client locked out without rotated state).
    // Per Copilot review on PR #375.
    try {
      await db.insert(auditLog).values({
        id: crypto.randomUUID(),
        user_id: userId,
        action: "session_evicted",
        resource_type: "session",
        resource_id: evictedSessionId,
        details: JSON.stringify({
          reason: "Exceeded concurrent session limit",
          max_concurrent_sessions: MAX_CONCURRENT_SESSIONS,
        }),
        timestamp,
      });
    } catch (err) {
      console.error("[auth] audit_log insert failed for session_evicted", {
        userId,
        sessionId: evictedSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function buildUserResponse(row: {
  id: string;
  email: string;
  name: string;
  role: string;
  patient_id: string | null;
  specialty: string | null;
  department: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as User["role"],
    patient_id: row.patient_id ?? undefined,
    specialty: row.specialty ?? undefined,
    department: row.department ?? undefined,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---------- Sign-in and code-entry limits ----------

const PASSWORD_CHECK_KEY_PREFIX = "pwd:rate:";
const PASSWORD_CHECK_MAX_ATTEMPTS = 5;
const PASSWORD_CHECK_WINDOW_SECONDS = 15 * 60;

let _dummyPasswordHash: Promise<string> | null = null;

/**
 * Hash checked when no account matches the submitted email, so a missing
 * account and a wrong password take the same path. Generated once, lazily.
 */
function getDummyPasswordHash(): Promise<string> {
  if (!_dummyPasswordHash) {
    _dummyPasswordHash = hashPassword(
      crypto.randomBytes(16).toString("hex"),
    ).catch((err) => {
      // Do not keep a failed attempt; the next request tries again.
      _dummyPasswordHash = null;
      throw err;
    });
  }
  return _dummyPasswordHash;
}

/**
 * Count one code-entry attempt for the user (shared budget across the login
 * code step, mfaVerify and mfaDisable) and refuse when the budget is used.
 */
async function enforceMFACodeLimit(userId: string): Promise<void> {
  const rateLimit = await consumeMFAAttempt(userId);
  if (!rateLimit.allowed) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `Too many MFA attempts. ${retryInText(rateLimit.retryAfterMs)}`,
    });
  }
}

/** "Try again in N minute(s)." for a remaining time in milliseconds. */
function retryInText(retryAfterMs: number | undefined): string {
  const minutes = Math.max(1, Math.ceil((retryAfterMs ?? 0) / 60_000));
  return `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

// ---------- Router ----------

export const authRouter = t.router({
  /**
   * Log in with email + password.
   * If MFA is enabled, returns { requiresMFA, mfaSessionId } instead of a full session.
   */
  login: publicProcedure.input(loginSchema).mutation(async ({ input }) => {
    const db = getDb();

    // Same refusal whether or not the account exists.
    const attempt = await consumeLoginAttempt(input.email);
    if (!attempt.allowed) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: `Too many sign-in attempts. ${retryInText(attempt.retryAfterMs)}`,
      });
    }

    const userRows = await db
      .select()
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1);

    if (userRows.length === 0) {
      await checkPassword(input.password, await getDummyPasswordHash());
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Invalid email or password.",
      });
    }

    const row = userRows[0]!;

    if (!(await checkPassword(input.password, row.password_hash))) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Invalid email or password.",
      });
    }

    await clearFailedLogins(input.email);

    if (!row.is_active) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Account is deactivated.",
      });
    }

    // Check if MFA is enabled
    if (row.mfa_enabled === true) {
      const mfaSessionId = crypto.randomUUID();
      await setPendingMFASession(mfaSessionId, row.id, MFA_SESSION_TTL_MS);

      return {
        requiresMFA: true as const,
        mfaSessionId,
      };
    }

    // No MFA -- issue session directly
    await enforceSessionLimit(db, row.id);

    const sessionId = crypto.randomUUID();
    const refreshToken = crypto.randomBytes(32).toString("hex");
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

    await db.insert(sessions).values({
      id: sessionId,
      user_id: row.id,
      expires_at: expiresAt,
      created_at: now,
      last_active_at: now,
      refresh_token: hashToken(refreshToken),
    });

    return {
      user: buildUserResponse(row),
      session: {
        id: await issueToken(row.id, sessionId, expiresAt),
        user_id: row.id,
        expires_at: expiresAt,
        refresh_token: refreshToken,
      },
    };
  }),

  /**
   * Complete login for users with MFA enabled.
   * Accepts a TOTP code or a recovery code.
   */
  mfaCompleteLogin: publicProcedure
    .input(mfaCompleteLoginSchema)
    .mutation(async ({ input }) => {
      const db = getDb();
      const pending = await getPendingMFASession(input.mfaSessionId);

      // Use a single generic error for both "no pending session" and
      // "pending session references a deleted user" so an attacker cannot
      // distinguish deleted accounts from expired challenges (issue #278).
      const genericMfaChallengeError = new TRPCError({
        code: "UNAUTHORIZED",
        message: "Invalid or expired MFA challenge. Please log in again.",
      });

      if (!pending) {
        throw genericMfaChallengeError;
      }

      // Code entry is limited per account, not per login.
      await enforceMFACodeLimit(pending.userId);

      // Look up the user
      const userRows = await db
        .select()
        .from(users)
        .where(eq(users.id, pending.userId))
        .limit(1);

      if (userRows.length === 0) {
        await deletePendingMFASession(input.mfaSessionId);
        throw genericMfaChallengeError;
      }

      const row = userRows[0]!;
      const code = input.code.trim();
      let verified = false;

      // Try TOTP verification first (6-digit code)
      if (/^\d{6}$/.test(code) && row.mfa_secret) {
        // Reject replayed codes before cryptographic verification
        if (await isTOTPCodeUsed(row.id, code)) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Invalid MFA code.",
          });
        }
        verified = verifyTOTP(row.mfa_secret, code);
      }

      // Try recovery code if TOTP didn't match (format: XXXXX-XXXXX)
      if (!verified && row.recovery_codes) {
        const hashedCodes: string[] = JSON.parse(row.recovery_codes);
        const matchIdx = verifyRecoveryCode(code, hashedCodes);

        if (matchIdx >= 0) {
          // Remove the used code. The write only applies if the list is
          // still the one that was read, so a code is spent once even when
          // two requests present it together.
          hashedCodes.splice(matchIdx, 1);
          const updated = await db
            .update(users)
            .set({
              recovery_codes: JSON.stringify(hashedCodes),
              updated_at: new Date().toISOString(),
            })
            .where(
              and(
                eq(users.id, row.id),
                eq(users.recovery_codes, row.recovery_codes),
              ),
            )
            .returning({ id: users.id });
          verified = updated.length > 0;
        }
      }

      if (!verified) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Invalid MFA code.",
        });
      }

      // Mark TOTP code as used to prevent replay attacks
      if (/^\d{6}$/.test(code)) {
        await markTOTPCodeUsed(row.id, code);
      }

      // Successful verification -- clear rate-limit history and pending session
      await clearMFAAttempts(row.id);
      await deletePendingMFASession(input.mfaSessionId);

      // Create real session (evict oldest if at concurrent limit first)
      await enforceSessionLimit(db, row.id);

      const sessionId = crypto.randomUUID();
      const refreshToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

      const now = new Date().toISOString();
      await db.insert(sessions).values({
        id: sessionId,
        user_id: row.id,
        expires_at: expiresAt,
        created_at: now,
        last_active_at: now,
        refresh_token: hashToken(refreshToken),
      });

      return {
        user: buildUserResponse(row),
        session: {
          id: await issueToken(row.id, sessionId, expiresAt),
          user_id: row.id,
          expires_at: expiresAt,
          refresh_token: refreshToken,
        },
      };
    }),

  /**
   * Log out -- deletes only the caller's current session row (ctx.sessionId).
   */
  logout: protectedProcedure.mutation(async ({ ctx }) => {
    const db = getDb();

    if (ctx.sessionId) {
      // Delete only the current session, preserving all other active sessions.
      const removed = await db
        .delete(sessions)
        .where(and(eq(sessions.id, ctx.sessionId), eq(sessions.user_id, ctx.user.id)))
        .returning({ id: sessions.id });

      // Nothing to record when the session was already gone.
      if (removed.length === 0) {
        return { success: true };
      }

      // Audit log for session logout (HIPAA § 164.312(b)).
      // Best-effort: don't fail logout if the audit insert throws — the
      // session has already been deleted, so a thrown error would surface
      // a confusing "logout failed" to the client even though it succeeded.
      // Per Copilot review on PR #375.
      try {
        await db.insert(auditLog).values({
          id: crypto.randomUUID(),
          user_id: ctx.user.id,
          action: "session_logout",
          resource_type: "session",
          resource_id: ctx.sessionId,
          details: JSON.stringify({ reason: "User-initiated logout" }),
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        console.error("[auth] audit_log insert failed for session_logout", {
          userId: ctx.user.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { success: true };
  }),

  /**
   * Exchange a refresh token for a new session + refresh token pair.
   *
   * The session row is rotated in a single statement (new id and refresh
   * token, same row), so each refresh token is single-use and the session
   * never has a gap in which it does not exist. The sign-in time
   * (`created_at`) is preserved, so refresh cannot extend a session past
   * ABSOLUTE_SESSION_TTL_MS from the original login.
   */
  refreshSession: publicProcedure
    .input(z.object({ refresh_token: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const db = getDb();

      const hashedInput = hashToken(input.refresh_token);

      const sessionRows = await db
        .select()
        .from(sessions)
        .where(eq(sessions.refresh_token, hashedInput))
        .limit(1);

      if (sessionRows.length === 0) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid refresh token." });
      }

      const session = sessionRows[0]!;

      // The absolute session limit counts from the original sign-in.
      const signedInAt = new Date(session.created_at).getTime();
      if (Date.now() - signedInAt > ABSOLUTE_SESSION_TTL_MS) {
        await db.delete(sessions).where(eq(sessions.id, session.id));
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Session has expired. Please log in again.",
        });
      }

      const userRows = await db
        .select()
        .from(users)
        .where(eq(users.id, session.user_id))
        .limit(1);

      if (userRows.length === 0 || !userRows[0]!.is_active) {
        await db.delete(sessions).where(eq(sessions.id, session.id));
        throw new TRPCError({ code: "UNAUTHORIZED", message: "User not found or inactive." });
      }

      const row = userRows[0]!;

      const newSessionId = crypto.randomUUID();
      const newRefreshToken = crypto.randomBytes(32).toString("hex");
      const now = new Date().toISOString();
      const expiresAt = new Date(
        Math.min(Date.now() + SESSION_TTL_MS, signedInAt + ABSOLUTE_SESSION_TTL_MS),
      ).toISOString();

      // Rotate in one statement. The row always exists (under the old id or
      // the new one), so a sign-out-everywhere or password change either runs
      // before this update (it matches nothing) or after it (the rotated row
      // is removed). If the row is gone or the token was already rotated,
      // nothing is issued.
      const rotated = await db
        .update(sessions)
        .set({
          id: newSessionId,
          refresh_token: hashToken(newRefreshToken),
          expires_at: expiresAt,
          last_active_at: now,
        })
        .where(and(eq(sessions.id, session.id), eq(sessions.refresh_token, hashedInput)))
        .returning({ id: sessions.id });
      if (rotated.length === 0) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid refresh token." });
      }

      // Audit log for session refresh / rotation (HIPAA § 164.312(b)).
      // Best-effort: don't fail the rotation if audit_log is unavailable —
      // the new session has already been issued and the client needs the
      // rotated credentials in the response. Per Copilot review on PR #375.
      try {
        await db.insert(auditLog).values({
          id: crypto.randomUUID(),
          user_id: row.id,
          action: "session_refreshed",
          resource_type: "session",
          resource_id: session.id,
          details: JSON.stringify({
            old_session_id: session.id,
            new_session_id: newSessionId,
            reason: "Refresh-token rotation",
          }),
          timestamp: now,
        });
      } catch (err) {
        console.error("[auth] audit_log insert failed for session_refreshed", {
          userId: row.id,
          oldSessionId: session.id,
          newSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      return {
        user: buildUserResponse(row),
        session: {
          id: await issueToken(row.id, newSessionId, expiresAt),
          user_id: row.id,
          expires_at: expiresAt,
          refresh_token: newRefreshToken,
        },
      };
    }),

  /**
   * Revoke all sessions for the authenticated user (e.g. "log out everywhere").
   */
  revokeAllSessions: protectedProcedure.mutation(async ({ ctx }) => {
    const db = getDb();
    const deleted = await db
      .delete(sessions)
      .where(eq(sessions.user_id, ctx.user.id))
      .returning({ id: sessions.id });
    return { revokedCount: deleted.length };
  }),

  /**
   * Return the currently authenticated user.
   */
  me: protectedProcedure.query(({ ctx }) => {
    return ctx.user;
  }),

  /**
   * Create a new user account. Requires an authenticated admin caller.
   */
  createUser: protectedProcedure.input(createUserSchema).mutation(async ({ ctx, input }) => {
    if (ctx.user.role !== "admin") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only admins can create user accounts.",
      });
    }

    const db = getDb();

    // Check for duplicate email.
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1);

    if (existing.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "A user with this email already exists.",
      });
    }

    const now = new Date().toISOString();
    const userId = crypto.randomUUID();

    await db.insert(users).values({
      id: userId,
      email: input.email,
      password_hash: await hashPassword(input.password),
      name: input.name,
      role: input.role,
      specialty: input.specialty ?? null,
      department: input.department ?? null,
      is_active: true,
      created_at: now,
      updated_at: now,
    });

    const user: User = {
      id: userId,
      email: input.email,
      name: input.name,
      role: input.role,
      specialty: input.specialty,
      department: input.department,
      is_active: true,
      created_at: now,
      updated_at: now,
    };

    return user;
  }),

  /**
   * Change the authenticated user's password.
   * Requires the current password for verification. On success, all other
   * sessions are revoked so that stolen tokens are invalidated.
   */
  changePassword: protectedProcedure
    .input(changePasswordSchema)
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // Fetch the stored password hash.
      const rows = await db
        .select({ password_hash: users.password_hash })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      if (rows.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
      }

      const row = rows[0]!;

      // Checking the current password is limited per account.
      const attempt = await incrementWindowCounter(
        `${PASSWORD_CHECK_KEY_PREFIX}${ctx.user.id}`,
        PASSWORD_CHECK_MAX_ATTEMPTS,
        PASSWORD_CHECK_WINDOW_SECONDS,
      );
      if (!attempt.allowed) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `Too many attempts. ${retryInText(attempt.retryAfterMs)}`,
        });
      }

      // Verify current password.
      if (!(await checkPassword(input.currentPassword, row.password_hash))) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Current password is incorrect.",
        });
      }
      await getRedis().del(`${PASSWORD_CHECK_KEY_PREFIX}${ctx.user.id}`);

      // Reject the new password if it matches the current one.
      if (input.currentPassword === input.newPassword) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "New password must differ from the current password.",
        });
      }

      // Hash and persist the new password.
      const newHash = await hashPassword(input.newPassword);
      const now = new Date().toISOString();

      await db
        .update(users)
        .set({ password_hash: newHash, updated_at: now })
        .where(eq(users.id, ctx.user.id));

      // Revoke all *other* sessions for this user in one statement; the
      // caller's current session (if any) is kept.
      const revoked = await db
        .delete(sessions)
        .where(
          ctx.sessionId
            ? and(eq(sessions.user_id, ctx.user.id), ne(sessions.id, ctx.sessionId))
            : eq(sessions.user_id, ctx.user.id),
        )
        .returning({ id: sessions.id });

      // Audit log for password change (HIPAA § 164.312(b)).
      try {
        await db.insert(auditLog).values({
          id: crypto.randomUUID(),
          user_id: ctx.user.id,
          action: "password_changed",
          resource_type: "user",
          resource_id: ctx.user.id,
          details: JSON.stringify({
            sessions_revoked: revoked.length,
          }),
          timestamp: now,
        });
      } catch (err) {
        console.error("[auth] audit_log insert failed for password_changed", {
          userId: ctx.user.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      return { success: true };
    }),

  // ---------- MFA management (protected) ----------

  /**
   * Begin MFA setup -- generates a TOTP secret and recovery codes.
   * Does NOT enable MFA yet; call mfa.verify to confirm and activate.
   */
  mfaSetup: protectedProcedure.mutation(async ({ ctx }) => {
    const db = getDb();

    // Prevent overwriting an active MFA configuration
    const existing = await db
      .select({ mfa_enabled: users.mfa_enabled })
      .from(users)
      .where(eq(users.id, ctx.user.id))
      .limit(1);

    if (existing[0]?.mfa_enabled === true) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "MFA is already enabled. Disable MFA first before re-configuring.",
      });
    }

    const secret = generateSecret();
    const recoveryCodes = generateRecoveryCodes();
    const hashedCodes = recoveryCodes.map(hashRecoveryCode);

    // Build the URI and generate the QR code BEFORE persisting any MFA
    // material. If buildOTPAuthQRCode rejects (e.g. encoder error) after
    // the DB write, the user would have a stored secret they can never
    // see — non-idempotent partial state. Per Copilot review on PR #380.
    const uri = buildOTPAuthURI(secret, ctx.user.email);
    // Generate the QR code locally so the TOTP secret never leaves the
    // server via a third-party QR image URL. See issue #280.
    const qrCodeDataUrl = await buildOTPAuthQRCode(uri);

    // Now persist secret and hashed recovery codes (MFA still not enabled).
    await db
      .update(users)
      .set({
        mfa_secret: secret,
        recovery_codes: JSON.stringify(hashedCodes),
        updated_at: new Date().toISOString(),
      })
      .where(eq(users.id, ctx.user.id));

    return {
      secret,
      uri,
      qrCodeDataUrl,
      recoveryCodes,
    };
  }),

  /**
   * Verify a TOTP code and enable MFA.
   * Must be called after mfaSetup with a valid code from the authenticator app.
   */
  mfaVerify: protectedProcedure
    .input(mfaVerifySchema)
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // Fetch the stored (but not yet enabled) secret
      const rows = await db
        .select({ mfa_secret: users.mfa_secret, mfa_enabled: users.mfa_enabled })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      const row = rows[0];
      if (!row?.mfa_secret) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "MFA setup has not been initiated. Call mfaSetup first.",
        });
      }
      if (row.mfa_enabled === true) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "MFA is already enabled.",
        });
      }

      // Only a code that is going to be checked counts as an attempt.
      await enforceMFACodeLimit(ctx.user.id);

      // Reject replayed TOTP codes
      if (await isTOTPCodeUsed(ctx.user.id, input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid TOTP code. Please try again.",
        });
      }

      if (!verifyTOTP(row.mfa_secret, input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid TOTP code. Please try again.",
        });
      }

      // Mark TOTP code as used to prevent replay attacks
      await markTOTPCodeUsed(ctx.user.id, input.code);
      await clearMFAAttempts(ctx.user.id);

      // Enable MFA
      await db
        .update(users)
        .set({
          mfa_enabled: true,
          updated_at: new Date().toISOString(),
        })
        .where(eq(users.id, ctx.user.id));

      return {
        enabled: true as const,
      };
    }),

  /**
   * Disable MFA. Requires a valid TOTP code.
   */
  mfaDisable: protectedProcedure
    .input(mfaDisableSchema)
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // Fetch the stored secret
      const rows = await db
        .select({ mfa_secret: users.mfa_secret, mfa_enabled: users.mfa_enabled })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      const row = rows[0];
      if (!row?.mfa_secret || row.mfa_enabled !== true) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "MFA is not currently enabled.",
        });
      }

      // Only a code that is going to be checked counts as an attempt.
      await enforceMFACodeLimit(ctx.user.id);

      // Reject replayed TOTP codes
      if (await isTOTPCodeUsed(ctx.user.id, input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid TOTP code.",
        });
      }

      if (!verifyTOTP(row.mfa_secret, input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid TOTP code.",
        });
      }

      // Mark TOTP code as used to prevent replay attacks
      await markTOTPCodeUsed(ctx.user.id, input.code);
      await clearMFAAttempts(ctx.user.id);

      // Disable MFA and clear secrets
      await db
        .update(users)
        .set({
          mfa_enabled: false,
          mfa_secret: null,
          recovery_codes: null,
          updated_at: new Date().toISOString(),
        })
        .where(eq(users.id, ctx.user.id));

      return { disabled: true };
    }),
});

export type AuthRouter = typeof authRouter;
