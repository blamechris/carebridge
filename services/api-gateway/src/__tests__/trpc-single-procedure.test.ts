import { describe, it, expect, vi, afterEach } from "vitest";
import Fastify from "fastify";
import { initTRPC } from "@trpc/server";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { trpcRequestOptions, globalRequestLimit } from "../trpc-request-options.js";

const t = initTRPC.create();
const ran = vi.fn();
const router = t.router({
  first: t.procedure.query(() => {
    ran("first");
    return "a";
  }),
  second: t.procedure.query(() => {
    ran("second");
    return "b";
  }),
});

async function build() {
  const app = Fastify();
  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: { ...trpcRequestOptions, router, createContext: () => ({}) },
  });
  return app;
}

describe("one procedure per request", () => {
  afterEach(() => ran.mockClear());

  it("runs a single procedure", async () => {
    const app = await build();
    const res = await app.inject({ method: "GET", url: "/trpc/first" });
    expect(res.statusCode).toBe(200);
    expect(ran).toHaveBeenCalledWith("first");
  });

  it("rejects a request naming two procedures and runs neither", async () => {
    const app = await build();
    const res = await app.inject({
      method: "GET",
      url: "/trpc/first,second?batch=1&input=%7B%7D",
    });
    expect(res.statusCode).toBe(400);
    expect(ran).not.toHaveBeenCalled();
  });
});

describe("per-IP request limit selection", () => {
  it.each([
    ["/trpc/auth.login", 5],
    ["/trpc/auth.login?batch=1", 5],
    ["/trpc/auth%2Elogin", 5],
    ["/trpc/me.get,auth.login", 5],
    ["/trpc/auth.refreshSession", 5],
    ["/trpc/auth.loginHistory", 100],
    ["/trpc/patients.getById", 100],
  ])("%s -> %i/min", (url, limit) => {
    expect(globalRequestLimit(url, false)).toBe(limit);
  });

  it("uses the development limit for the strict procedures", () => {
    expect(globalRequestLimit("/trpc/auth.login", true)).toBe(60);
    expect(globalRequestLimit("/trpc/other", true)).toBe(100);
  });
});
