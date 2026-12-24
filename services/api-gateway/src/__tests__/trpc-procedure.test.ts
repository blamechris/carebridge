import { describe, it, expect } from "vitest";
import {
  resolveTrpcProcedures,
  requestTargetsProcedure,
} from "../middleware/trpc-procedure.js";

/** A request as fastify presents it after routing: `path` is decoded once. */
function trpcReq(path: unknown, routeUrl = "/trpc/:path") {
  return { routeOptions: { url: routeUrl }, params: { path } } as never;
}

describe("resolveTrpcProcedures", () => {
  it("returns the procedure name", () => {
    expect(resolveTrpcProcedures(trpcReq("auth.login"))).toEqual(["auth.login"]);
  });
  it("decodes the parameter once more", () => {
    expect(resolveTrpcProcedures(trpcReq("auth%2Elogin"))).toEqual(["auth.login"]);
  });
  it("does not decode a third time", () => {
    expect(resolveTrpcProcedures(trpcReq("auth%252Elogin"))).toEqual([
      "auth%2Elogin",
    ]);
  });
  it("splits a comma list", () => {
    expect(resolveTrpcProcedures(trpcReq("me.get,auth.login"))).toEqual([
      "me.get",
      "auth.login",
    ]);
    expect(resolveTrpcProcedures(trpcReq("me.get%2Cauth.login"))).toEqual([
      "me.get",
      "auth.login",
    ]);
  });
  it("returns nothing for a malformed sequence", () => {
    expect(resolveTrpcProcedures(trpcReq("auth.login%E0%A4%A"))).toEqual([]);
  });
  it("returns nothing for other routes or a missing parameter", () => {
    expect(resolveTrpcProcedures(trpcReq("auth.login", "/health"))).toEqual([]);
    expect(resolveTrpcProcedures(trpcReq(undefined))).toEqual([]);
    expect(resolveTrpcProcedures({ params: {} } as never)).toEqual([]);
  });
});

describe("requestTargetsProcedure", () => {
  const names = ["auth.login"] as const;
  it("matches whole names only", () => {
    expect(requestTargetsProcedure(trpcReq("auth.login"), names)).toBe(true);
    expect(requestTargetsProcedure(trpcReq("auth.loginHistory"), names)).toBe(false);
    expect(requestTargetsProcedure(trpcReq("auth.loginHistory,auth.login"), names)).toBe(true);
  });
});
