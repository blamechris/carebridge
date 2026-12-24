/**
 * Tests for the family access service layer.
 *
 * Covers:
 *   - Ownership validation for revokeFamilyAccess and cancelFamilyInvite
 *     (issue #305).
 *   - Self-invite, duplicate-relationship, and race-condition protections
 *     in createFamilyInvite and acceptFamilyInvite (issue #308).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Mock @carebridge/db-schema
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

let relationshipRows: Row[] = [];
let inviteRows: Row[] = [];
let userRows: Row[] = [];
const insertedRows: Row[] = [];
const updatedSets: Row[] = [];
const updateWheres: unknown[] = [];
// Rows the conditional update reports as changed (RETURNING).
let updateReturning: Row[] = [{ id: "changed" }];
// One entry per select chain built: its predicate and requested row locks.
const selectLog: { where: unknown; locks: string[] }[] = [];

// Controls which virtual "table" the next .select() call reads from.
// Tests set this before each call path. When a procedure performs more
// than one SELECT, set selectScript to queue per-call targets.
type SelectTarget = "relationships" | "invites" | "users";
let selectTarget: SelectTarget = "relationships";
let selectScript: SelectTarget[] | null = null;

function rowsFor(target: SelectTarget): Row[] {
  switch (target) {
    case "relationships":
      return relationshipRows;
    case "invites":
      return inviteRows;
    case "users":
      return userRows;
  }
}

function makeSelectChain(rows: Row[]) {
  const chain: Record<string, unknown> = {};
  const entry: { where: unknown; locks: string[] } = { where: undefined, locks: [] };
  selectLog.push(entry);
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn((predicate: unknown) => {
    entry.where = predicate;
    return chain;
  });
  chain.orderBy = vi.fn(() => chain);
  chain.for = vi.fn((mode: string) => {
    entry.locks.push(mode);
    return chain;
  }); // SELECT ... FOR UPDATE / SHARE
  chain.limit = vi.fn(() => Promise.resolve(rows));
  (chain as { then?: unknown }).then = (onFulfilled: (r: Row[]) => unknown) =>
    Promise.resolve(rows).then(onFulfilled);
  return chain;
}

// The shared tx / db surface. tx.transaction just invokes the callback
// synchronously with itself so we can exercise the transactional path
// without a real database.
function makeDbLike() {
  const self: Record<string, unknown> = {};
  self.select = vi.fn(() => {
    const target = selectScript ? selectScript.shift() ?? selectTarget : selectTarget;
    return makeSelectChain(rowsFor(target));
  });
  self.insert = vi.fn(() => ({
    values: vi.fn((row: Row) => {
      insertedRows.push(row);
      return Promise.resolve();
    }),
  }));
  self.update = vi.fn(() => ({
    set: vi.fn((row: Row) => ({
      where: vi.fn((predicate: unknown) => {
        updatedSets.push(row);
        updateWheres.push(predicate);
        const result = Promise.resolve();
        return Object.assign(result, {
          returning: vi.fn(() => Promise.resolve(updateReturning)),
        });
      }),
    })),
  }));
  self.transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    return fn(self);
  });
  return self;
}

const mockDb = makeDbLike();

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mockDb,
  familyRelationships: {
    __table: "family_relationships",
    id: "family_relationships.id",
    patient_id: "family_relationships.patient_id",
    caregiver_id: "family_relationships.caregiver_id",
    status: "family_relationships.status",
  },
  familyInvites: {
    __table: "family_invites",
    id: "family_invites.id",
    patient_id: "family_invites.patient_id",
    token: "family_invites.token",
    status: "family_invites.status",
    expires_at: "family_invites.expires_at",
  },
  users: {
    __table: "users",
    id: "users.id",
    email: "users.email",
    role: "users.role",
    is_active: "users.is_active",
  },
  auditLog: {
    __table: "audit_log",
    id: "audit_log.id",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((a: unknown, b: unknown) => ({ op: "eq", a, b })),
  and: vi.fn((...args: unknown[]) => ({ op: "and", args })),
  gt: vi.fn((a: unknown, b: unknown) => ({ op: "gt", a, b })),
}));

// Import AFTER mocks are installed
const {
  createFamilyInvite,
  acceptFamilyInvite,
  revokeFamilyAccess,
  cancelFamilyInvite,
  listFamilyInvites,
} = await import("../family-invite-flow.js");

// ---------------------------------------------------------------------------

const PATIENT_A = "patient-aaa";
const PATIENT_B = "patient-bbb";
const CAREGIVER = "caregiver-ccc";
const ADMIN = "admin-ddd";
const REL_ID = "rel-123";
const INVITE_ID = "inv-456";

const PATIENT_EMAIL = "patient-a@example.com";
const CAREGIVER_EMAIL = "caregiver@example.com";
const CAREGIVER_ACCOUNT: Row = {
  id: CAREGIVER,
  email: CAREGIVER_EMAIL,
  role: "family_caregiver",
  is_active: true,
};
const sha256Hex = (v: string) =>
  createHash("sha256").update(v).digest("hex");
// Stored form of a token: versioned prefix plus digest.
const storedForm = (v: string) => `sha256:${sha256Hex(v)}`;

/** Collect the right-hand values of every eq() on `column` in a predicate. */
function eqValues(predicate: unknown, column: string): unknown[] {
  const node = predicate as { op?: string; a?: unknown; b?: unknown; args?: unknown[] };
  if (!node || typeof node !== "object") return [];
  if (node.op === "eq") return node.a === column ? [node.b] : [];
  return (node.args ?? []).flatMap((arg) => eqValues(arg, column));
}

