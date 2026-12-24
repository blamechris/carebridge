import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";

vi.hoisted(() => {
  process.env.REFRESH_TOKEN_HMAC_KEY = "test-refresh-hmac-key";
});

function hashRefresh(token: string): string {
  return crypto
    .createHmac("sha256", "test-refresh-hmac-key")
    .update(token)
    .digest("hex");
}

// ---------------------------------------------------------------------------
// Mocks — set up before importing the module under test
// ---------------------------------------------------------------------------

// In-memory sessions table (list of rows)
interface SessionRow {
  id: string;
  user_id: string;
  expires_at: string;
  created_at: string;
  last_active_at?: string | null;
  refresh_token?: string | null;
}

const SESSIONS_TABLE = vi.hoisted(() => ({
  id: "sessions.id",
  user_id: "sessions.user_id",
  refresh_token: "sessions.refresh_token",
  expires_at: "sessions.expires_at",
  created_at: "sessions.created_at",
  last_active_at: "sessions.last_active_at",
}));

const sessionsStore: SessionRow[] = [];
const usersStore: Array<{
  id: string;
  email: string;
  name: string;
  role: string;
  specialty: string | null;
  department: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  password_hash: string;
  mfa_enabled: boolean;
}> = [];

const insertedAuditEntries: Array<Record<string, unknown>> = [];

// Chainable fluent query builder
function selectBuilder(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  // Allow awaiting the chain directly (some code paths do)
  (chain as unknown as { then: unknown }).then = (
    resolve: (v: unknown) => unknown,
  ) => Promise.resolve(rows).then(resolve);
  return chain;
}

// Predicate matchers for our fake where(): we record the most recent predicate.
let lastPredicate: unknown = null;
let lastDeletePredicate: unknown = null;

// Evaluate the drizzle-orm mock predicates against an in-memory row.
type Pred = {
  op?: string;
  col?: unknown;
  val?: unknown;
  args?: Pred[];
  values?: unknown[];
} | null;

function matches(pred: Pred, row: Record<string, unknown>): boolean {
  if (!pred) return true;
  const field = () => row[String(pred.col).split(".")[1]!];
  switch (pred.op) {
    case "eq":
      return field() === pred.val;
    case "ne":
      return field() !== pred.val;
    case "gt":
      return String(field()) > String(pred.val);
    case "and":
      return (pred.args ?? []).every((a) => matches(a, row));
    case "inArray":
      return (pred.values ?? []).includes(field());
    default:
      throw new Error(`mock db: unsupported predicate operator ${String(pred.op)}`);
  }
}

const mockDb = {
  select: vi.fn((_shape?: unknown) => {
    // Decide which table is being queried by inspecting the next .from() call.
    // We'll stash a holder and resolve in .from().
    const holder: Record<string, unknown> = {};
    holder.from = vi.fn((table: unknown) => {
      const source: readonly object[] =
        table === SESSIONS_TABLE
          ? sessionsStore
          : table === "USERS_TABLE"
            ? usersStore
            : [];
      // A result set is a snapshot: later writes to the store must not
      // change rows a caller has already read.
      const rows: Record<string, unknown>[] = source.map((r) => ({ ...r }));
      // Build a nested chain that supports .where().limit() or .where().orderBy()
      const nested: Record<string, unknown> = {};
      let filtered = rows;
      nested.where = vi.fn((_pred: unknown) => {
        lastPredicate = _pred;
        if (table === SESSIONS_TABLE) {
          filtered = filtered.filter((r) => matches(_pred as Pred, r));
        }
        return nested;
      });
      nested.orderBy = vi.fn(() => nested);
      nested.limit = vi.fn(() => Promise.resolve(filtered));
      (nested as unknown as { then: unknown }).then = (
        resolve: (v: unknown) => unknown,
      ) => Promise.resolve(filtered).then(resolve);
      return nested;
    });
    return holder;
  }),
  insert: vi.fn((table: unknown) => ({
    values: vi.fn((values: Record<string, unknown>) => {
      if (table === "AUDIT_LOG_TABLE") {
        insertedAuditEntries.push(values);
      } else if (table === SESSIONS_TABLE) {
        sessionsStore.push(values as unknown as SessionRow);
      }
      // Support .catch() — return a promise
      const p = Promise.resolve();
      return p;
    }),
  })),
  delete: vi.fn((table: unknown) => ({
    where: vi.fn((_pred: Pred) => {
      lastDeletePredicate = _pred;
      const removed: SessionRow[] = [];
      if (table === SESSIONS_TABLE) {
        for (let i = sessionsStore.length - 1; i >= 0; i--) {
          if (matches(_pred, sessionsStore[i] as unknown as Record<string, unknown>)) {
            removed.unshift(...sessionsStore.splice(i, 1));
          }
        }
      }
      const obj = {
        returning: vi.fn(() =>
          Promise.resolve(removed.map((r) => ({ id: r.id }))),
        ),
      };
      (obj as unknown as { then: unknown }).then = (
        resolve: (v: unknown) => unknown,
      ) => Promise.resolve().then(resolve);
      return obj;
    }),
  })),
  update: vi.fn((table: unknown) => ({
    set: vi.fn((values: Record<string, unknown>) => {
      return {
        where: vi.fn((pred: Pred) => {
          const updated: SessionRow[] = [];
          if (table === SESSIONS_TABLE) {
            for (const row of sessionsStore) {
              if (matches(pred, row as unknown as Record<string, unknown>)) {
                Object.assign(row, values);
                updated.push(row);
              }
            }
          }
          const obj = {
            returning: vi.fn(() =>
              Promise.resolve(updated.map((r) => ({ id: r.id }))),
            ),
          };
          (obj as unknown as { then: unknown }).then = (
            resolve: (v: unknown) => unknown,
          ) => Promise.resolve().then(resolve);
          return obj;
        }),
      };
    }),
  })),
};

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mockDb,
  users: "USERS_TABLE",
  sessions: SESSIONS_TABLE,
  auditLog: "AUDIT_LOG_TABLE",
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ op: "eq", col, val }),
  and: (...args: unknown[]) => ({ op: "and", args }),
  gt: (col: unknown, val: unknown) => ({ op: "gt", col, val }),
  asc: (col: unknown) => ({ op: "asc", col }),
  ne: (col: unknown, val: unknown) => ({ op: "ne", col, val }),
  inArray: (col: unknown, values: unknown) => ({ op: "inArray", col, values }),
}));

