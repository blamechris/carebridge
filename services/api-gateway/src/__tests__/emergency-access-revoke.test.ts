/**
 * Revoking an emergency-access grant ends it for the grantee immediately:
 * the router loads the grant, marks it revoked and invalidates the cached
 * care-team answer for that user and patient.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TRPCError } from "@trpc/server";
import type { User } from "@carebridge/shared-types";

const GRANT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GRANTEE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PATIENT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const mocks = vi.hoisted(() => {
  const state = {
    rows: [] as unknown[],
    updates: [] as Record<string, unknown>[],
    updateWheres: [] as unknown[],
  };
  const invalidateCareTeamCache = vi.fn(
    async (_userId: string, _patientId: string) => undefined,
  );
  const db = {
    select: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      chain.from = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.limit = vi.fn(async () => state.rows);
      return chain;
    }),
    update: vi.fn(() => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn(async (predicate: unknown) => {
          state.updates.push(set);
          state.updateWheres.push(predicate);
        }),
      })),
    })),
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
  };
  return { state, db, invalidateCareTeamCache };
});

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mocks.db,
  emergencyAccess: {
    id: "emergency_access.id",
    user_id: "emergency_access.user_id",
    patient_id: "emergency_access.patient_id",
  },
  auditLog: {},
  patients: { id: "patients.id" },
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ eq: col, val }),
  and: (...args: unknown[]) => ({ and: args }),
  gt: (col: unknown, val: unknown) => ({ gt: col, val }),
  isNull: (col: unknown) => ({ isNull: col }),
  desc: (col: unknown) => ({ desc: col }),
}));

vi.mock("../middleware/rbac.js", async () => {
  const actual = await vi.importActual<typeof import("@carebridge/shared-types")>(
    "@carebridge/shared-types",
  );
  return {
    assertPermission: (user: User, permission: string, message = "Access denied") => {
      if (!actual.hasPermission(user, permission)) {
        throw new TRPCError({ code: "FORBIDDEN", message });
      }
    },
    invalidateCareTeamCache: (userId: string, patientId: string) =>
      mocks.invalidateCareTeamCache(userId, patientId),
  };
});

import { emergencyAccessRbacRouter } from "../routers/emergency-access.js";
import type { Context } from "../context.js";

function makeUser(role: User["role"]): User {
  return {
    id: `user-${role}`,
    email: `${role}@carebridge.dev`,
    name: role,
    role,
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  } as User;
}

function callerFor(user: User) {
  const ctx: Context = {
    db: mocks.db as unknown as Context["db"],
    user,
    sessionId: "session-1",
    requestId: "req-1",
    clientIp: null,
  };
  return emergencyAccessRbacRouter.createCaller(ctx);
}

describe("emergencyAccess.revoke", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.rows = [];
    mocks.state.updates = [];
    mocks.state.updateWheres = [];
  });

  it("answers NOT_FOUND for an unknown grant and changes nothing", async () => {
    await expect(
      callerFor(makeUser("admin")).revoke({ accessId: GRANT_ID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.state.updates).toHaveLength(0);
    expect(mocks.invalidateCareTeamCache).not.toHaveBeenCalled();
  });

  it("marks the grant revoked and invalidates the grantee's cached answer", async () => {
    mocks.state.rows = [{ id: GRANT_ID, user_id: GRANTEE_ID, patient_id: PATIENT_ID }];

    const result = await callerFor(makeUser("admin")).revoke({ accessId: GRANT_ID });

    expect(result).toEqual({ revoked: true });
    expect(mocks.state.updates[0]).toMatchObject({
      revoked_at: expect.any(String),
      revoked_by: "user-admin",
    });
    expect(mocks.invalidateCareTeamCache).toHaveBeenCalledWith(GRANTEE_ID, PATIENT_ID);
  });

  it("updates the grant whose id was asked for", async () => {
    mocks.state.rows = [{ id: GRANT_ID, user_id: GRANTEE_ID, patient_id: PATIENT_ID }];
    await callerFor(makeUser("admin")).revoke({ accessId: GRANT_ID });
    expect(mocks.state.updateWheres).toEqual([
      { eq: "emergency_access.id", val: GRANT_ID },
    ]);
  });

  it("is refused for a non-admin", async () => {
    mocks.state.rows = [{ id: GRANT_ID, user_id: GRANTEE_ID, patient_id: PATIENT_ID }];
    await expect(
      callerFor(makeUser("physician")).revoke({ accessId: GRANT_ID }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.invalidateCareTeamCache).not.toHaveBeenCalled();
  });
});

describe("emergencyAccess.request", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.rows = [{ id: PATIENT_ID }];
  });

  it("drops the cached answer for the requester and patient", async () => {
    const result = await callerFor(makeUser("physician")).request({
      patientId: PATIENT_ID,
      justification: "Urgent consult needed",
    });
    expect(result.duration_hours).toBeGreaterThan(0);
    expect(mocks.invalidateCareTeamCache).toHaveBeenCalledWith(
      "user-physician",
      PATIENT_ID,
    );
  });
});
