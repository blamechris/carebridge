/**
 * filterReachablePatientIds: list-style answers for the patient-access rule.
 * Clinical roles are answered from two queries and nothing is recorded.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  assigned: [] as { patient_id: string }[],
  grants: [] as { patient_id: string }[],
  selects: 0,
  inserts: 0,
  grantWhere: undefined as unknown,
  careTeamAnswer: false,
}));

vi.mock("@carebridge/db-schema", () => {
  const table = (name: string) =>
    new Proxy(
      { __table: name },
      { get: (t, col) => (col === "__table" ? t.__table : `${name}.${String(col)}`) },
    );
  const db = {
    select: () => {
      state.selects += 1;
      let name = "";
      const c: Record<string, unknown> = {};
      c.from = (t: { __table: string }) => {
        name = t.__table;
        return c;
      };
      c.where = (predicate: unknown) => {
        if (name === "emergencyAccess") state.grantWhere = predicate;
        return c;
      };
      c.innerJoin = () => c;
      c.limit = () => c;
      c.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(name === "emergencyAccess" ? state.grants : state.assigned).then(resolve);
      return c;
    },
    insert: () => {
      state.inserts += 1;
      return { values: async () => undefined };
    },
  };
  return {
    getDb: () => db,
    careTeamAssignments: table("careTeamAssignments"),
    emergencyAccess: table("emergencyAccess"),
    familyRelationships: table("familyRelationships"),
    users: table("users"),
  };
});

vi.mock("drizzle-orm", () => {
  const op =
    (name: string) =>
    (...args: unknown[]) => ({ op: name, args });
  return {
    eq: op("eq"),
    and: op("and"),
    gt: op("gt"),
    isNull: op("isNull"),
    inArray: op("inArray"),
  };
});

vi.mock("./rbac.js", () => ({
  assertCareTeamAccess: vi.fn(async () => state.careTeamAnswer),
}));

import { filterReachablePatientIds, PatientAccess } from "./patient-access.js";

const nurse = { id: "user-nurse", role: "nurse" as const };

describe("filterReachablePatientIds", () => {
  beforeEach(() => {
    state.assigned = [];
    state.grants = [];
    state.selects = 0;
    state.inserts = 0;
    state.grantWhere = undefined;
    state.careTeamAnswer = false;
  });

  it("keeps a patient the clinician is assigned to", async () => {
    state.assigned = [{ patient_id: "p-1" }];
    const result = await filterReachablePatientIds(nurse, ["p-1"], PatientAccess.messaging);
    expect(result).toEqual(["p-1"]);
    expect(state.selects).toBe(1);
  });

  it("drops a patient the clinician is not on the team for", async () => {
    state.assigned = [{ patient_id: "p-1" }];
    const result = await filterReachablePatientIds(nurse, ["p-1", "p-2"], PatientAccess.messaging);
    expect(result).toEqual(["p-1"]);
  });

  it("keeps a patient reached only through an active grant, without writing a record", async () => {
    state.grants = [{ patient_id: "p-2" }];
    const result = await filterReachablePatientIds(nurse, ["p-2"], PatientAccess.messaging);
    expect(result).toEqual(["p-2"]);
    expect(state.selects).toBe(2);
    expect(state.inserts).toBe(0);
  });

  it("limits the grant lookup to unexpired, unrevoked grants for the candidates", async () => {
    await filterReachablePatientIds(nurse, ["p-2"], PatientAccess.messaging);
    const where = state.grantWhere as { args: { op: string }[] };
    expect(where.args.map((a) => a.op)).toEqual(["eq", "inArray", "isNull", "gt"]);
  });

  it("drops a patient whose grant is expired or revoked", async () => {
    // The lookup filters expired and revoked rows, so none come back.
    state.grants = [];
    const result = await filterReachablePatientIds(nurse, ["p-2"], PatientAccess.messaging);
    expect(result).toEqual([]);
  });

  it("answers nothing when the role lacks the rule's permission", async () => {
    state.assigned = [{ patient_id: "p-1" }];
    const result = await filterReachablePatientIds(
      nurse,
      ["p-1"],
      PatientAccess.clinicalWrite("write:labs"),
    );
    expect(result).toEqual([]);
    expect(state.selects).toBe(0);
  });

  it("decides per id for a role outside the clinical roles", async () => {
    const admin = { id: "user-admin", role: "admin" as const };
    expect(
      await filterReachablePatientIds(admin, ["p-1", "p-2"], PatientAccess.messaging),
    ).toEqual(["p-1", "p-2"]);
    const patient = { id: "user-patient", role: "patient" as const, patient_id: "p-1" };
    expect(
      await filterReachablePatientIds(patient, ["p-1", "p-2"], PatientAccess.messaging),
    ).toEqual(["p-1"]);
    expect(state.selects).toBe(0);
  });
});
