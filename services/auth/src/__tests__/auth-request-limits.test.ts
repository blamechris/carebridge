import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMockDb, type MockDb } from "@carebridge/test-utils";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const redisStore = vi.hoisted(
  () => new Map<string, { value: string; expiresAt: number }>(),
);

vi.mock("ioredis", async () => {
  const { createMockRedisClass } = await import("./helpers/mock-redis.js");
  return { default: createMockRedisClass(redisStore) };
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

const verifyTOTPSpy = vi.hoisted(() => vi.fn((_secret: string, _code: string) => false));
const verifyRecoveryCodeSpy = vi.hoisted(() =>
  vi.fn((code: string, hashed: string[]) => hashed.indexOf(code)),
);
vi.mock("../totp.js", () => ({
  generateSecret: () => "secret",
  generateTOTP: () => "000000",
  verifyTOTP: verifyTOTPSpy,
  generateRecoveryCodes: () => [],
  hashRecoveryCode: (c: string) => c,
  verifyRecoveryCode: verifyRecoveryCodeSpy,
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
const { mockRedisControl } = await import("./helpers/mock-redis.js");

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
  verifyTOTPSpy.mockImplementation(() => false);
  db = createMockDb();
});

afterEach(() => {
  mockRedisControl.rejectAll = false;
});

const loginKeys = () => [...redisStore.keys()].filter((k) => k.startsWith("login:failed:"));
const mfaKeys = () => [...redisStore.keys()].filter((k) => k.startsWith("mfa:rate:"));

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
      message: "Too many sign-in attempts. Try again in 15 minutes.",
    });
  });

  it("counts the email exactly as the account lookup receives it", async () => {
    for (let i = 0; i < 10; i++) await failedLogin(EMAIL);
    expect(await failedLogin(EMAIL.toUpperCase())).toBe("UNAUTHORIZED");
    expect(loginKeys()).toHaveLength(2);
  });

  it("the counter has an expiry after the first attempt", async () => {
    await failedLogin();
    const [key] = loginKeys();
    expect(redisStore.get(key!)!.expiresAt).toBeLessThan(Infinity);
  });

  it("fails the request when the counter store rejects", async () => {
    mockRedisControl.rejectAll = true;
    db.willSelect([userRow()]);
    await expect(
      caller().login({ email: EMAIL, password: "right-password" }),
    ).rejects.toThrow();
    expect(verifyPasswordSpy).not.toHaveBeenCalled();
  });

  it("15 attempts started together: exactly 10 reach the password check", async () => {
    for (let i = 0; i < 15; i++) db.willSelect([userRow()]);
    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        caller()
          .login({ email: EMAIL, password: "wrong-password" })
          .then(
            () => "ok",
            (e: { code: string }) => e.code,
          ),
      ),
    );
    expect(verifyPasswordSpy).toHaveBeenCalledTimes(10);
    expect(results.filter((c) => c === "TOO_MANY_REQUESTS")).toHaveLength(5);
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
    expect(loginKeys()).toHaveLength(0);
    for (let i = 0; i < 9; i++) {
      expect(await failedLogin()).toBe("UNAUTHORIZED");
    }
  });

  it("unknown email: same error, one password check, same lock", async () => {
    vi.resetModules();
    const fresh = (await import("../router.js")).authRouter;
    const freshCaller = () =>
      fresh.createCaller({
        db: {} as never,
        user: null,
        sessionId: null,
        requestId: "req",
      });
    const missing = () => {
      db.willSelect([]);
      return freshCaller()
        .login({ email: "nobody@example.test", password: "some-password" })
        .catch((e) => e);
    };
    expect((await missing()).code).toBe("UNAUTHORIZED");
    expect(verifyPasswordSpy).toHaveBeenCalledTimes(1);
    expect(hashPasswordSpy).toHaveBeenCalledTimes(1);

    const err = await missing();
    expect(err.message).toBe("Invalid email or password.");
    // Dummy hash generated once, reused.
    expect(hashPasswordSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 8; i++) await missing();
    expect(await missing()).toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "Too many sign-in attempts. Try again in 15 minutes.",
    });
  });

  it("a failed hash generation is retried on the next request", async () => {
    vi.resetModules();
    const fresh = (await import("../router.js")).authRouter;
    const attempt = () => {
      db.willSelect([]);
      return fresh
        .createCaller({ db: {} as never, user: null, sessionId: null, requestId: "r" })
        .login({ email: "nobody@example.test", password: "some-password" })
        .catch((e) => e);
    };
    hashPasswordSpy.mockRejectedValueOnce(new Error("hash unavailable"));
    expect((await attempt()).message).toBe("hash unavailable");
    expect((await attempt()).code).toBe("UNAUTHORIZED");
    expect(hashPasswordSpy).toHaveBeenCalledTimes(2);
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
    db.willSelect([{ mfa_secret: "secret", mfa_enabled: false }]);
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
    db.willSelect([{ mfa_secret: "secret", mfa_enabled: true }]);
    await expect(
      caller(USER_ID).mfaDisable({ code: "123456" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("shares one budget between mfaCompleteLogin and mfaVerify", async () => {
    const a = await newMfaSession();
    for (let i = 0; i < 3; i++) expect(await tryCode(a)).toBe("UNAUTHORIZED");
    for (let i = 0; i < 2; i++) {
      db.willSelect([{ mfa_secret: "secret", mfa_enabled: false }]);
      await caller(USER_ID).mfaVerify({ code: "123456" }).catch(() => {});
    }
    expect(await tryCode(a)).toBe("TOO_MANY_REQUESTS");
    db.reset();
    db.willSelect([{ mfa_secret: "secret", mfa_enabled: false }]);
    await expect(
      caller(USER_ID).mfaVerify({ code: "123456" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("mfaVerify before setup and mfaDisable with MFA off use no budget", async () => {
    db.willSelect([{ mfa_secret: null, mfa_enabled: false }]);
    await expect(
      caller(USER_ID).mfaVerify({ code: "123456" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("not been initiated") });
    db.willSelect([{ mfa_secret: "secret", mfa_enabled: false }]);
    await expect(
      caller(USER_ID).mfaDisable({ code: "123456" }),
    ).rejects.toMatchObject({ message: "MFA is not currently enabled." });
    expect(mfaKeys()).toHaveLength(0);
  });

  it("mfaVerify on an account with MFA already enabled is refused before counting", async () => {
    db.willSelect([{ mfa_secret: "secret", mfa_enabled: true }]);
    await expect(
      caller(USER_ID).mfaVerify({ code: "123456" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MFA is already enabled." });
    expect(mfaKeys()).toHaveLength(0);
  });

  describe("a correct code clears the stored count", () => {
    const spend = async () => {
      db.willSelect([{ mfa_secret: "secret", mfa_enabled: true }]);
      await caller(USER_ID).mfaDisable({ code: "000000" }).catch(() => {});
      expect(mfaKeys()).toHaveLength(1);
    };

    it("mfaCompleteLogin", async () => {
      const a = await newMfaSession();
      await spend();
      verifyTOTPSpy.mockImplementation(() => true);
      db.willSelect([userRow()]);
      db.willSelect([]);
      await caller().mfaCompleteLogin({ mfaSessionId: a, code: "123456" });
      expect(mfaKeys()).toHaveLength(0);
    });

    it("mfaVerify", async () => {
      await spend();
      verifyTOTPSpy.mockImplementation(() => true);
      db.willSelect([{ mfa_secret: "secret", mfa_enabled: false }]);
      await caller(USER_ID).mfaVerify({ code: "123456" });
      expect(mfaKeys()).toHaveLength(0);
    });

    it("mfaDisable", async () => {
      await spend();
      verifyTOTPSpy.mockImplementation(() => true);
      db.willSelect([{ mfa_secret: "secret", mfa_enabled: true }]);
      await caller(USER_ID).mfaDisable({ code: "123456" });
      expect(mfaKeys()).toHaveLength(0);
    });
  });

  it("a recovery code used by two requests at once succeeds for one", async () => {
    const withCodes = userRow({
      mfa_secret: null,
      recovery_codes: JSON.stringify(["RC-1", "RC-2"]),
    });
    db.willSelect([withCodes]);
    const a = (await caller().login({ email: EMAIL, password: "right-password" })) as {
      mfaSessionId: string;
    };
    db.willSelect([withCodes]);
    const b = (await caller().login({ email: EMAIL, password: "right-password" })) as {
      mfaSessionId: string;
    };
    // Both requests read the same list; only one write finds it unchanged.
    db.willSelect([withCodes]);
    db.willSelect([withCodes]);
    db.willSelect([]);
    db.willSelect([]);
    db.willUpdate([{ id: USER_ID }]);
    db.willUpdate([]);

    const results = await Promise.all(
      [a, b].map((s) =>
        caller()
          .mfaCompleteLogin({ mfaSessionId: s.mfaSessionId, code: "RC-1" })
          .then(
            () => "ok",
            (e: { message: string }) => e.message,
          ),
      ),
    );
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results).toContain("Invalid MFA code.");
    expect(JSON.stringify(db.update.calls[0]!.chainArgs)).toContain(
      '"col":"users.recovery_codes","val":"[\\"RC-1\\",\\"RC-2\\"]"',
    );
  });
});
