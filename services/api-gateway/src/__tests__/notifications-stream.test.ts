import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const redisInstances = vi.hoisted(() => [] as unknown[]);
const subscribeControl = vi.hoisted(() => ({ failNext: false }));

vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeRedis extends EventEmitter {
    psubscribe = vi.fn(async () => {
      if (subscribeControl.failNext) {
        subscribeControl.failNext = false;
        throw new Error("subscribe refused");
      }
      return 1;
    });
    quit = vi.fn(async () => "OK");
    disconnect = vi.fn();
    constructor() {
      super();
      redisInstances.push(this);
    }
  }
  return { default: FakeRedis };
});

vi.mock("@carebridge/redis-config", () => ({
  getRedisConnection: () => ({ host: "localhost", port: 6379 }),
}));

let sessionRows: Array<Record<string, unknown>> = [];
let userRows: Array<Record<string, unknown>> = [];
const mockUpdate = vi.fn();

const usersTable = vi.hoisted(() => ({ id: "users.id", __name: "users" }));
const sessionsTable = vi.hoisted(() => ({ id: "sessions.id", __name: "sessions" }));

function selectChain() {
  let table: { __name: string } | undefined;
  let predicate: { col: string; val: unknown } | undefined;
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn((t: { __name: string }) => {
    table = t;
    return chain;
  });
  chain.where = vi.fn((p: { col: string; val: unknown }) => {
    predicate = p;
    return chain;
  });
  chain.limit = vi.fn(() => {
    const rows = table?.__name === "sessions" ? sessionRows : userRows;
    const field = predicate?.col.split(".")[1];
    return Promise.resolve(
      rows.filter((r) => !predicate || r[field as string] === predicate.val),
    );
  });
  return chain;
}

const mockDb = {
  select: vi.fn(() => selectChain()),
  update: mockUpdate,
  delete: vi.fn(),
};

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mockDb,
  users: usersTable,
  sessions: sessionsTable,
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ col, val }),
}));

import {
  registerNotificationSSE,
  SESSION_CHECK_TIMEOUT_MS,
} from "../routes/notifications-sse.js";
import {
  listenerCount,
  closeNotificationHub,
} from "../notifications/stream-hub.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Handler = (req: unknown, reply: unknown) => Promise<unknown>;

function makeServer() {
  let handler!: Handler;
  let preClose: (() => Promise<void>) | undefined;
  const server = {
    get: vi.fn((_path: string, h: Handler) => {
      handler = h;
    }),
    addHook: vi.fn((name: string, fn: () => Promise<void>) => {
      if (name === "preClose") preClose = fn;
    }),
  };
  registerNotificationSSE(server as never);
  return { handler, close: () => preClose!() };
}

function makeStream(userId: string, sessionId = "sess-1") {
  const rawReq = Object.assign(new EventEmitter(), {
    destroyed: false,
    socket: { setKeepAlive: vi.fn() },
  });
  const raw = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead: vi.fn(),
    write: vi.fn(),
    end: vi.fn(function (this: { writableEnded: boolean }) {
      this.writableEnded = true;
    }),
  });
  const reply = {
    raw,
    code: vi.fn(() => reply),
    send: vi.fn(() => reply),
    hijack: vi.fn(async () => undefined),
  };
  const request = { user: { id: userId }, sessionId, raw: rawReq };
  return { request, reply, raw, rawReq };
}

const written = (raw: { write: ReturnType<typeof vi.fn> }) =>
  raw.write.mock.calls.map((c) => String(c[0])).join("");

const HOUR = 3_600_000;
const HEARTBEAT = 30_000;

function validRows() {
  sessionRows = [
    {
      id: "sess-1",
      user_id: "u1",
      expires_at: new Date(Date.now() + HOUR).toISOString(),
      created_at: new Date(Date.now() - HOUR).toISOString(),
    },
  ];
  userRows = [{ id: "u1", is_active: true }];
}

function publish(userId: string, message: string) {
  const sub = redisInstances[redisInstances.length - 1] as EventEmitter;
  sub.emit("pmessage", "notifications:*", `notifications:${userId}`, message);
}

// ---------------------------------------------------------------------------

