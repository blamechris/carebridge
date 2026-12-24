import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const redisInstances = vi.hoisted(() => [] as unknown[]);

vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeRedis extends EventEmitter {
    psubscribe = vi.fn(async () => 1);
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

function selectChain(kind: () => Array<Record<string, unknown>>) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(kind()));
  return chain;
}

let selectCall = 0;
const mockDb = {
  select: vi.fn(() => {
    const idx = selectCall++;
    return selectChain(() => (idx % 2 === 0 ? sessionRows : userRows));
  }),
  update: mockUpdate,
  delete: vi.fn(),
};

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mockDb,
  users: { id: "users.id" },
  sessions: { id: "sessions.id" },
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ col, val }),
}));

import { registerNotificationSSE } from "../routes/notifications-sse.js";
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
  let onClose: (() => Promise<void>) | undefined;
  const server = {
    get: vi.fn((_path: string, h: Handler) => {
      handler = h;
    }),
    addHook: vi.fn((name: string, fn: () => Promise<void>) => {
      if (name === "onClose") onClose = fn;
    }),
  };
  registerNotificationSSE(server as never);
  return { handler, close: () => onClose!() };
}

function makeStream(userId: string, sessionId = "sess-1") {
  const rawReq = new EventEmitter();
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
    selectCall = 0;
    mockUpdate.mockClear();
    mockDb.select.mockClear();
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
    expect(vi.getTimerCount()).toBe(1);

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

  it("rejects unauthenticated requests", async () => {
    const { handler } = makeServer();
    const s = makeStream("u1");
    (s.request as { user?: unknown }).user = undefined;
    await handler(s.request, s.reply);
    expect(s.reply.code).toHaveBeenCalledWith(401);
    expect(redisInstances).toHaveLength(0);
  });
});
