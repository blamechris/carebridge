import { describe, it, expect } from "vitest";
import {
  resolveTrpcProcedures,
  requestTargetsProcedure,
} from "../middleware/trpc-procedure.js";

describe("resolveTrpcProcedures", () => {
  it("plain path", () => {
    expect(resolveTrpcProcedures("/trpc/auth.login")).toEqual(["auth.login"]);
  });
  it("path with query string", () => {
    expect(resolveTrpcProcedures("/trpc/auth.login?batch=1&input=%7B%7D")).toEqual(
      ["auth.login"],
    );
  });
  it("percent-encoded dot", () => {
    expect(resolveTrpcProcedures("/trpc/auth%2Elogin")).toEqual(["auth.login"]);
  });
  it("doubly encoded dot, as the adapter decodes twice", () => {
    expect(resolveTrpcProcedures("/trpc/auth%252Elogin")).toEqual(["auth.login"]);
  });
  it("comma list", () => {
    expect(resolveTrpcProcedures("/trpc/me.get,auth.login?batch=1")).toEqual([
      "me.get",
      "auth.login",
    ]);
  });
  it("encoded comma list", () => {
    expect(resolveTrpcProcedures("/trpc/me.get%2Cauth.login")).toEqual([
      "me.get",
      "auth.login",
    ]);
  });
  it("non-tRPC and missing urls", () => {
    expect(resolveTrpcProcedures("/health")).toEqual([]);
    expect(resolveTrpcProcedures(undefined)).toEqual([]);
  });
  it("malformed encoding is kept as-is", () => {
    expect(resolveTrpcProcedures("/trpc/auth.login%E0%A4%A")).toEqual([
      "auth.login%E0%A4%A",
    ]);
  });
});

describe("requestTargetsProcedure", () => {
  const names = ["auth.login"];
  it("matches the exact name only", () => {
    expect(requestTargetsProcedure("/trpc/auth.login", names)).toBe(true);
    expect(requestTargetsProcedure("/trpc/auth.loginHistory", names)).toBe(false);
  });
  it("matches when the name is in a list", () => {
    expect(requestTargetsProcedure("/trpc/auth.loginHistory,auth.login", names)).toBe(
      true,
    );
  });
});
