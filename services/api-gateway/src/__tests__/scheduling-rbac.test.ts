import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { User } from "@carebridge/shared-types";

/**
 * RBAC coverage for the scheduling router. Locks in the HIPAA patient-
 * ownership check on appointments.create / appointments.cancel that was
 * missing prior to the security-review finding on PR #890.
 *
 * Test matrix per mutation:
 *   patient          self vs cross-patient
 *   physician/nurse  on-care-team vs off-care-team
 *   specialist       same
 *   admin            unrestricted
 *   family_caregiver active link vs revoked/no link
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PATIENT_RECORD_ID = "aaaa1111-1111-4111-8111-111111111111";
const OTHER_PATIENT_RECORD_ID = "bbbb2222-2222-4222-8222-222222222222";
const PATIENT_USER_ID = "11110000-0000-4000-8000-000000000001";
const PROVIDER_ID = "44444444-4444-4444-8444-444444444444";
const NURSE_ID = "33333333-3333-4333-8333-333333333333";
const SPECIALIST_ID = "55555555-5555-4555-8555-555555555555";
const ADMIN_ID = "66666666-6666-4666-8666-666666666666";
const CAREGIVER_ID = "77777777-7777-4777-8777-777777777777";

const APPOINTMENT_ID = "cccc3333-3333-4333-8333-333333333333";

// A fresh object per call: the mock store hands rows out by reference.
const providerRow = (overrides: Record<string, unknown> = {}) => ({
  id: PROVIDER_ID,
  role: "physician",
  is_active: true,
  ...overrides,
});

const BOOK_INPUT = {
  providerId: PROVIDER_ID,
  appointmentType: "follow_up" as const,
  startTime: "2099-05-01T15:00:00.000Z",
  endTime: "2099-05-01T15:30:00.000Z",
  location: "Main Clinic",
  reason: "follow-up",
};

// Every column of the appointments table.
const APPOINTMENT_COLUMNS = [
  "id",
  "patient_id",
  "provider_id",
  "appointment_type",
  "start_time",
  "end_time",
  "status",
  "location",
  "reason",
  "notes",
  "encounter_id",
  "cancelled_at",
  "cancelled_by",
  "cancel_reason",
  "reminder_24h_job_id",
  "reminder_2h_job_id",
  "created_at",
  "updated_at",
];

// The stored-time guard's pattern, written out independently of the router.
const CANONICAL_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$";

type Predicate = { op: string; args?: Predicate[]; col?: unknown; val?: unknown; values?: unknown[] };
const flatten = (predicate: unknown): Predicate[] => {
  const p = predicate as Predicate | undefined;
  if (!p) return [];
  return p.op === "and" ? (p.args ?? []).flatMap(flatten) : [p];
};
const hasStoredTimeGuard = (predicate: unknown) =>
  flatten(predicate).some((p) => p.op === "sql" && p.values?.includes(CANONICAL_PATTERN));
const overlapPredicate = () =>
  mocks.wheres.find((w) =>
    flatten(w).some((p) => p.op === "lt" && p.col === "appointments.start_time"),
  );

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted so they're available when vi.mock factories fire
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => {
  const fn = vi.fn;

  // Stateful db mock. Each query chain pulls from `state.queue` in order
  // (first `.limit()`/`.where()` resolve returns queue[0], next pulls
  // queue[1], etc). Falls back to `state.default`. Resetting per-test in
  // beforeEach keeps the ordering deterministic.
  const state: { queue: unknown[][]; default: unknown[] } = {
    queue: [],
    default: [],
  };
  // Every predicate handed to `.where`, in call order.
  const wheres: unknown[] = [];

  function nextResult(): unknown[] {
    if (state.queue.length > 0) return state.queue.shift()!;
    return state.default;
  }

  function makeSelectChain() {
    const chain: Record<string, unknown> = {};
    chain.from = fn(() => chain);
    chain.innerJoin = fn(() => chain);
    // .where can either be terminal (awaited directly) or chained with
    // .orderBy / .limit — make the return thenable AND chainable.
    chain.where = fn((predicate: unknown) => {
      wheres.push(predicate);
      const result: Record<string | symbol, unknown> = {
        orderBy: fn(async () => nextResult()),
        limit: fn(async () => nextResult()),
      };
      (result as { then: (resolve: (v: unknown) => void) => unknown }).then = (
        resolve,
      ) => {
        resolve(nextResult());
        return result;
      };
      return result;
    });
    chain.orderBy = fn(async () => nextResult());
    chain.limit = fn(async () => nextResult());
    return chain;
  }

  const insertFn = fn(() => ({ values: fn(async () => undefined) }));

  // db.transaction(cb) — invokes cb with a tx object that mimics select/insert.
  const transactionFn = fn(async (cb: (tx: unknown) => Promise<unknown>) => {
    const tx: Record<string, unknown> = {
      execute: fn(async () => undefined),
      select: fn(() => makeSelectChain()),
      insert: insertFn,
    };
    return cb(tx);
  });

  return {
    state,
    wheres,
    listAssignedPatientIds: fn(async (_userId: string) => [] as string[]),
    makeSelectChain,
    insertFn,
    transactionFn,
    scheduleReminders: fn(async () => ({})),
    cancelReminders: fn(async () => undefined),
    assertCareTeamAccess: fn(async () => true),
    mockDb: {
      select: fn(() => makeSelectChain()),
      insert: insertFn,
      update: fn(() => ({ set: fn(() => ({ where: fn(async () => undefined) })) })),
      transaction: transactionFn,
    },
  };
});

vi.mock("@carebridge/db-schema", () => ({
  getDb: () => mocks.mockDb,
  appointments: {
    id: "appointments.id",
    patient_id: "appointments.patient_id",
    provider_id: "appointments.provider_id",
    start_time: "appointments.start_time",
    end_time: "appointments.end_time",
    status: "appointments.status",
  },
  providerSchedules: {
    id: "provider_schedules.id",
    provider_id: "provider_schedules.provider_id",
    day_of_week: "provider_schedules.day_of_week",
    is_active: "provider_schedules.is_active",
  },
  scheduleBlocks: {
    id: "schedule_blocks.id",
    provider_id: "schedule_blocks.provider_id",
    start_time: "schedule_blocks.start_time",
    end_time: "schedule_blocks.end_time",
  },
  familyRelationships: {
    id: "family_relationships.id",
    patient_id: "family_relationships.patient_id",
    caregiver_id: "family_relationships.caregiver_id",
    status: "family_relationships.status",
    access_scopes: "family_relationships.access_scopes",
  },
  users: {
    id: "users.id",
    patient_id: "users.patient_id",
    role: "users.role",
    is_active: "users.is_active",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ op: "eq", col, val }),
  and: (...args: unknown[]) => ({ op: "and", args }),
  gt: (col: unknown, val: unknown) => ({ op: "gt", col, val }),
  gte: (col: unknown, val: unknown) => ({ op: "gte", col, val }),
  lt: (col: unknown, val: unknown) => ({ op: "lt", col, val }),
  lte: (col: unknown, val: unknown) => ({ op: "lte", col, val }),
  ne: (col: unknown, val: unknown) => ({ op: "ne", col, val }),
  desc: (col: unknown) => ({ op: "desc", col }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: "sql",
    text: strings.join("?"),
    values,
  }),
  getTableColumns: () =>
    Object.fromEntries(APPOINTMENT_COLUMNS.map((name) => [name, name])),
}));

vi.mock("../middleware/patient-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middleware/patient-access.js")>()),
  listAssignedPatientIds: mocks.listAssignedPatientIds,
}));

vi.mock("@carebridge/scheduling", () => ({
  scheduleReminders: mocks.scheduleReminders,
  cancelReminders: mocks.cancelReminders,
}));

vi.mock("../middleware/rbac.js", () => ({
  assertCareTeamAccess: mocks.assertCareTeamAccess,
}));

import { schedulingRbacRouter } from "../routers/scheduling.js";
import type { Context } from "../context.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUser(
  role: User["role"],
  id: string,
  overrides: Partial<User> = {},
): User {
  return {
    id,
    email: `${role}@carebridge.dev`,
    name: `Test ${role}`,
    role,
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeContext(user: User | null): Context {
  return {
    db: mocks.mockDb as unknown as Context["db"],
    user,
    sessionId: "session-1",
    requestId: "req-1",
    clientIp: null,
  };
}

function callerFor(user: User | null) {
  return schedulingRbacRouter.createCaller(makeContext(user));
}

// ---------------------------------------------------------------------------
// appointments.create
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.appointments.create — patient-ownership enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
  });

  it("rejects unauthenticated callers", async () => {
    const caller = callerFor(null);
    await expect(
      caller.appointments.create({ ...BOOK_INPUT, patientId: PATIENT_RECORD_ID }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  // --- patient role ------------------------------------------------------

  it("allows a patient to book against their own patient_id", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    // tx.select overlapping appointments -> empty (no conflict)
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(patient).appointments.create({
      ...BOOK_INPUT,
      patientId: PATIENT_RECORD_ID,
    });
    expect(result).toMatchObject({ patient_id: PATIENT_RECORD_ID });
  });

  it("returns CONFLICT before inserting or scheduling reminders for an occupied slot", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    mocks.state.queue = [[providerRow()], [{ id: APPOINTMENT_ID }]];

    await expect(
      callerFor(patient).appointments.create(BOOK_INPUT),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.insertFn).not.toHaveBeenCalled();
    expect(mocks.scheduleReminders).not.toHaveBeenCalled();
  });

  it("defaults patient_id from ctx.user.patient_id when omitted", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(patient).appointments.create(BOOK_INPUT);
    expect(result).toMatchObject({ patient_id: PATIENT_RECORD_ID });
  });

  it("rejects a patient booking against a different patient_id (FORBIDDEN)", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    await expect(
      callerFor(patient).appointments.create({
        ...BOOK_INPUT,
        patientId: OTHER_PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Never enters the transaction / insert path
    expect(mocks.transactionFn).not.toHaveBeenCalled();
  });

  // --- clinician roles (physician / nurse / specialist) ------------------

  it("allows a physician on the care team to book for a patient", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
    const physician = makeUser("physician", PROVIDER_ID);
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(physician).appointments.create({
      ...BOOK_INPUT,
      patientId: PATIENT_RECORD_ID,
    });
    expect(result).toMatchObject({ patient_id: PATIENT_RECORD_ID });
    expect(mocks.assertCareTeamAccess).toHaveBeenCalledWith(
      PROVIDER_ID,
      PATIENT_RECORD_ID,
      null,
    );
  });

  it("rejects a physician NOT on the care team (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const physician = makeUser("physician", PROVIDER_ID);
    await expect(
      callerFor(physician).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.transactionFn).not.toHaveBeenCalled();
  });

  it("rejects a nurse NOT on the care team (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const nurse = makeUser("nurse", NURSE_ID);
    await expect(
      callerFor(nurse).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects a specialist NOT on the care team (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const specialist = makeUser("specialist", SPECIALIST_ID);
    await expect(
      callerFor(specialist).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects clinician create when patientId is missing (BAD_REQUEST)", async () => {
    const physician = makeUser("physician", PROVIDER_ID);
    await expect(
      callerFor(physician).appointments.create(BOOK_INPUT),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  // --- admin -------------------------------------------------------------

  it("allows an admin to book cross-patient (unrestricted)", async () => {
    const admin = makeUser("admin", ADMIN_ID);
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(admin).appointments.create({
      ...BOOK_INPUT,
      patientId: OTHER_PATIENT_RECORD_ID,
    });
    expect(result).toMatchObject({ patient_id: OTHER_PATIENT_RECORD_ID });
    expect(mocks.assertCareTeamAccess).not.toHaveBeenCalled();
  });

  // --- family_caregiver --------------------------------------------------

  it("allows a family_caregiver whose relationship includes view_appointments to book", async () => {
    const caregiver = makeUser("family_caregiver", CAREGIVER_ID);
    // Queue: [active relationship row, provider lookup, overlapping check empty]
    mocks.state.queue = [[{ id: "rel-1", access_scopes: ["view_appointments"] }], [providerRow()], []];
    const result = await callerFor(caregiver).appointments.create({
      ...BOOK_INPUT,
      patientId: PATIENT_RECORD_ID,
    });
    expect(result).toMatchObject({ patient_id: PATIENT_RECORD_ID });
  });

  it("rejects a family_caregiver whose relationship lacks view_appointments (FORBIDDEN)", async () => {
    const caregiver = makeUser("family_caregiver", CAREGIVER_ID);
    // Queue: active relationship row with the default scope set
    mocks.state.queue = [[{ id: "rel-1", access_scopes: null }]];
    await expect(
      callerFor(caregiver).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.transactionFn).not.toHaveBeenCalled();
  });

  it("rejects a family_caregiver with no active relationship (FORBIDDEN)", async () => {
    const caregiver = makeUser("family_caregiver", CAREGIVER_ID);
    // Queue: hasActiveFamilyLink -> empty (no row found)
    mocks.state.queue = [[]];
    await expect(
      callerFor(caregiver).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.transactionFn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// appointments.create — time and provider validation
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.appointments.create — time and provider validation", () => {
  const patient = () =>
    makeUser("patient", PATIENT_USER_ID, { patient_id: PATIENT_RECORD_ID });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
  });

  it.each([
    ["a start that is not a date-time", { startTime: "tomorrow morning" }],
    ["an end that is not a date-time", { endTime: "not-a-time" }],
    ["a date-time without an offset", { startTime: "2099-05-01T15:00:00" }],
    ["an end without an offset", { endTime: "2099-05-01T15:30:00" }],
    ["an offset outside the valid range", { startTime: "2099-05-01T15:00:00+24:00" }],
    ["a year before 2000", {
      startTime: "1999-05-01T15:00:00.000Z",
      endTime: "1999-05-01T15:30:00.000Z",
    }],
    ["a year after 2100", {
      startTime: "2101-05-01T15:00:00.000Z",
      endTime: "2101-05-01T15:30:00.000Z",
    }],
    ["a value that normalises past year 9999", {
      startTime: "9999-12-31T23:59:59-01:00",
      endTime: "9999-12-31T23:59:59-01:00",
    }],
    ["a start 6 minutes ago", {
      startTime: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
      endTime: new Date(Date.now() + 24 * 60 * 1000).toISOString(),
    }],
    ["an end equal to the start", { endTime: "2099-05-01T15:00:00.000Z" }],
    ["an end before the start", { endTime: "2099-05-01T14:30:00.000Z" }],
    ["a duration over 8 hours", { endTime: "2099-05-01T23:30:00.000Z" }],
    ["a start in the past", {
      startTime: "2020-05-01T15:00:00.000Z",
      endTime: "2020-05-01T15:30:00.000Z",
    }],
  ])("rejects %s with BAD_REQUEST", async (_name, override) => {
    mocks.state.queue = [[providerRow()], []];
    await expect(
      callerFor(patient()).appointments.create({ ...BOOK_INPUT, ...override }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.transactionFn).not.toHaveBeenCalled();
    expect(mocks.insertFn).not.toHaveBeenCalled();
  });

  it("rejects a duration of 8 hours and 1 minute", async () => {
    mocks.state.queue = [[providerRow()], []];
    await expect(
      callerFor(patient()).appointments.create({
        ...BOOK_INPUT,
        endTime: "2099-05-01T23:01:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("accepts a duration of exactly 8 hours", async () => {
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(patient()).appointments.create({
      ...BOOK_INPUT,
      endTime: "2099-05-01T23:00:00.000Z",
    });
    expect(result).toMatchObject({ end_time: "2099-05-01T23:00:00.000Z" });
  });

  it("accepts a start 4 minutes ago", async () => {
    const start = new Date(Date.now() - 4 * 60 * 1000);
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(patient()).appointments.create({
      ...BOOK_INPUT,
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 30 * 60 * 1000).toISOString(),
    });
    expect(result).toMatchObject({ status: "scheduled" });
  });

  it.each([
    ["no such user", []],
    ["an inactive user", [providerRow({ is_active: false })]],
    ["a patient account", [providerRow({ role: "patient" })]],
    ["an admin account", [providerRow({ role: "admin" })]],
    ["a caregiver account", [providerRow({ role: "family_caregiver" })]],
  ])("rejects a providerId naming %s with BAD_REQUEST", async (_name, rows) => {
    mocks.state.queue = [rows];
    await expect(
      callerFor(patient()).appointments.create(BOOK_INPUT),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This provider is not available for online booking." });
    expect(mocks.transactionFn).not.toHaveBeenCalled();
  });

  it.each(["physician", "specialist", "nurse"])("accepts a %s as provider", async (role) => {
    mocks.state.queue = [[providerRow({ role })], []];
    const result = await callerFor(patient()).appointments.create(BOOK_INPUT);
    expect(result).toMatchObject({ provider_id: PROVIDER_ID });
  });

  it("checks patient access before looking the provider up", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    mocks.state.queue = [];
    await expect(
      callerFor(makeUser("physician", NURSE_ID)).appointments.create({
        ...BOOK_INPUT,
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("compares an input with an offset using its normalised value", async () => {
    mocks.wheres.length = 0;
    mocks.state.queue = [[providerRow()], []];
    await callerFor(patient()).appointments.create({
      ...BOOK_INPUT,
      startTime: "2099-05-01T17:00:00+02:00",
      endTime: "2099-05-01T17:30:00+02:00",
    });
    const predicates = flatten(overlapPredicate());
    expect(predicates).toContainEqual({
      op: "lt",
      col: "appointments.start_time",
      val: "2099-05-01T15:30:00.000Z",
    });
    expect(predicates).toContainEqual({
      op: "gt",
      col: "appointments.end_time",
      val: "2099-05-01T15:00:00.000Z",
    });
  });

  it("includes the stored-time guard in the overlap query", async () => {
    mocks.wheres.length = 0;
    mocks.state.queue = [[providerRow()], []];
    await callerFor(patient()).appointments.create(BOOK_INPUT);
    expect(hasStoredTimeGuard(overlapPredicate())).toBe(true);
  });

  it("stores times in normalised ISO form", async () => {
    mocks.state.queue = [[providerRow()], []];
    const result = await callerFor(patient()).appointments.create({
      ...BOOK_INPUT,
      startTime: "2099-05-01T17:00:00+02:00",
      endTime: "2099-05-01T17:30:00+02:00",
    });
    expect(result).toMatchObject({
      start_time: "2099-05-01T15:00:00.000Z",
      end_time: "2099-05-01T15:30:00.000Z",
    });
  });
});

// ---------------------------------------------------------------------------
// listByProvider / availability — range input
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter list inputs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
  });

  it("rejects a listByProvider range that is not a date or date-time", async () => {
    await expect(
      callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider({
        startDate: "yesterday",
        endDate: "2099-05-01T23:59:59.999Z",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("accepts the full-day range the clinician portal sends", async () => {
    await expect(
      callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider({
        startDate: "2099-05-01T00:00:00.000Z",
        endDate: "2099-05-01T23:59:59.999Z",
      }),
    ).resolves.toEqual([]);
  });

  it("rejects an availability date that is not a calendar date", async () => {
    await expect(
      callerFor(makeUser("physician", PROVIDER_ID)).schedule.availability({
        providerId: PROVIDER_ID,
        date: "2099-02-30",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

// ---------------------------------------------------------------------------
// listByProvider — full rows and busy slots
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.appointments.listByProvider — busy slots", () => {
  const fullRow = (overrides: Record<string, unknown> = {}) => ({
    id: APPOINTMENT_ID,
    patient_id: OTHER_PATIENT_RECORD_ID,
    provider_id: PROVIDER_ID,
    appointment_type: "follow_up",
    start_time: "2099-05-01T15:00:00.000Z",
    end_time: "2099-05-01T15:30:00.000Z",
    status: "confirmed",
    location: "Room 4",
    reason: "knee follow-up",
    notes: "bring prior imaging",
    encounter_id: "enc-123",
    cancelled_at: "2099-04-01T09:00:00.000Z",
    cancelled_by: ADMIN_ID,
    cancel_reason: "patient request",
    reminder_24h_job_id: "job-24h",
    reminder_2h_job_id: "job-2h",
    created_at: "2099-03-01T09:00:00.000Z",
    updated_at: "2099-03-02T09:00:00.000Z",
    ...overrides,
  });
  const expectedBusySlot = (row: ReturnType<typeof fullRow>) => ({
    ...Object.fromEntries(APPOINTMENT_COLUMNS.map((name) => [name, null])),
    id: row.id,
    provider_id: row.provider_id,
    start_time: row.start_time,
    end_time: row.end_time,
    status: row.status,
    appointment_type: row.appointment_type,
  });
  const range = {
    startDate: "2099-05-01T00:00:00.000Z",
    endDate: "2099-05-01T23:59:59.999Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wheres.length = 0;
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.listAssignedPatientIds.mockImplementation(async () => [PATIENT_RECORD_ID]);
  });

  it("returns the on-team row unchanged and every other row as a busy slot", async () => {
    const onTeam = fullRow({ id: "row-on-team", patient_id: PATIENT_RECORD_ID });
    const offTeam = fullRow();
    mocks.state.queue = [[onTeam, offTeam]];
    const rows = await callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider(range);
    expect(rows).toEqual([onTeam, expectedBusySlot(offTeam)]);
    expect(mocks.listAssignedPatientIds).toHaveBeenCalledWith(PROVIDER_ID);
  });

  it("shows a patient reachable only through an emergency grant as a busy slot, without an audit row", async () => {
    // The assignment lookup finds no active care-team row for this patient.
    mocks.listAssignedPatientIds.mockImplementation(async () => []);
    const row = fullRow({ patient_id: PATIENT_RECORD_ID });
    mocks.state.queue = [[row]];
    const rows = await callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider(range);
    expect(rows).toEqual([expectedBusySlot(row)]);
    expect(mocks.assertCareTeamAccess).not.toHaveBeenCalled();
    expect(mocks.insertFn).not.toHaveBeenCalled();
  });

  it("gives an admin the full rows without an assignment lookup", async () => {
    const row = fullRow();
    mocks.state.queue = [[row]];
    const rows = await callerFor(makeUser("admin", ADMIN_ID)).appointments.listByProvider(range);
    expect(rows).toEqual([row]);
    expect(mocks.listAssignedPatientIds).not.toHaveBeenCalled();
  });

  it.each(["patient", "family_caregiver"] as const)("returns an empty list for a %s", async (role) => {
    mocks.state.queue = [[fullRow()]];
    await expect(
      callerFor(makeUser(role, PATIENT_USER_ID)).appointments.listByProvider(range),
    ).resolves.toEqual([]);
  });

  it("expands date-only bounds to the whole day", async () => {
    await callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider({
      startDate: "2099-05-01",
      endDate: "2099-05-01",
    });
    const predicates = flatten(mocks.wheres[0]);
    expect(predicates).toContainEqual({
      op: "gte",
      col: "appointments.start_time",
      val: "2099-05-01T00:00:00.000Z",
    });
    expect(predicates).toContainEqual({
      op: "lte",
      col: "appointments.start_time",
      val: "2099-05-01T23:59:59.999Z",
    });
    expect(hasStoredTimeGuard(mocks.wheres[0])).toBe(true);
  });

  it.each([
    ["an offset outside the valid range", "2099-05-01T00:00:00+24:00"],
    ["a year before 2000", "1999-05-01"],
    ["a year after 2100", "2101-05-01T00:00:00.000Z"],
  ])("rejects %s as a bound", async (_name, startDate) => {
    await expect(
      callerFor(makeUser("physician", PROVIDER_ID)).appointments.listByProvider({
        startDate,
        endDate: "2099-05-01T23:59:59.999Z",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

// ---------------------------------------------------------------------------
// schedule.availability — agreement with create
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.schedule.availability — agreement with create", () => {
  const template = (start: string, end: string) => ({
    start_time: start,
    end_time: end,
    slot_duration_minutes: 30,
  });
  const ask = (date: string) =>
    callerFor(makeUser("physician", PROVIDER_ID)).schedule.availability({
      providerId: PROVIDER_ID,
      date,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wheres.length = 0;
    mocks.state.queue = [];
    mocks.state.default = [];
  });

  it("marks slots that start more than 5 minutes ago as unavailable", async () => {
    mocks.state.queue = [[template("10:00", "11:00")], [providerRow()]];
    const past = await ask("2020-01-01");
    expect(past.slots.map((slot) => slot.available)).toEqual([false, false]);

    mocks.state.queue = [[template("10:00", "11:00")], [providerRow()]];
    const future = await ask("2099-05-01");
    expect(future.slots.map((slot) => slot.available)).toEqual([true, true]);
  });

  it.each([
    ["no such user", []],
    ["a patient account", [providerRow({ role: "patient" })]],
    ["an inactive user", [providerRow({ is_active: false })]],
  ])("returns no slots for %s", async (_name, rows) => {
    mocks.state.queue = [[template("10:00", "11:00")], rows];
    await expect(ask("2099-05-01")).resolves.toEqual({ slots: [] });
  });

  it("hides the early slots covered by an appointment that began the evening before", async () => {
    mocks.state.queue = [
      [template("00:00", "02:00")],
      [providerRow()],
      [{ start_time: "2099-04-30T22:00:00.000Z", end_time: "2099-05-01T01:00:00.000Z" }],
      [],
    ];
    const result = await ask("2099-05-01");
    expect(result.slots.map((slot) => [slot.start.slice(11, 16), slot.available])).toEqual([
      ["00:00", false],
      ["00:30", false],
      ["01:00", true],
      ["01:30", true],
    ]);
    const predicates = flatten(overlapPredicate());
    expect(predicates).toContainEqual({
      op: "lt",
      col: "appointments.start_time",
      val: "2099-05-01T23:59:59.999Z",
    });
    expect(predicates).toContainEqual({
      op: "gt",
      col: "appointments.end_time",
      val: "2099-05-01T00:00:00.000Z",
    });
  });

  it("includes the stored-time guard in the appointment query", async () => {
    mocks.state.queue = [[template("10:00", "11:00")], [providerRow()]];
    await ask("2099-05-01");
    expect(hasStoredTimeGuard(overlapPredicate())).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// appointments.cancel
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.appointments.cancel — patient-ownership enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
  });

  it("rejects unauthenticated callers", async () => {
    await expect(
      callerFor(null).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "conflict",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("returns NOT_FOUND for a missing appointment id", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    mocks.state.queue = [[]];
    await expect(
      callerFor(patient).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "conflict",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.mockDb.update).not.toHaveBeenCalled();
  });

  // --- patient role ------------------------------------------------------

  it("allows a patient to cancel their own appointment", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    // Lookup returns the target appointment, patient_id matches
    mocks.state.queue = [[{ patient_id: PATIENT_RECORD_ID }]];
    const result = await callerFor(patient).appointments.cancel({
      appointmentId: APPOINTMENT_ID,
      reason: "changed plans",
    });
    expect(result).toEqual({ success: true });
    expect(mocks.mockDb.update).toHaveBeenCalled();
  });

  it("rejects a patient cancelling another patient's appointment (FORBIDDEN)", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    // Appointment belongs to OTHER_PATIENT_RECORD_ID
    mocks.state.queue = [[{ patient_id: OTHER_PATIENT_RECORD_ID }]];
    await expect(
      callerFor(patient).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "malicious",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.mockDb.update).not.toHaveBeenCalled();
  });

  // --- clinician roles ---------------------------------------------------

  it("allows a physician on the care team to cancel", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
    const physician = makeUser("physician", PROVIDER_ID);
    mocks.state.queue = [[{ patient_id: PATIENT_RECORD_ID }]];
    const result = await callerFor(physician).appointments.cancel({
      appointmentId: APPOINTMENT_ID,
      reason: "reschedule",
    });
    expect(result).toEqual({ success: true });
    expect(mocks.assertCareTeamAccess).toHaveBeenCalledWith(
      PROVIDER_ID,
      PATIENT_RECORD_ID,
      null,
    );
  });

  it("rejects a physician NOT on the care team from cancelling (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const physician = makeUser("physician", PROVIDER_ID);
    mocks.state.queue = [[{ patient_id: PATIENT_RECORD_ID }]];
    await expect(
      callerFor(physician).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "unauthorised",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects a nurse NOT on the care team from cancelling (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const nurse = makeUser("nurse", NURSE_ID);
    mocks.state.queue = [[{ patient_id: PATIENT_RECORD_ID }]];
    await expect(
      callerFor(nurse).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "unauthorised",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  // --- admin -------------------------------------------------------------

  it("allows an admin to cancel any appointment (unrestricted)", async () => {
    const admin = makeUser("admin", ADMIN_ID);
    mocks.state.queue = [[{ patient_id: OTHER_PATIENT_RECORD_ID }]];
    const result = await callerFor(admin).appointments.cancel({
      appointmentId: APPOINTMENT_ID,
      reason: "admin override",
    });
    expect(result).toEqual({ success: true });
    expect(mocks.assertCareTeamAccess).not.toHaveBeenCalled();
  });

  // --- family_caregiver --------------------------------------------------

  it("allows a family_caregiver whose relationship includes view_appointments to cancel", async () => {
    const caregiver = makeUser("family_caregiver", CAREGIVER_ID);
    // Queue: [appointment lookup, active relationship row]
    mocks.state.queue = [
      [{ patient_id: PATIENT_RECORD_ID }],
      [{ id: "rel-1", access_scopes: ["view_appointments"] }],
    ];
    const result = await callerFor(caregiver).appointments.cancel({
      appointmentId: APPOINTMENT_ID,
      reason: "conflict",
    });
    expect(result).toEqual({ success: true });
  });

  it("rejects a family_caregiver with no active relationship from cancelling (FORBIDDEN)", async () => {
    const caregiver = makeUser("family_caregiver", CAREGIVER_ID);
    // Queue: [appointment lookup, hasActiveFamilyLink empty]
    mocks.state.queue = [[{ patient_id: PATIENT_RECORD_ID }], []];
    await expect(
      callerFor(caregiver).appointments.cancel({
        appointmentId: APPOINTMENT_ID,
        reason: "attempted",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.mockDb.update).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// appointments.listByPatient — smoke coverage so the refactored access
// path stays consistent with create/cancel. Not exhaustive — the deeper
// role matrix is covered by create/cancel above.
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.appointments.listByPatient — access alignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
    mocks.assertCareTeamAccess.mockImplementation(async () => true);
  });

  it("allows a patient to list their own appointments (patient_id match)", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    mocks.state.default = [];
    await expect(
      callerFor(patient).appointments.listByPatient({
        patientId: PATIENT_RECORD_ID,
      }),
    ).resolves.toEqual([]);
  });

  it("rejects a patient listing another patient's appointments (FORBIDDEN)", async () => {
    const patient = makeUser("patient", PATIENT_USER_ID, {
      patient_id: PATIENT_RECORD_ID,
    });
    await expect(
      callerFor(patient).appointments.listByPatient({
        patientId: OTHER_PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects a clinician NOT on the care team (FORBIDDEN)", async () => {
    mocks.assertCareTeamAccess.mockImplementation(async () => false);
    const physician = makeUser("physician", PROVIDER_ID);
    await expect(
      callerFor(physician).appointments.listByPatient({
        patientId: PATIENT_RECORD_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

// ---------------------------------------------------------------------------
// schedule.availability — the weekday of the requested calendar date must not
// depend on the server's time zone. Slots are built on that UTC day, so the
// template lookup has to use the same UTC weekday.
// ---------------------------------------------------------------------------

describe("schedulingRbacRouter.schedule.availability — weekday lookup", () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.queue = [];
    mocks.state.default = [];
  });

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("uses the UTC weekday of the date on a server west of UTC", async () => {
    // 2026-12-23 is a Wednesday (day 3). Local getDay() in Los Angeles reads
    // it as Tuesday, the bug this guards.
    process.env.TZ = "America/Los_Angeles";
    mocks.state.queue = [
      [{ start_time: "10:00", end_time: "11:00", slot_duration_minutes: 30 }],
      [providerRow()],
    ];

    const physician = makeUser("physician", PROVIDER_ID);
    const result = await callerFor(physician).schedule.availability({
      providerId: PROVIDER_ID,
      date: "2026-12-23",
    });

    const templateChain = mocks.mockDb.select.mock.results[0]?.value as {
      where: { mock: { calls: unknown[][] } };
    };
    const condition = templateChain.where.mock.calls[0]?.[0] as {
      args: Array<{ col: unknown; val: unknown }>;
    };
    expect(condition.args).toContainEqual({
      op: "eq",
      col: "provider_schedules.day_of_week",
      val: 3,
    });
    expect(result.slots.map((slot) => slot.start)).toEqual([
      "2026-12-23T10:00:00.000Z",
      "2026-12-23T10:30:00.000Z",
    ]);
  });
});
