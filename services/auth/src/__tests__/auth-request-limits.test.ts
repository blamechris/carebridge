import { describe, it, expect, beforeEach, vi } from "vitest";
import { createMockDb, type MockDb } from "@carebridge/test-utils";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const redisStore = vi.hoisted(
  () => new Map<string, { value: string; expiresAt: number }>(),
);

vi.mock("ioredis", () => {
  const live = (key: string) => {
    const entry = redisStore.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      redisStore.delete(key);
      return undefined;
    }
    return entry;
  };
  class MockRedis {
    async get(key: string) {
      return live(key)?.value ?? null;
    }
    async set(key: string, value: string, _m?: string, ttl?: number) {
      redisStore.set(key, {
        value,
        expiresAt: ttl ? Date.now() + ttl * 1000 : Infinity,
      });
      return "OK";
    }
    async incr(key: string) {
      const entry = live(key);
      const next = Number(entry?.value ?? 0) + 1;
      redisStore.set(key, {
        value: String(next),
        expiresAt: entry?.expiresAt ?? Infinity,
      });
      return next;
    }
    async expire(key: string, seconds: number) {
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + seconds * 1000;
      return 1;
    }
    async ttl(key: string) {
      const entry = live(key);
      if (!entry) return -2;
      if (entry.expiresAt === Infinity) return -1;
      return Math.ceil((entry.expiresAt - Date.now()) / 1000);
    }
    async del(...keys: string[]) {
      let n = 0;
      for (const k of keys) if (redisStore.delete(k)) n++;
      return n;
    }
  }
  return { default: MockRedis };
});

vi.mock("@carebridge/redis-config", () => ({
  getRedisConnection: () => ({
    host: "localhost",
    port: 6379,
    password: undefined,
    tls: undefined,
  }),
}));

let db: MockDb;

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => db,
  users: {
    id: "users.id",
    email: "users.email",
    mfa_enabled: "users.mfa_enabled",
    mfa_secret: "users.mfa_secret",
    recovery_codes: "users.recovery_codes",
  },
  sessions: { id: "sessions.id", user_id: "sessions.user_id" },
  auditLog: {},
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown) => ({ op: "eq", col, val }),
  and: (...args: unknown[]) => ({ op: "and", args }),
  gt: (col: string, val: unknown) => ({ op: "gt", col, val }),
  asc: (col: string) => ({ op: "asc", col }),
  inArray: (col: string, vals: unknown[]) => ({ op: "inArray", col, vals }),
}));

const verifyPasswordSpy = vi.hoisted(() =>
  vi.fn(async (pw: string, hash: string) => hash === `h:${pw}`),
);
const hashPasswordSpy = vi.hoisted(() =>
  vi.fn(async (pw: string) => `h:${pw}`),
);
vi.mock("../password.js", () => ({
  hashPassword: hashPasswordSpy,
  verifyPassword: verifyPasswordSpy,
}));

vi.mock("../totp.js", () => ({
  generateSecret: () => "secret",
  generateTOTP: () => "000000",
  verifyTOTP: () => false,
  generateRecoveryCodes: () => [],
  hashRecoveryCode: (c: string) => c,
  verifyRecoveryCode: () => -1,
  buildOTPAuthURI: () => "",
  buildOTPAuthQRCode: async () => "",
}));

vi.mock("../totp-replay-guard.js", () => ({
  isTOTPCodeUsed: async () => false,
  markTOTPCodeUsed: async () => undefined,
}));

process.env.JWT_SECRET = "test-jwt-secret";
process.env.SESSION_SECRET = "test-session-secret";

const { authRouter } = await import("../router.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EMAIL = "pat@example.test";
const USER_ID = "user-1";

function caller(userId: string | null = null) {
  return authRouter.createCaller({
    db: {} as never,
    user: userId ? ({ id: userId } as never) : null,
    sessionId: userId ? "sess-1" : null,
    requestId: "req",
  });
}

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: EMAIL,
    name: "Pat",
    role: "nurse",
    specialty: null,
    department: null,
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    password_hash: "h:right-password",
    mfa_enabled: true,
    mfa_secret: "secret",
    recovery_codes: null,
    ...overrides,
  };
}

async function failedLogin(email = EMAIL, row: unknown[] = [userRow()]) {
  db.willSelect(row);
  return caller()
    .login({ email, password: "wrong-password" })
    .then(
      () => "ok",
      (e: { code: string }) => e.code,
    );
}

const MFA_UUID_1 = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  redisStore.clear();
  vi.clearAllMocks();
  db = createMockDb();
});

// ---------------------------------------------------------------------------
// Sign-in limit
// ---------------------------------------------------------------------------