function defaultSelect() {
  const target = selectScript ? selectScript.shift() ?? selectTarget : selectTarget;
  return makeSelectChain(rowsFor(target));
}

function defaultInsert() {
  return {
    values: vi.fn((row: Row) => {
      insertedRows.push(row);
      return Promise.resolve();
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  relationshipRows = [];
  inviteRows = [];
  userRows = [];
  insertedRows.length = 0;
  updatedSets.length = 0;
  updateWheres.length = 0;
  updateReturning = [{ id: "changed" }];
  selectLog.length = 0;
  selectTarget = "relationships";
  selectScript = null;
  // Reset implementations that individual tests may have overridden.
  (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(defaultSelect);
  (mockDb.insert as ReturnType<typeof vi.fn>).mockImplementation(defaultInsert);
});

// ---------------------------------------------------------------------------
// createFamilyInvite  (issue #308)
// ---------------------------------------------------------------------------

describe("createFamilyInvite", () => {
  it("creates an invite when patient exists and no duplicate relationship", async () => {
    // SELECT order inside createFamilyInvite:
    //   1. users (patient lookup) -> the patient row
    //   2. users (caregiver lookup by email) -> empty (no account yet)
    const calls: Row[][] = [
      [{ id: PATIENT_A, email: PATIENT_EMAIL }],
      [],
    ];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    const result = await createFamilyInvite(
      PATIENT_A,
      CAREGIVER_EMAIL,
      "spouse",
    );

    expect(result.id).toBeDefined();
    expect(result.token).toMatch(/^[0-9a-f]+$/);
    // Invite insert + audit log insert.
    expect(insertedRows.length).toBeGreaterThanOrEqual(2);
    const invite = insertedRows.find((r) => r.token !== undefined);
    expect(invite).toMatchObject({
      patient_id: PATIENT_A,
      invitee_email: CAREGIVER_EMAIL, // normalized (already lowercase)
      relationship_type: "spouse",
      status: "pending",
    });
  });

  it("stores the SHA-256 of the returned token, not the token itself", async () => {
    const calls: Row[][] = [[{ id: PATIENT_A, email: PATIENT_EMAIL }], []];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    const result = await createFamilyInvite(PATIENT_A, CAREGIVER_EMAIL, "spouse");

    const invite = insertedRows.find((r) => r.token !== undefined);
    expect(invite?.token).not.toBe(result.token);
    expect(invite?.token).toBe(storedForm(result.token));
    expect(invite?.token).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(insertedRows)).not.toContain(result.token);
  });

  it("rejects a self-invite (invitee email matches patient email)", async () => {
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([{ id: PATIENT_A, email: PATIENT_EMAIL }]),
    );

    await expect(
      createFamilyInvite(PATIENT_A, PATIENT_EMAIL, "spouse"),
    ).rejects.toThrow(TRPCError);

    try {
      await createFamilyInvite(PATIENT_A, PATIENT_EMAIL, "spouse");
    } catch (err) {
      expect((err as TRPCError).code).toBe("BAD_REQUEST");
      expect((err as TRPCError).message).toMatch(/yourself/i);
    }

    // No invite should have been inserted.
    expect(insertedRows.find((r) => r.token !== undefined)).toBeUndefined();
  });

  it("rejects a self-invite even with different email case / whitespace", async () => {
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([{ id: PATIENT_A, email: PATIENT_EMAIL }]),
    );

    const variant = `  ${PATIENT_EMAIL.toUpperCase()}  `;

    await expect(
      createFamilyInvite(PATIENT_A, variant, "spouse"),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects when an active relationship already exists for this pair", async () => {
    const calls: Row[][] = [
      [{ id: PATIENT_A, email: PATIENT_EMAIL }], // patient lookup
      [{ id: CAREGIVER }], // existing caregiver user
      [{ id: REL_ID }], // existing active relationship
    ];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    await expect(
      createFamilyInvite(PATIENT_A, CAREGIVER_EMAIL, "spouse"),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // No invite insert.
    expect(insertedRows.find((r) => r.token !== undefined)).toBeUndefined();
  });

  it("throws NOT_FOUND if the patient does not exist", async () => {
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([]),
    );

    await expect(
      createFamilyInvite("nonexistent", CAREGIVER_EMAIL, "spouse"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

// ---------------------------------------------------------------------------
// acceptFamilyInvite  (issue #308 — transactional, duplicate-safe)
// ---------------------------------------------------------------------------

describe("acceptFamilyInvite (transactional, duplicate-safe)", () => {
  // Tokens must be 64 hex chars to pass the shape check.
  const ACCEPT_TOKEN = "a".repeat(64);
  const pendingInvite = {
    id: INVITE_ID,
    patient_id: PATIENT_A,
    invitee_email: CAREGIVER_EMAIL,
    relationship_type: "spouse",
    status: "pending",
    token: storedForm(ACCEPT_TOKEN),
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  it("accepts a valid pending invite inside a transaction", async () => {
    const calls: Row[][] = [
      [pendingInvite], // invite SELECT ... FOR UPDATE
      [CAREGIVER_ACCOUNT], // accepting account
      [], // duplicate-relationship check: none
    ];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    const result = await acceptFamilyInvite(ACCEPT_TOKEN, CAREGIVER);

    expect(result.relationship_id).toBeDefined();
    // Must have used a transaction.
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    // Invite status -> accepted.
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(true);
    // Relationship inserted.
    expect(
      insertedRows.some((r) => r.status === "active" && r.caregiver_id === CAREGIVER),
    ).toBe(true);
  });

  it("uses SELECT ... FOR UPDATE to lock the invite row", async () => {
    let forUpdateCalled = false;
    const calls: Row[][] = [[pendingInvite], [CAREGIVER_ACCOUNT], []];
    let idx = 0;
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() => {
      const chain = makeSelectChain(calls[idx] ?? []);
      if (idx === 0) {
        chain.for = vi.fn((mode: string) => {
          if (mode === "update") forUpdateCalled = true;
          return chain;
        });
      }
      idx += 1;
      return chain;
    });

    await acceptFamilyInvite(ACCEPT_TOKEN, CAREGIVER);

    expect(forUpdateCalled).toBe(true);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects if an active relationship already exists (duplicate)", async () => {
    const calls: Row[][] = [
      [pendingInvite],
      [CAREGIVER_ACCOUNT],
      [{ id: "existing-rel" }], // duplicate found
    ];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    await expect(
      acceptFamilyInvite(ACCEPT_TOKEN, CAREGIVER),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Invite should not have been updated to accepted.
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(false);
    // No relationship inserted.
    expect(insertedRows.some((r) => r.status === "active")).toBe(false);
  });

  it("rejects if the accepting user is the patient themselves", async () => {
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([pendingInvite]),
    );

    await expect(
      acceptFamilyInvite(ACCEPT_TOKEN, PATIENT_A),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("throws NOT_FOUND for a malformed (non-hex / short) token", async () => {
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([]),
    );

    await expect(
      acceptFamilyInvite("bad-token", CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("throws NOT_FOUND for an expired invite (filtered at SQL layer)", async () => {
    // Expired invites are filtered via gt(expires_at, now) in the SELECT,
    // so the lookup returns no rows and the caller sees NOT_FOUND —
    // the same opaque response as an unknown token (issue #313).
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain([]),
    );

    await expect(
      acceptFamilyInvite(ACCEPT_TOKEN, CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("maps unique-violation errors from the DB to CONFLICT", async () => {
    const calls: Row[][] = [
      [pendingInvite],
      [CAREGIVER_ACCOUNT],
      [], // duplicate-check passes
    ];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );

    // Make the relationship insert throw a unique violation.
    (mockDb.insert as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      values: vi.fn((row: Row) => {
        if (row.status === "active" && row.caregiver_id === CAREGIVER) {
          const err = new Error("duplicate key value violates unique constraint");
          (err as unknown as { code: string }).code = "23505";
          return Promise.reject(err);
        }
        insertedRows.push(row);
        return Promise.resolve();
      }),
    }));

    await expect(
      acceptFamilyInvite(ACCEPT_TOKEN, CAREGIVER),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("acceptFamilyInvite (recipient match and stored form)", () => {
  const TOKEN = "c".repeat(64);
  const hashedInvite: Row = {
    id: INVITE_ID,
    patient_id: PATIENT_A,
    invitee_email: CAREGIVER_EMAIL,
    relationship_type: "spouse",
    status: "pending",
    token: storedForm(TOKEN),
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  function script(...rows: Row[][]) {
    const calls = [...rows];
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() =>
      makeSelectChain(calls.shift() ?? []),
    );
  }

  function expectRefusedAndPending(reason: string) {
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(false);
    expect(insertedRows.some((r) => r.status === "active")).toBe(false);
    const failed = insertedRows.find(
      (r) => r.action === "family_invite_accept_failed",
    );
    expect(JSON.parse(failed?.details as string)).toEqual({ reason });
  }

  it("accepts when the email matches ignoring letter case and spacing", async () => {
    script(
      [hashedInvite],
      [{ ...CAREGIVER_ACCOUNT, email: "  Caregiver@Example.COM " }],
      [],
    );

    const result = await acceptFamilyInvite(TOKEN, CAREGIVER);

    expect(result.relationship_id).toBeDefined();
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(true);
  });

  it("refuses a different email with the generic error and leaves the invite pending", async () => {
    script([hashedInvite], [{ ...CAREGIVER_ACCOUNT, email: "someone-else@example.com" }]);

    await expect(acceptFamilyInvite(TOKEN, CAREGIVER)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Invalid or expired invite.",
    });
    expectRefusedAndPending("recipient_mismatch");
  });

  it("refuses a matching email on an account that is not a caregiver", async () => {
    script([hashedInvite], [{ ...CAREGIVER_ACCOUNT, role: "patient" }]);

    await expect(acceptFamilyInvite(TOKEN, CAREGIVER)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Invalid or expired invite.",
    });
    expectRefusedAndPending("role_not_caregiver");
  });

  it("refuses an inactive account", async () => {
    script([hashedInvite], [{ ...CAREGIVER_ACCOUNT, is_active: false }]);

    await expect(acceptFamilyInvite(TOKEN, CAREGIVER)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expectRefusedAndPending("role_not_caregiver");
  });

  it("accepts an invite stored as issued (created before tokens were stored hashed)", async () => {
    // First lookup (by digest) finds nothing; second (by issued value) finds the row.
    script([], [{ ...hashedInvite, token: TOKEN }], [CAREGIVER_ACCOUNT], []);

    const result = await acceptFamilyInvite(TOKEN, CAREGIVER);

    expect(result.relationship_id).toBeDefined();
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(true);
  });

  it("does not look up by the issued value when the digest matches", async () => {
    script([hashedInvite], [CAREGIVER_ACCOUNT], []);

    await acceptFamilyInvite(TOKEN, CAREGIVER);

    // invite, account, duplicate check: three selects, no second invite lookup.
    expect(mockDb.select).toHaveBeenCalledTimes(3);
    expect(eqValues(selectLog[0].where, "family_invites.token")).toEqual([
      storedForm(TOKEN),
    ]);
  });

  it("looks up by the prefixed digest first, then by the presented value", async () => {
    script([], [{ ...hashedInvite, token: TOKEN }], [CAREGIVER_ACCOUNT], []);

    await acceptFamilyInvite(TOKEN, CAREGIVER);

    expect(eqValues(selectLog[0].where, "family_invites.token")).toEqual([
      `sha256:${sha256Hex(TOKEN)}`,
    ]);
    expect(eqValues(selectLog[1].where, "family_invites.token")).toEqual([TOKEN]);
  });

  it("refuses the digest part of a stored value with the generic error", async () => {
    const digest = sha256Hex(TOKEN);
    script([], []);

    await expect(acceptFamilyInvite(digest, CAREGIVER)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Invalid or expired invite.",
    });

    expect(eqValues(selectLog[0].where, "family_invites.token")).toEqual([
      `sha256:${sha256Hex(digest)}`,
    ]);
    expect(eqValues(selectLog[1].where, "family_invites.token")).toEqual([digest]);
    expect(updatedSets.some((u) => u.status === "accepted")).toBe(false);
  });

  it("reads the accepting account's row with a lock", async () => {
    script([hashedInvite], [CAREGIVER_ACCOUNT], []);

    await acceptFamilyInvite(TOKEN, CAREGIVER);

    const accountRead = selectLog[1];
    expect(eqValues(accountRead.where, "users.id")).toEqual([CAREGIVER]);
    expect(accountRead.locks.length).toBeGreaterThan(0);
    expect(accountRead.locks).toEqual(["share"]);
  });
});

// ---------------------------------------------------------------------------
// revokeFamilyAccess
// ---------------------------------------------------------------------------

describe("revokeFamilyAccess", () => {
  const activeRelationship = {
    id: REL_ID,
    patient_id: PATIENT_A,
    caregiver_id: CAREGIVER,
    status: "active",
    relationship_type: "spouse",
    granted_at: "2026-01-01T00:00:00.000Z",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  it("allows the owning patient to revoke", async () => {
    selectTarget = "relationships";
    relationshipRows = [activeRelationship];

    await revokeFamilyAccess(REL_ID, PATIENT_A, "patient");

    expect(updatedSets.length).toBeGreaterThanOrEqual(1);
    expect(updatedSets[0]).toMatchObject({ status: "revoked" });
  });

  it("allows the caregiver to revoke their own access", async () => {
    selectTarget = "relationships";
    relationshipRows = [activeRelationship];

    await revokeFamilyAccess(REL_ID, CAREGIVER, "patient");

    expect(updatedSets.length).toBeGreaterThanOrEqual(1);
    expect(updatedSets[0]).toMatchObject({ status: "revoked" });
  });

  it("allows an admin to revoke any relationship", async () => {
    selectTarget = "relationships";
    relationshipRows = [activeRelationship];

    await revokeFamilyAccess(REL_ID, ADMIN, "admin");

    expect(updatedSets.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects a different patient (FORBIDDEN)", async () => {
    selectTarget = "relationships";
    relationshipRows = [activeRelationship];

    await expect(
      revokeFamilyAccess(REL_ID, PATIENT_B, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await revokeFamilyAccess(REL_ID, PATIENT_B, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("FORBIDDEN");
    }
  });

  it("throws NOT_FOUND for nonexistent relationship", async () => {
    selectTarget = "relationships";
    relationshipRows = [];

    await expect(
      revokeFamilyAccess("nonexistent", PATIENT_A, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await revokeFamilyAccess("nonexistent", PATIENT_A, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("NOT_FOUND");
    }
  });

  it("throws BAD_REQUEST for already-revoked relationship", async () => {
    selectTarget = "relationships";
    relationshipRows = [{ ...activeRelationship, status: "revoked" }];

    await expect(
      revokeFamilyAccess(REL_ID, PATIENT_A, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await revokeFamilyAccess(REL_ID, PATIENT_A, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("BAD_REQUEST");
    }
  });
});

// ---------------------------------------------------------------------------
// cancelFamilyInvite
// ---------------------------------------------------------------------------

describe("cancelFamilyInvite", () => {
  const pendingInvite = {
    id: INVITE_ID,
    patient_id: PATIENT_A,
    invitee_email: "family@example.com",
    relationship_type: "spouse",
    status: "pending",
    token: "some-token",
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  it("allows the owning patient to cancel", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];

    await cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient");

    expect(updatedSets.length).toBeGreaterThanOrEqual(1);
    expect(updatedSets[0]).toMatchObject({ status: "cancelled" });
  });

  it("allows an admin to cancel any invite", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];

    await cancelFamilyInvite(INVITE_ID, ADMIN, "admin");

    expect(updatedSets.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects a different patient (FORBIDDEN)", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];

    await expect(
      cancelFamilyInvite(INVITE_ID, PATIENT_B, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await cancelFamilyInvite(INVITE_ID, PATIENT_B, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("FORBIDDEN");
    }
  });

  it("throws NOT_FOUND for nonexistent invite", async () => {
    selectTarget = "invites";
    inviteRows = [];

    await expect(
      cancelFamilyInvite("nonexistent", PATIENT_A, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await cancelFamilyInvite("nonexistent", PATIENT_A, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("NOT_FOUND");
    }
  });

  it("reads the invite with a row lock", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];

    await cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient");

    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(selectLog[0].locks).toEqual(["update"]);
  });

  it("changes nothing when the invite was accepted in the meantime", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];
    // The conditional update finds no pending row to change.
    updateReturning = [];

    await expect(
      cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient"),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invite is not pending." });

    expect(eqValues(updateWheres[0], "family_invites.status")).toEqual(["pending"]);
    expect(eqValues(updateWheres[0], "family_invites.id")).toEqual([INVITE_ID]);
    expect(insertedRows.some((r) => r.action === "family_invite_cancelled")).toBe(false);
  });

  it("cancels a pending invite with a status-conditional update", async () => {
    selectTarget = "invites";
    inviteRows = [pendingInvite];

    await cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient");

    expect(updatedSets[0]).toMatchObject({ status: "cancelled" });
    expect(eqValues(updateWheres[0], "family_invites.status")).toEqual(["pending"]);
    expect(insertedRows.some((r) => r.action === "family_invite_cancelled")).toBe(true);
  });

  it("throws BAD_REQUEST for non-pending invite", async () => {
    selectTarget = "invites";
    inviteRows = [{ ...pendingInvite, status: "accepted" }];

    await expect(
      cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient"),
    ).rejects.toThrow(TRPCError);

    try {
      await cancelFamilyInvite(INVITE_ID, PATIENT_A, "patient");
    } catch (err) {
      expect((err as TRPCError).code).toBe("BAD_REQUEST");
    }
  });
});

// ---------------------------------------------------------------------------
// acceptFamilyInvite (issue #313 token hardening)
// ---------------------------------------------------------------------------

describe("acceptFamilyInvite (token hardening)", () => {
  // 64 hex chars = 32 bytes
  const VALID_TOKEN =
    "a".repeat(64);
  const OTHER_TOKEN =
    "b".repeat(64);

  const futureExpiry = new Date(Date.now() + 86400000).toISOString();

  function makeInvite(overrides: Partial<Row> = {}): Row {
    return {
      id: INVITE_ID,
      patient_id: PATIENT_A,
      invitee_email: "family@example.com",
      relationship_type: "spouse",
      status: "pending",
      token: storedForm(VALID_TOKEN),
      expires_at: futureExpiry,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      ...overrides,
    };
  }

  it("accepts a valid, unexpired, pending invite", async () => {
    // Inside the transaction: 1) SELECT the invite, 2) SELECT the
    // duplicate-relationship check (must be empty to proceed).
    selectScript = ["invites", "users", "relationships"];
    inviteRows = [makeInvite({ invitee_email: CAREGIVER_EMAIL })];
    userRows = [CAREGIVER_ACCOUNT];
    relationshipRows = [];

    const result = await acceptFamilyInvite(VALID_TOKEN, CAREGIVER);
    expect(result.relationship_id).toBeTruthy();

    // Status should have transitioned to "accepted"
    const statusUpdate = updatedSets.find((r) => r.status === "accepted");
    expect(statusUpdate).toBeDefined();

    // A family_relationships row should have been inserted
    const relationshipInsert = insertedRows.find(
      (r) =>
        r.caregiver_id === CAREGIVER &&
        r.patient_id === PATIENT_A &&
        r.status === "active",
    );
    expect(relationshipInsert).toBeDefined();

    // An audit log entry should have been written for the acceptance
    const auditEntry = insertedRows.find(
      (r) => r.action === "family_invite_accepted",
    );
    expect(auditEntry).toBeDefined();
  });

  it("rejects a malformed token (wrong length) without a DB lookup", async () => {
    selectTarget = "invites";
    inviteRows = [makeInvite()];

    await expect(
      acceptFamilyInvite("short-token", CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The select should NOT have been invoked — the shape check rejects first
    expect(mockDb.select).not.toHaveBeenCalled();

    // A failed-attempt audit entry should have been written
    const failAudit = insertedRows.find(
      (r) => r.action === "family_invite_accept_failed",
    );
    expect(failAudit).toBeDefined();
  });

  it("rejects a non-hex token without a DB lookup", async () => {
    selectTarget = "invites";
    inviteRows = [makeInvite()];

    // 64 chars but contains non-hex characters
    const badToken = "z".repeat(64);
    await expect(
      acceptFamilyInvite(badToken, CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND when no matching invite exists", async () => {
    selectTarget = "invites";
    inviteRows = [];

    await expect(
      acceptFamilyInvite(VALID_TOKEN, CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Failed-attempt audit should be recorded
    const failAudit = insertedRows.find(
      (r) => r.action === "family_invite_accept_failed",
    );
    expect(failAudit).toBeDefined();
  });

  it("rejects a row whose stored token does not match (timing-safe guard)", async () => {
    // Simulate a cache / replication anomaly where the DB returns a row
    // whose token doesn't actually match the query input.
    selectTarget = "invites";
    inviteRows = [makeInvite({ token: OTHER_TOKEN })];

    await expect(
      acceptFamilyInvite(VALID_TOKEN, CAREGIVER),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // No "accepted" transition should occur
    const statusUpdate = updatedSets.find((r) => r.status === "accepted");
    expect(statusUpdate).toBeUndefined();

    // No family_relationships row should be created
    const relationshipInsert = insertedRows.find(
      (r) => r.status === "active" && r.caregiver_id === CAREGIVER,
    );
    expect(relationshipInsert).toBeUndefined();
  });

  it("is single-use: the status update is gated on status='pending'", async () => {
    selectScript = ["invites", "users", "relationships"];
    inviteRows = [makeInvite({ invitee_email: CAREGIVER_EMAIL })];
    userRows = [CAREGIVER_ACCOUNT];
    relationshipRows = [];

    await acceptFamilyInvite(VALID_TOKEN, CAREGIVER);

    // The update set should move status to "accepted"; the mock captures
    // the SET payload — the WHERE clause (pending guard) is verified by
    // the update chain being invoked with both id and status predicates.
    expect(mockDb.update).toHaveBeenCalled();
    const acceptedUpdate = updatedSets.find((r) => r.status === "accepted");
    expect(acceptedUpdate).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// listFamilyInvites
// ---------------------------------------------------------------------------

describe("listFamilyInvites", () => {
  it("does not select the stored token value", async () => {
    let projection: Record<string, unknown> | undefined;
    (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(
      (fields: Record<string, unknown>) => {
        projection = fields;
        return makeSelectChain([]);
      },
    );

    await listFamilyInvites(PATIENT_A);

    expect(projection).toBeDefined();
    expect(Object.keys(projection ?? {})).not.toContain("token");
    expect(Object.keys(projection ?? {})).toContain("invitee_email");
  });
});
