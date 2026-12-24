import { getDb, users, sessions } from "@carebridge/db-schema";
import { eq } from "drizzle-orm";

/** Absolute session lifetime regardless of activity (12 hours). */
export const ABSOLUTE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** True when the local-development auth shortcut is active. */
export const isDevAuthEnabled =
  process.env.NODE_ENV !== "production" &&
  process.env.CAREBRIDGE_DEV_AUTH === "true";

/**
 * Pure time-based check shared by request authentication and open streams.
 * Returns "idle" when the session is past its expiry, "absolute" when it is
 * older than the absolute limit, or null when it is still within both.
 */
export function sessionExpiredReason(
  session: { expires_at: string; created_at: string },
  now: number = Date.now(),
): "idle" | "absolute" | null {
  if (new Date(session.expires_at).getTime() < now) return "idle";
  if (now - new Date(session.created_at).getTime() > ABSOLUTE_SESSION_TTL_MS) {
    return "absolute";
  }
  return null;
}

/**
 * The moment a session ends no matter how it is used: the earlier of its
 * `expires_at` and `created_at` plus the absolute lifetime. Open streams use
 * this single rule to schedule their end.
 */
export function sessionHardDeadline(session: {
  expires_at: string;
  created_at: string;
}): number {
  return Math.min(
    new Date(session.expires_at).getTime(),
    new Date(session.created_at).getTime() + ABSOLUTE_SESSION_TTL_MS,
  );
}

type SessionRow = typeof sessions.$inferSelect;

/** Read-only lookup of a session that is still valid for the given user. */
async function loadValidSession(
  sessionId: string,
  userId: string,
): Promise<SessionRow | null> {
  const db = getDb();
  const sessionRows = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const session = sessionRows[0];
  if (!session || session.user_id !== userId) return null;
  if (sessionExpiredReason(session) !== null) return null;

  const userRows = await db
    .select()
    .from(users)
    .where(eq(users.id, session.user_id))
    .limit(1);
  const user = userRows[0];
  return user && user.is_active === true ? session : null;
}

/**
 * Read-only check that a session row still belongs to the given user, is
 * within its expiry limits and that the user is still active. Never writes
 * (in particular it does not touch `last_active_at`).
 */
export async function isSessionStillValid(
  sessionId: string,
  userId: string,
): Promise<boolean> {
  return (await loadValidSession(sessionId, userId)) !== null;
}

/**
 * Hard deadline (epoch ms) of a session that is currently valid for the
 * user, or null when it is not valid.
 */
export async function getSessionDeadline(
  sessionId: string,
  userId: string,
): Promise<number | null> {
  const session = await loadValidSession(sessionId, userId);
  return session ? sessionHardDeadline(session) : null;
}