describe("notification stream", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    redisInstances.length = 0;
    mockUpdate.mockClear();
    mockDb.select.mockReset();
    mockDb.select.mockImplementation(() => selectChain());
    subscribeControl.failNext = false;
    validRows();
    await closeNotificationHub();
    redisInstances.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one subscriber and routes messages by user", async () => {
    const { handler } = makeServer();
    const a1 = makeStream("u1");
    const a2 = makeStream("u1");
    const b = makeStream("u2");
    await handler(a1.request, a1.reply);
    await handler(a2.request, a2.reply);
    await handler(b.request, b.reply);

    expect(redisInstances).toHaveLength(1);
    publish("u1", '{"n":1}');

    expect(written(a1.raw)).toContain('event: notification\ndata: {"n":1}');
    expect(written(a2.raw)).toContain('event: notification\ndata: {"n":1}');
    expect(written(b.raw)).not.toContain("event: notification");
    expect(written(a1.raw)).toContain("event: connected");
  });

  it("drops messages for users without an open stream", async () => {
    const { handler } = makeServer();
    const a = makeStream("u1");
    await handler(a.request, a.reply);
    expect(() => publish("nobody", "x")).not.toThrow();
    expect(written(a.raw)).not.toContain("event: notification");
  });

  it("refuses the 6th stream for a user and recovers after a disconnect", async () => {
    const { handler } = makeServer();
    const streams = Array.from({ length: 5 }, () => makeStream("u1"));
    for (const s of streams) await handler(s.request, s.reply);
    expect(listenerCount("u1")).toBe(5);

    const sixth = makeStream("u1");
    await handler(sixth.request, sixth.reply);
    expect(sixth.reply.code).toHaveBeenCalledWith(429);
    expect(sixth.reply.send).toHaveBeenCalledWith({
      error: "Too many open notification streams",
    });
    expect(sixth.raw.writeHead).not.toHaveBeenCalled();

    streams[0]!.rawReq.emit("close");
    expect(listenerCount("u1")).toBe(4);

    const seventh = makeStream("u1");
    await handler(seventh.request, seventh.reply);
    expect(seventh.raw.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(listenerCount("u1")).toBe(5);
  });

  it("ends the stream on the next heartbeat when the session is gone", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.raw.end).not.toHaveBeenCalled();
    expect(written(s.raw)).toContain(": heartbeat");

    sessionRows = [];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written(s.raw)).toContain("event: session-ended\ndata: \n\n");
    expect(s.raw.end).toHaveBeenCalledTimes(1);
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the stream when the session has expired", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    sessionRows[0]!.expires_at = new Date(Date.now() - 1000).toISOString();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written(s.raw)).toContain("event: session-ended");
    expect(listenerCount("u1")).toBe(0);
  });

  it("ends the stream when the session passes the absolute limit", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    sessionRows[0]!.created_at = new Date(Date.now() - 13 * HOUR).toISOString();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written(s.raw)).toContain("event: session-ended");
  });

  it("ends the stream when the user is deactivated", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    userRows[0]!.is_active = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written(s.raw)).toContain("event: session-ended");
    expect(listenerCount("u1")).toBe(0);
  });

  it("does not update last_active_at while re-checking", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(mockDb.select).toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(s.raw.end).not.toHaveBeenCalled();
  });

  it("disconnect leaves no listener, timer or count", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    expect(vi.getTimerCount()).toBe(2); // heartbeat + session deadline

    s.rawReq.emit("close");
    s.rawReq.emit("close");
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const writesBefore = s.raw.write.mock.calls.length;
    publish("u1", "late");
    expect(s.raw.write.mock.calls.length).toBe(writesBefore);
  });

  it("does not throw when writing to a closed socket", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    s.raw.write.mockImplementation(() => {
      throw new Error("write after end");
    });
    expect(() => publish("u1", "x")).not.toThrow();
  });

  it("closes streams and the subscriber on shutdown", async () => {
    const { handler, close } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    const sub = redisInstances[0] as { quit: ReturnType<typeof vi.fn> };

    await close();
    expect(sub.quit).toHaveBeenCalledTimes(1);
    expect(s.raw.end).toHaveBeenCalledTimes(1);
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the stream after two failed re-checks in a row", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    mockDb.select.mockImplementation(() => {
      throw new Error("db down");
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(s.raw.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(written(s.raw)).toContain("event: session-ended\ndata: \n\n");
    expect(s.raw.end).toHaveBeenCalledTimes(1);
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the stream when a failed re-check is followed by a good one", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    const original = mockDb.select.getMockImplementation()!;
    mockDb.select.mockImplementationOnce(() => {
      throw new Error("db blip");
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    mockDb.select.mockImplementation(original);
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    mockDb.select.mockImplementationOnce(() => {
      throw new Error("db blip");
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(s.raw.end).not.toHaveBeenCalled();
    expect(listenerCount("u1")).toBe(1);
  });

  it("ends the stream when re-checks never settle, without blocking later heartbeats", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    mockDb.select.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = () => new Promise(() => undefined);
      return chain as never;
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT + SESSION_CHECK_TIMEOUT_MS);
    expect(s.raw.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    // connect reads the session and the user; each re-check adds one read
    expect(mockDb.select).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_TIMEOUT_MS);
    expect(written(s.raw)).toContain("event: session-ended");
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the stream at the session's hard deadline even when re-checks succeed", async () => {
    const { handler } = makeServer();
    sessionRows[0]!.expires_at = new Date(Date.now() + 45_000).toISOString();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    // Every re-check keeps seeing a valid row.
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => realNow);
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(s.raw.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(written(s.raw)).toContain("event: session-ended");
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
  });

  it("ends the stream at the absolute lifetime when it comes before expiry", async () => {
    const { handler } = makeServer();
    sessionRows[0]!.created_at = new Date(Date.now() - 12 * HOUR + 20_000).toISOString();
    sessionRows[0]!.expires_at = new Date(Date.now() + 24 * HOUR).toISOString();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => realNow);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(written(s.raw)).toContain("event: session-ended");
    vi.restoreAllMocks();
  });

  it("ends the stream when the session id is replaced in the store", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    sessionRows[0]!.id = "sess-2";
    await vi.advanceTimersByTimeAsync(HEARTBEAT);
    expect(written(s.raw)).toContain("event: session-ended");
    expect(listenerCount("u1")).toBe(0);
  });

  it("answers 401 and opens nothing when the session cannot be read at connect", async () => {
    const { handler } = makeServer();
    mockDb.select.mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    expect(s.reply.code).toHaveBeenCalledWith(401);
    expect(s.raw.writeHead).not.toHaveBeenCalled();
    expect(redisInstances).toHaveLength(0);
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.rawReq.listenerCount("close")).toBe(0);
  });

  it("answers 401 when the session does not belong to the user", async () => {
    const { handler } = makeServer();
    const s = makeStream("u2");
    await handler(s.request, s.reply);
    expect(s.reply.code).toHaveBeenCalledWith(401);
    expect(s.raw.writeHead).not.toHaveBeenCalled();
  });

  it("leaves nothing behind when the request ended before setup finished", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    const pending = handler(s.request, s.reply);
    s.rawReq.destroyed = true;
    s.rawReq.emit("close");
    await pending;
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.rawReq.listenerCount("close")).toBe(0);
    expect(s.raw.writeHead).not.toHaveBeenCalled();
  });

  it("cleans up when the response is already destroyed after setup", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    s.raw.destroyed = true;
    await handler(s.request, s.reply);
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.rawReq.listenerCount("close")).toBe(0);
  });

  it("cleans up when a write fails", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    s.raw.write.mockImplementation(() => {
      throw new Error("write after end");
    });
    publish("u1", "x");
    expect(listenerCount("u1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.rawReq.listenerCount("close")).toBe(0);
  });

  it("enables socket keep-alive probes", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    expect(s.rawReq.socket.setKeepAlive).toHaveBeenCalledWith(true, 30_000);
  });

  it("works when the request has no socket", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    (s.rawReq as { socket?: unknown }).socket = undefined;
    await handler(s.request, s.reply);
    expect(listenerCount("u1")).toBe(1);
  });

  it("recovers from a failed first subscription", async () => {
    const { handler } = makeServer();
    subscribeControl.failNext = true;
    const a = makeStream("u1");
    await handler(a.request, a.reply);
    await vi.advanceTimersByTimeAsync(0);
    const failed = redisInstances[0] as { disconnect: ReturnType<typeof vi.fn> };
    expect(failed.disconnect).toHaveBeenCalled();

    // The next stream gets a fresh subscriber and receives messages.
    const b = makeStream("u1");
    await handler(b.request, b.reply);
    expect(redisInstances).toHaveLength(2);
    publish("u1", '{"n":2}');
    expect(written(b.raw)).toContain('data: {"n":2}');
  });

  it("retries the subscription with backoff while streams are open", async () => {
    const { handler } = makeServer();
    subscribeControl.failNext = true;
    const a = makeStream("u1");
    await handler(a.request, a.reply);
    await vi.advanceTimersByTimeAsync(0);
    expect(redisInstances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(redisInstances).toHaveLength(2);
    publish("u1", "again");
    expect(written(a.raw)).toContain("data: again");
  });

  it("stops retrying once no listeners remain", async () => {
    const { handler } = makeServer();
    subscribeControl.failNext = true;
    const a = makeStream("u1");
    await handler(a.request, a.reply);
    await vi.advanceTimersByTimeAsync(0);
    a.rawReq.emit("close");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(redisInstances).toHaveLength(1);
  });

  it("closes the subscriber even when quit never resolves", async () => {
    const { handler, close } = makeServer();
    const s = makeStream("u1");
    await handler(s.request, s.reply);
    const sub = redisInstances[0] as {
      quit: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    };
    sub.quit.mockImplementation(() => new Promise(() => undefined));
    const closing = close();
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    expect(sub.disconnect).toHaveBeenCalled();
  });

  it("exempts sessionless requests only when the dev-auth flag is on", async () => {
    const run = async (flag: string | undefined) => {
      vi.resetModules();
      if (flag === undefined) delete process.env.CAREBRIDGE_DEV_AUTH;
      else process.env.CAREBRIDGE_DEV_AUTH = flag;
      process.env.NODE_ENV = "test";
      const mod = await import("../routes/notifications-sse.js");
      const hub = await import("../notifications/stream-hub.js");
      let handler!: Handler;
      mod.registerNotificationSSE({
        get: (_p: string, h: Handler) => {
          handler = h;
        },
        addHook: vi.fn(),
      } as never);
      const s = makeStream("u1");
      (s.request as { sessionId?: string }).sessionId = undefined;
      await handler(s.request, s.reply);
      const opened = s.raw.writeHead.mock.calls.length > 0;
      if (opened) await vi.advanceTimersByTimeAsync(3 * HEARTBEAT);
      const stillOpen = opened && !s.raw.end.mock.calls.length;
      await hub.closeNotificationHub();
      s.rawReq.emit("close");
      return { opened, stillOpen };
    };
    try {
      expect(await run("true")).toEqual({ opened: true, stillOpen: true });
      expect(await run(undefined)).toEqual({ opened: false, stillOpen: false });
    } finally {
      delete process.env.CAREBRIDGE_DEV_AUTH;
    }
  });

  it("rejects unauthenticated requests", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    (s.request as { user?: unknown }).user = undefined;
    await handler(s.request, s.reply);
    expect(s.reply.code).toHaveBeenCalledWith(401);
    expect(redisInstances).toHaveLength(0);
  });
});

describe("notification stream shutdown on a real server", () => {
  it("server.close resolves with a stream open and closes the subscriber", async () => {
    vi.useRealTimers();
    redisInstances.length = 0;
    await closeNotificationHub();
    redisInstances.length = 0;
    validRows();
    const { default: Fastify } = await import("fastify");
    const { request: httpRequest } = await import("node:http");
    const app = Fastify();
    app.decorateRequest("user", null as never);
    app.decorateRequest("sessionId", null as never);
    app.addHook("onRequest", async (req) => {
      (req as unknown as { user: unknown }).user = { id: "u1" };
      (req as unknown as { sessionId: string }).sessionId = "sess-1";
    });
    registerNotificationSSE(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as { port: number }).port;

    const opened = new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/notifications/stream" }, (res) => {
        res.once("data", () => resolve());
        res.on("error", () => undefined);
      });
      req.on("error", () => undefined);
      req.on("error", reject);
      req.end();
    });
    await opened;
    expect(listenerCount("u1")).toBe(1);
    const sub = redisInstances[0] as { quit: ReturnType<typeof vi.fn> };

    await app.close();
    expect(sub.quit).toHaveBeenCalledTimes(1);
    expect(listenerCount("u1")).toBe(0);
  });
});
