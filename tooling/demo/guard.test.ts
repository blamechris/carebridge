import { describe, it, expect } from "vitest";
import {
  DEMO_DB_MARKER,
  assertDemoGuard,
  evaluateDemoGuard,
  type DemoGuardInput,
} from "./guard.js";

const good: DemoGuardInput = {
  databaseUrl: "postgresql://carebridge_demo:pw@127.0.0.1:55432/carebridge_demo",
  nodeEnv: "development",
  databaseMode: "local-dev",
  marker: DEMO_DB_MARKER,
  phase: "full",
};

function reasonsFor(patch: Partial<DemoGuardInput>): string[] {
  const result = evaluateDemoGuard({ ...good, ...patch });
  if (result.ok) throw new Error("expected the guard to refuse");
  return result.reasons;
}

describe("evaluateDemoGuard", () => {
  it("accepts the demo database", () => {
    expect(evaluateDemoGuard(good)).toEqual({ ok: true });
  });

  it("accepts localhost and bracketed ::1, and unset NODE_ENV / DATABASE_MODE", () => {
    for (const host of ["localhost", "[::1]"]) {
      expect(
        evaluateDemoGuard({
          ...good,
          databaseUrl: `postgresql://u:p@${host}:55432/carebridge_demo`,
          nodeEnv: undefined,
          databaseMode: undefined,
        }),
      ).toEqual({ ok: true });
    }
  });

  it("preflight does not require the marker", () => {
    expect(
      evaluateDemoGuard({ ...good, marker: undefined, phase: "preflight" }),
    ).toEqual({ ok: true });
  });

  it("refuses a missing DATABASE_URL", () => {
    expect(reasonsFor({ databaseUrl: undefined })).toContain("DATABASE_URL is not set");
  });

  it("refuses an unparseable DATABASE_URL", () => {
    expect(reasonsFor({ databaseUrl: "not a url" })).toContain(
      "DATABASE_URL is not a valid URL",
    );
  });

  it("refuses a non-loopback host", () => {
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@db.example.com:55432/carebridge_demo" })
        .join("\n"),
    ).toMatch(/not loopback/);
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@10.0.0.5:55432/carebridge_demo" })
        .join("\n"),
    ).toMatch(/not loopback/);
  });

  it("refuses a percent-encoded database name", () => {
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@127.0.0.1:55432/carebridge%5fdemo" })
        .join("\n"),
    ).toMatch(/database name/);
  });

  it("refuses the default Postgres port", () => {
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@localhost:5432/carebridge_demo" })
        .join("\n"),
    ).toMatch(/not the demo port/);
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@localhost/carebridge_demo" }).join("\n"),
    ).toMatch(/not the demo port/);
  });

  it("refuses another database name, including the dev database", () => {
    expect(
      reasonsFor({ databaseUrl: "postgresql://u:p@localhost:55432/carebridge" }).join("\n"),
    ).toMatch(/not "carebridge_demo"/);
  });

  it("refuses query parameters that could redirect the driver", () => {
    expect(
      reasonsFor({
        databaseUrl:
          "postgresql://u:p@localhost:55432/carebridge_demo?host=db.example.com",
      }).join("\n"),
    ).toMatch(/query parameters/);
  });

  it("refuses NODE_ENV=production", () => {
    expect(reasonsFor({ nodeEnv: "production" })).toContain("NODE_ENV is production");
  });

  it("refuses DATABASE_MODE=managed", () => {
    expect(reasonsFor({ databaseMode: "managed" })).toContain("DATABASE_MODE is managed");
  });

  it("refuses a database without the marker", () => {
    expect(reasonsFor({ marker: null }).join("\n")).toMatch(/disposable demo marker/);
    expect(reasonsFor({ marker: undefined }).join("\n")).toMatch(/disposable demo marker/);
  });

  it("refuses a database with a different marker", () => {
    expect(reasonsFor({ marker: "production primary" }).join("\n")).toMatch(
      /disposable demo marker/,
    );
  });

  it("reports every violation at once", () => {
    const reasons = reasonsFor({
      databaseUrl: "postgresql://u:p@db.example.com:5432/carebridge",
      nodeEnv: "production",
      databaseMode: "managed",
      marker: null,
    });
    expect(reasons.length).toBeGreaterThanOrEqual(6);
  });
});

describe("assertDemoGuard", () => {
  it("does not throw for the demo database", () => {
    expect(() => assertDemoGuard(good)).not.toThrow();
  });

  it("throws a readable error listing the reasons", () => {
    expect(() => assertDemoGuard({ ...good, nodeEnv: "production" })).toThrow(
      /REFUSING[\s\S]*NODE_ENV is production/,
    );
  });
});