vi.mock("@carebridge/redis-config", () => ({
  getRedisConnection: () => ({ host: "localhost", port: 6379 }),
}));

vi.mock("ioredis", () => ({
  default: class MockRedis {
    async set() {
      return "OK";
    }
    async get() {
      return null;
    }
    async del() {
      return 1;
    }
    async incr() {
      return 1;
    }
    async expire() {
      return 1;
    }
    async ttl() {
      return 900;
    }
    multi() {
      const chain = {
        set: () => chain,
        incr: () => chain,
        pttl: () => chain,
        exec: async () => [
          [null, "OK"],
          [null, 1],
          [null, 900_000],
        ],
      };
      return chain;
    }
  },
}));

vi.mock("../jwt.js", () => ({
  signJWT: async () => "signed.jwt.token",
}));

vi.mock("../password.js", () => ({
  hashPassword: async (pw: string) => `hashed:${pw}`,
  verifyPassword: async (pw: string, hash: string) => hash === `hashed:${pw}`,
}));

// Import router AFTER mocks are set up.
import { authRouter } from "../router.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resetStores() {
  sessionsStore.length = 0;
  usersStore.length = 0;
  insertedAuditEntries.length = 0;
  lastPredicate = null;
  lastDeletePredicate = null;
}

function makeUser(id: string = "user-1") {
  return {
    id,
    email: `${id}@carebridge.dev`,
    name: `User ${id}`,
    role: "physician",
    specialty: null,
    department: null,
    is_active: true,
    created_at: "2025-01-01T00:00:00.000Z",
    updated_at: "2025-01-01T00:00:00.000Z",
    password_hash: "hashed:password123",
    mfa_enabled: false,
  };
}

