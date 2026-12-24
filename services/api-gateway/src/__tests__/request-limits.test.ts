/**
 * Request limits through the same registration the server uses.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { initTRPC } from "@trpc/server";

vi.mock("@carebridge/db-schema", () => ({ getDb: vi.fn(), auditLog: {} }));

const { registerRequestLimits, registerTrpc } = await import("../request-limits.js");
const { createFakeRedis } = await import("./helpers/fake-redis.js");

type Ctx = { userId: string | null };
const t = initTRPC.context<Ctx>().create();
const ran = vi.fn();
const query = (name: string) =>
  t.procedure.query(({ ctx }) => {
    ran(name);
    return { name, userId: ctx.userId };
  });
const router = t.router({
  auth: t.router({ login: query("auth.login"), loginHistory: query("auth.loginHistory") }),
  patients: t.router({ getById: query("patients.getById") }),
  other: query("other"),
});

const apps: FastifyInstance[] = [];

async function build(opts: { maxGetById?: number } = {}) {
  const redis = createFakeRedis();
  const exceeded = vi.fn(async () => {});
  const app = Fastify();
  app.decorateRequest("user", undefined);
  await registerRequestLimits(app, {
    redis: redis as never,
    isDev: false,
    // Stand-in for the session lookup: the user comes from a header.
    auth: async (req) => {
      const id = req.headers["x-test-user-id"];
      if (typeof id === "string") req.user = { id } as never;
    },
    fhirExport: { onExceedance: exceeded },
    patientRead: { maxGetById: opts.maxGetById, onExceedance: exceeded },
  });
  await registerTrpc(app, {
    router,
    createContext: (({ req }: { req: { user?: { id: string } } }) => ({
      userId: req.user?.id ?? null,
    })) as never,
  });
  await app.ready();
  apps.push(app);
  return { app, redis, exceeded };
}

afterEach(async () => {
  ran.mockClear();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe("sign-in limit applies to every spelling of the procedure name", () => {
  it.each([
    ["plain path", "/trpc/auth.login"],
    ["query string", "/trpc/auth.login?x=1"],
    ["encoded character in the name", "/trpc/auth%2Elogin"],
    ["encoded character in the prefix", "/%74rpc/auth.login"],
    ["fragment", "/trpc/auth.login#section"],
    ["double-encoded character", "/trpc/auth%252Elogin"],
  ])("%s", async (_n, url) => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-ratelimit-limit"]).toBe("5");
  });

  it("an unrelated name with the same start gets the general limit", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/trpc/auth.loginHistory" });
    expect(res.headers["x-ratelimit-limit"]).toBe("100");
  });
});

describe("sign-in has its own per-IP allowance", () => {
  it("general traffic does not reduce it and sign-in does not reduce general traffic", async () => {
    const { app } = await build();
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: "GET", url: "/trpc/other" });
    }
    const first = await app.inject({ method: "GET", url: "/trpc/auth.login" });
    expect(first.headers["x-ratelimit-remaining"]).toBe("4");

    for (let i = 0; i < 4; i++) {
      await app.inject({ method: "GET", url: "/trpc/auth.login" });
    }
    const sixth = await app.inject({ method: "GET", url: "/trpc/auth.login" });
    expect(sixth.statusCode).toBe(429);
    const general = await app.inject({ method: "GET", url: "/trpc/other" });
    expect(general.statusCode).toBe(200);
    expect(general.headers["x-ratelimit-remaining"]).toBe("96");
  });
});

describe("one procedure per request", () => {
  it("refuses a request naming two procedures and runs neither", async () => {
    const { app } = await build();
    const res = await app.inject({
      method: "GET",
      url: "/trpc/other,patients.getById?batch=1&input=%7B%7D",
    });
    expect(res.statusCode).toBe(400);
    expect(ran).not.toHaveBeenCalled();
  });
});

describe("per-user limits", () => {
  it("count a signed-in user's patient reads", async () => {
    const { app, redis, exceeded } = await build({ maxGetById: 2 });
    const get = () =>
      app.inject({
        method: "GET",
        url: "/trpc/patients.getById",
        headers: { "x-test-user-id": "user-1" },
      });
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(200);
    expect(redis._counts.get("ratelimit:patientRead:getById:user-1")).toBe(2);
    const third = await get();
    expect(third.statusCode).toBe(429);
    expect(exceeded).toHaveBeenCalledTimes(1);
  });

  it("do not count a request with no signed-in user", async () => {
    const { app, redis } = await build({ maxGetById: 2 });
    const res = await app.inject({ method: "GET", url: "/trpc/patients.getById" });
    expect(res.statusCode).toBe(200);
    expect([...redis._counts.keys()].some((k) => k.startsWith("ratelimit:patientRead"))).toBe(false);
  });
});