describe("login: failed sign-ins are counted per account", () => {
  it("refuses the 11th attempt for an email after 10 failures", async () => {
    for (let i = 0; i < 10; i++) {
      expect(await failedLogin()).toBe("UNAUTHORIZED");
    }
    db.willSelect([userRow()]);
    await expect(
      caller().login({ email: EMAIL, password: "right-password" }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "Too many sign-in attempts. Try again later.",
    });
  });

  it("treats a differently-cased email as the same account", async () => {
    for (let i = 0; i < 10; i++) await failedLogin(EMAIL);
    await expect(
      caller().login({ email: EMAIL.toUpperCase(), password: "some-password" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("does not store the email in the key", async () => {
    await failedLogin();
    const keys = [...redisStore.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain("pat");
    expect(keys[0]).toMatch(/^login:failed:[0-9a-f]{64}$/);
  });

  it("a successful password check resets the count", async () => {
    for (let i = 0; i < 9; i++) await failedLogin();
    db.willSelect([userRow()]);
    const ok = await caller().login({
      email: EMAIL,
      password: "right-password",
    });
    expect(ok).toMatchObject({ requiresMFA: true });
    for (let i = 0; i < 9; i++) {
      expect(await failedLogin()).toBe("UNAUTHORIZED");
    }
  });

  it("unknown email: same error, one password check, same lock", async () => {
    expect(await failedLogin("nobody@example.test", [])).toBe("UNAUTHORIZED");
    expect(verifyPasswordSpy).toHaveBeenCalledTimes(1);
    expect(hashPasswordSpy).toHaveBeenCalledTimes(1);

    db.willSelect([]);
    const err = await caller()
      .login({ email: "nobody@example.test", password: "some-password" })
      .catch((e) => e);
    expect(err.message).toBe("Invalid email or password.");
    // Dummy hash generated once, reused.
    expect(hashPasswordSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 8; i++) await failedLogin("nobody@example.test", []);
    db.willSelect([]);
    await expect(
      caller().login({ email: "nobody@example.test", password: "some-password" }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "Too many sign-in attempts. Try again later.",
    });
  });
});

// ---------------------------------------------------------------------------
// Code-entry limit
// ---------------------------------------------------------------------------

describe("code entry is limited per account", () => {
  async function newMfaSession(): Promise<string> {
    db.willSelect([userRow()]);
    const res = await caller().login({
      email: EMAIL,
      password: "right-password",
    });
    return (res as { mfaSessionId: string }).mfaSessionId;
  }

  async function tryCode(mfaSessionId: string) {
    db.willSelect([userRow()]);
    return caller()
      .mfaCompleteLogin({ mfaSessionId, code: "123456" })
      .then(
        () => "ok",
        (e: { code: string }) => e.code,
      );
  }

  it("the budget carries across two logins for the same user", async () => {
    const a = await newMfaSession();
    const b = await newMfaSession();
    expect(a).not.toBe(b);
    for (let i = 0; i < 3; i++) expect(await tryCode(a)).toBe("UNAUTHORIZED");
    for (let i = 0; i < 2; i++) expect(await tryCode(b)).toBe("UNAUTHORIZED");
    expect(await tryCode(b)).toBe("TOO_MANY_REQUESTS");
    expect(await tryCode(a)).toBe("TOO_MANY_REQUESTS");
  });

  it("an unknown challenge keeps its existing error and uses no budget", async () => {
    await expect(
      caller().mfaCompleteLogin({ mfaSessionId: MFA_UUID_1, code: "123456" }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "Invalid or expired MFA challenge. Please log in again.",
    });
    expect([...redisStore.keys()].some((k) => k.startsWith("mfa:rate:"))).toBe(
      false,
    );
  });

  it("mfaVerify refuses after the limit", async () => {
    for (let i = 0; i < 5; i++) {
      db.willSelect([{ mfa_secret: "secret" }]);
      await expect(
        caller(USER_ID).mfaVerify({ code: "123456" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(
      caller(USER_ID).mfaVerify({ code: "123456" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("mfaDisable shares the per-user budget", async () => {
    for (let i = 0; i < 3; i++) {
      db.willSelect([{ mfa_secret: "secret" }]);
      await caller(USER_ID).mfaVerify({ code: "123456" }).catch(() => {});
    }
    for (let i = 0; i < 2; i++) {
      db.willSelect([{ mfa_secret: "secret", mfa_enabled: true }]);
      await expect(
        caller(USER_ID).mfaDisable({ code: "123456" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(
      caller(USER_ID).mfaDisable({ code: "123456" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });
});
