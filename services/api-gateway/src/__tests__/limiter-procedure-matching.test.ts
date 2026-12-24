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

/** `path` is the routed `:path` parameter (decoded once by the router). */
function req(path: string) {
  return {
    routeOptions: { url: "/trpc/:path" },
    params: { path },
    ip: "1.2.3.4",
    user: { id: "user-1" },
    log: { warn: vi.fn() },
  } as never;
}

const reply = () => ({ code: vi.fn().mockReturnThis(), send: vi.fn(), header: vi.fn() }) as never;

describe("acceptInvite limiter", () => {
  const NAME = "familyAccess.acceptInvite";
  it.each([
    ["plain path", `${NAME}`, true],
    ["encoded dot", "familyAccess%2EacceptInvite", true],
    ["comma list", `me.get,${NAME}`, true],
    ["name with the same start", `${NAME}Preview`, false],
    ["unrelated", "auth.login", false],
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
    ["plain path", `${NAME}`, true],
    ["encoded dot", "fhir%2EexportPatient", true],
    ["comma list", `me.get,${NAME}`, true],
    ["name with the same start", `${NAME}Status`, false],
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
    ["plain path", "patients.getById", "patientRead:getById:"],
    ["encoded dot", "patients%2EgetSummary", "patientRead:getSummary:"],
    ["comma list", "me.get,patients.getById", "patientRead:getById:"],
  ])("%s", async (_n, url, keyPart) => {
    const redis = mockRedis();
    await hook(redis)(req(url), reply());
    expect(redis.incr).toHaveBeenCalledTimes(1);
    expect((redis.incr.mock.calls[0] as unknown as string[])[0]).toContain(keyPart);
  });

  it("applies the lowest limit when several limited procedures are named", async () => {
    const redis = mockRedis();
    await hook(redis)(req("patients.getById,patients.getSummary"), reply());
    expect((redis.incr.mock.calls[0] as unknown as string[])[0]).toContain(
      "getSummary",
    );
  });

  it("ignores a name that only starts with a limited procedure name", async () => {
    const redis = mockRedis();
    await hook(redis)(req("patients.getByIdHistory"), reply());
    expect(redis.incr).not.toHaveBeenCalled();
  });
});
