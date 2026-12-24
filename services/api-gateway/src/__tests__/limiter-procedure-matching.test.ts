/**
 * Per-route limits are chosen from the resolved procedure name(s).
 */
import { describe, it, expect, vi } from "vitest";
import { makeAcceptInviteRateLimitHook } from "../middleware/accept-invite-rate-limit.js";
import { makeFhirExportRateLimitHook } from "../middleware/fhir-export-rate-limit.js";
import { makePatientReadRateLimitHook } from "../middleware/patient-read-rate-limit.js";

function mockRedis() {
  return {
    incr: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    ttl: vi.fn(async () => 60),
  };
}

function req(url: string) {
  return {
    url,
    ip: "1.2.3.4",
    user: { id: "user-1" },
    log: { warn: vi.fn() },
  } as never;
}

const reply = () => ({ code: vi.fn().mockReturnThis(), send: vi.fn(), header: vi.fn() }) as never;

describe("acceptInvite limiter", () => {
  const NAME = "familyAccess.acceptInvite";
  it.each([
    ["plain path", `/trpc/${NAME}`, true],
    ["query string", `/trpc/${NAME}?x=1`, true],
    ["encoded dot", "/trpc/familyAccess%2EacceptInvite", true],
    ["comma list", `/trpc/me.get,${NAME}`, true],
    ["name with the same start", `/trpc/${NAME}Preview`, false],
    ["unrelated", "/trpc/auth.login", false],
  ])("%s", async (_n, url, limited) => {
    const redis = mockRedis();
    await makeAcceptInviteRateLimitHook({ redis: redis as never, max: 10 })(
      req(url),
      reply(),
    );
    expect(redis.incr).toHaveBeenCalledTimes(limited ? 1 : 0);
  });
});

describe("fhir export limiter", () => {
  const NAME = "fhir.exportPatient";
  it.each([
    ["plain path", `/trpc/${NAME}`, true],
    ["query string", `/trpc/${NAME}?x=1`, true],
    ["encoded dot", "/trpc/fhir%2EexportPatient", true],
    ["comma list", `/trpc/me.get,${NAME}`, true],
    ["name with the same start", `/trpc/${NAME}Status`, false],
  ])("%s", async (_n, url, limited) => {
    const redis = mockRedis();
    await makeFhirExportRateLimitHook({
      redis: redis as never,
      onExceedance: async () => {},
    })(req(url), reply());
    expect(redis.incr).toHaveBeenCalledTimes(limited ? 1 : 0);
  });
});

describe("patient read limiter", () => {
  const hook = (redis: ReturnType<typeof mockRedis>) =>
    makePatientReadRateLimitHook({
      redis: redis as never,
      onExceedance: async () => {},
    });

  it.each([
    ["plain path", "/trpc/patients.getById", "patientRead:getById:"],
    ["query string", "/trpc/patients.getById?x=1", "patientRead:getById:"],
    ["encoded dot", "/trpc/patients%2EgetSummary", "patientRead:getSummary:"],
    ["comma list", "/trpc/me.get,patients.getById", "patientRead:getById:"],
  ])("%s", async (_n, url, keyPart) => {
    const redis = mockRedis();
    await hook(redis)(req(url), reply());
    expect(redis.incr).toHaveBeenCalledTimes(1);
    expect((redis.incr.mock.calls[0] as unknown as string[])[0]).toContain(keyPart);
  });

  it("applies the lowest limit when several limited procedures are named", async () => {
    const redis = mockRedis();
    await hook(redis)(req("/trpc/patients.getById,patients.getSummary"), reply());
    expect((redis.incr.mock.calls[0] as unknown as string[])[0]).toContain(
      "getSummary",
    );
  });

  it("ignores a name that only starts with a limited procedure name", async () => {
    const redis = mockRedis();
    await hook(redis)(req("/trpc/patients.getByIdHistory"), reply());
    expect(redis.incr).not.toHaveBeenCalled();
  });
});