function makeCtx(userId: string | null, sessionId: string | null = null) {
  return {
    db: mockDb as unknown as ReturnType<typeof import("@carebridge/db-schema").getDb>,
    user: userId
      ? ({
          id: userId,
          email: `${userId}@carebridge.dev`,
          name: `User ${userId}`,
          role: "physician",
          is_active: true,
          created_at: "2025-01-01T00:00:00.000Z",
          updated_at: "2025-01-01T00:00:00.000Z",
        } as unknown as import("@carebridge/shared-types").User)
      : null,
    sessionId,
    requestId: "req-1",
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("session lifecycle audit events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  describe("auth.logout", () => {
    it("writes a session_logout audit entry when a session is deleted", async () => {
      usersStore.push(makeUser("user-1"));
      sessionsStore.push({
        id: "sess-to-logout",
        user_id: "user-1",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        created_at: new Date().toISOString(),
      });

      const caller = authRouter.createCaller(makeCtx("user-1", "sess-to-logout"));
      const result = await caller.logout();

      expect(result).toEqual({ success: true });

      const logoutEntries = insertedAuditEntries.filter(
        (e) => e.action === "session_logout",
      );
      expect(logoutEntries).toHaveLength(1);
      const entry = logoutEntries[0]!;
      expect(entry.user_id).toBe("user-1");
      expect(entry.resource_type).toBe("session");
      expect(entry.resource_id).toBe("sess-to-logout");
      expect(entry.timestamp).toBeDefined();
    });

    it("deletes the session row matching ctx.sessionId and the caller's user id", async () => {
      const rowId = "11111111-1111-4111-8111-111111111111";
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const created = new Date().toISOString();
      usersStore.push(makeUser("user-1"));
      sessionsStore.push(
        { id: rowId, user_id: "user-1", expires_at: future, created_at: created },
        { id: "same-user-other", user_id: "user-1", expires_at: future, created_at: created },
        { id: "other-user-sess", user_id: "user-2", expires_at: future, created_at: created },
      );

      const caller = authRouter.createCaller(makeCtx("user-1", rowId));
      await caller.logout();

      expect(sessionsStore.map((r) => r.id).sort()).toEqual([
        "other-user-sess",
        "same-user-other",
      ]);
      expect(lastDeletePredicate).toMatchObject({
        op: "and",
        args: [
          { op: "eq", col: "sessions.id", val: rowId },
          { op: "eq", col: "sessions.user_id", val: "user-1" },
        ],
      });
      const entry = insertedAuditEntries.find((e) => e.action === "session_logout")!;
      expect(entry.resource_id).toBe(rowId);
    });

    it("does not write an audit entry when there is no sessionId", async () => {
      usersStore.push(makeUser("user-1"));

      const caller = authRouter.createCaller(makeCtx("user-1", null));
      await caller.logout();

      const logoutEntries = insertedAuditEntries.filter(
        (e) => e.action === "session_logout",
      );
      expect(logoutEntries).toHaveLength(0);
    });
  });

  describe("auth.logout (already removed)", () => {
    it("writes no audit entry when the session row was already removed", async () => {
      usersStore.push(makeUser("user-1"));

      const caller = authRouter.createCaller(makeCtx("user-1", "gone-session"));
      const result = await caller.logout();

      expect(result).toEqual({ success: true });
      expect(insertedAuditEntries).toHaveLength(0);
    });
  });

  describe("auth.refreshSession", () => {
    const hourMs = 3_600_000;

    function seedSession(overrides: Partial<SessionRow> = {}): SessionRow {
      const row: SessionRow = {
        id: "old-sess",
        user_id: "user-1",
        expires_at: new Date(Date.now() + hourMs).toISOString(),
        created_at: new Date(Date.now() - hourMs).toISOString(),
        refresh_token: hashRefresh("raw-token"),
        ...overrides,
      };
      sessionsStore.push(row);
      return row;
    }

    it("writes a session_refreshed audit entry when a session is rotated", async () => {
      usersStore.push(makeUser("user-1"));
      seedSession();

      const caller = authRouter.createCaller(makeCtx(null, null));
      const result = await caller.refreshSession({ refresh_token: "raw-token" });

      expect(result.user.id).toBe("user-1");

      const refreshEntries = insertedAuditEntries.filter(
        (e) => e.action === "session_refreshed",
      );
      expect(refreshEntries).toHaveLength(1);
      const entry = refreshEntries[0]!;
      expect(entry.user_id).toBe("user-1");
      expect(entry.resource_type).toBe("session");
      expect(entry.resource_id).toBe("old-sess");
      const details = JSON.parse(entry.details as string);
      expect(details.old_session_id).toBe("old-sess");
      expect(details.new_session_id).toBe(sessionsStore[0]!.id);
    });

    it("keeps one row with a new id and token hash and the original sign-in time", async () => {
      usersStore.push(makeUser("user-1"));
      const original = seedSession();
      const originalCreatedAt = original.created_at;
      const originalHash = original.refresh_token;

      const caller = authRouter.createCaller(makeCtx(null, null));
      const result = await caller.refreshSession({ refresh_token: "raw-token" });

      expect(sessionsStore).toHaveLength(1);
      const row = sessionsStore[0]!;
      expect(row.id).not.toBe("old-sess");
      expect(row.created_at).toBe(originalCreatedAt);
      expect(row.refresh_token).not.toBe(originalHash);
      expect(row.refresh_token).toBe(hashRefresh(result.session.refresh_token));
      expect(mockDb.insert).not.toHaveBeenCalledWith(SESSIONS_TABLE);
    });

    it("limits the new expiry to the absolute session limit", async () => {
      usersStore.push(makeUser("user-1"));
      const createdAt = Date.now() - 11 * hourMs;
      seedSession({ created_at: new Date(createdAt).toISOString() });

      const caller = authRouter.createCaller(makeCtx(null, null));
      await caller.refreshSession({ refresh_token: "raw-token" });

      expect(new Date(sessionsStore[0]!.expires_at).getTime()).toBe(
        createdAt + 12 * hourMs,
      );
    });

    it("refuses a token that matches no session", async () => {
      usersStore.push(makeUser("user-1"));
      seedSession();

      const caller = authRouter.createCaller(makeCtx(null, null));
      await expect(
        caller.refreshSession({ refresh_token: "different-token" }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(sessionsStore).toHaveLength(1);
      expect(sessionsStore[0]!.id).toBe("old-sess");
      expect(insertedAuditEntries).toHaveLength(0);
    });

    it("refuses and writes nothing when the row is gone before the rotation", async () => {
      usersStore.push(makeUser("user-1"));
      const row = seedSession();
      // The lookup sees the row, but it is removed before the rotation runs.
      const realSelect = mockDb.select.getMockImplementation()!;
      mockDb.select.mockImplementationOnce((shape?: unknown) => {
        const holder = realSelect(shape) as { from: (t: unknown) => unknown };
        return {
          from: (t: unknown) => {
            const nested = holder.from(t) as Record<string, unknown>;
            if (t === SESSIONS_TABLE) {
              nested.limit = vi.fn(() => {
                sessionsStore.length = 0;
                return Promise.resolve([row]);
              });
            }
            return nested;
          },
        };
      });

      const caller = authRouter.createCaller(makeCtx(null, null));
      await expect(
        caller.refreshSession({ refresh_token: "raw-token" }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(sessionsStore).toHaveLength(0);
      expect(insertedAuditEntries).toHaveLength(0);
    });

    it("refuses when the token was rotated after the lookup", async () => {
      usersStore.push(makeUser("user-1"));
      const row = seedSession();
      const realSelect = mockDb.select.getMockImplementation()!;
      mockDb.select.mockImplementationOnce((shape?: unknown) => {
        const holder = realSelect(shape) as { from: (t: unknown) => unknown };
        return {
          from: (t: unknown) => {
            const nested = holder.from(t) as Record<string, unknown>;
            if (t === SESSIONS_TABLE) {
              nested.limit = vi.fn(() => {
                sessionsStore[0]!.refresh_token = hashRefresh("newer-token");
                return Promise.resolve([row]);
              });
            }
            return nested;
          },
        };
      });

      const caller = authRouter.createCaller(makeCtx(null, null));
      await expect(
        caller.refreshSession({ refresh_token: "raw-token" }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(sessionsStore).toHaveLength(1);
      expect(sessionsStore[0]!.id).toBe("old-sess");
      expect(insertedAuditEntries).toHaveLength(0);
    });

    it("refuses a session signed in more than 12 hours ago and removes it", async () => {
      usersStore.push(makeUser("user-1"));
      seedSession({ created_at: new Date(Date.now() - 13 * hourMs).toISOString() });

      const caller = authRouter.createCaller(makeCtx(null, null));
      await expect(
        caller.refreshSession({ refresh_token: "raw-token" }),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        message: "Session has expired. Please log in again.",
      });

      expect(sessionsStore).toHaveLength(0);
      expect(insertedAuditEntries).toHaveLength(0);
    });
  });

  describe("enforceSessionLimit eviction", () => {
    it("writes session_evicted audit entries when oldest sessions are removed", async () => {
      // Seed 5 existing sessions (at the MAX_CONCURRENT_SESSIONS limit of 5).
      // Logging in a 6th time should evict the oldest one.
      const now = Date.now();
      usersStore.push({
        ...makeUser("user-1"),
        password_hash: "hashed:password123",
      });
      for (let i = 0; i < 5; i++) {
        sessionsStore.push({
          id: `sess-${i}`,
          user_id: "user-1",
          expires_at: new Date(now + 3_600_000).toISOString(),
          created_at: new Date(now - (5 - i) * 1000).toISOString(),
        });
      }

      const caller = authRouter.createCaller(makeCtx(null, null));
      await caller.login({
        email: "user-1@carebridge.dev",
        password: "password123",
      });

      const evictionEntries = insertedAuditEntries.filter(
        (e) => e.action === "session_evicted",
      );
      expect(evictionEntries.length).toBeGreaterThanOrEqual(1);
      const entry = evictionEntries[0]!;
      expect(entry.user_id).toBe("user-1");
      expect(entry.resource_type).toBe("session");
      const details = JSON.parse(entry.details as string);
      expect(details.reason).toContain("concurrent session limit");
    });
  });
});
