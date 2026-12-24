/**
 * Role-by-procedure matrix for the gateway's patient-access rule.
 *
 * Every procedure on a patient-scoped router is listed here with the rule
 * it is expected to apply, and is called once per actor. The expected
 * outcome for each (rule, actor) pair is written out below, independently
 * of ../middleware/patient-access.ts, so a change to the rule or to a
 * router's choice of rule shows up as a failing cell.
 *
 * A structural test at the bottom walks the routers' procedure lists and
 * fails when a procedure is neither in the matrix nor in the short list of
 * procedures that take no patient.
 *
 * "Admitted" means the call resolved — the access rule let it through and
 * the procedure ran against the stubbed services. Two booking procedures
 * instead end in the CONFLICT their own overlap check raises against the
 * stub rows; that is named per entry (`settlesWith`). Any other error fails
 * the cell. What a procedure does after access is granted is covered by the
 * per-router tests.
 *
 * Messaging procedures keyed by a conversation or message id are listed
 * here: they resolve the conversation's patient and apply the messaging
 * rule on top of the participant row. Routers keyed by something other than
 * a patient (notifications by recipient, family access by relationship,
 * auth) are not part of this matrix; their own tests cover them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { User, UserRole, ScopeToken } from "@carebridge/shared-types";

const PATIENT = "aaaa1111-1111-4111-8111-111111111111";
const OTHER_PATIENT = "bbbb2222-2222-4222-8222-222222222222";
const RESOURCE = "cccc3333-3333-4333-8333-333333333333";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const state = vi.hoisted(() => ({
  /** What the care-team / emergency-grant lookup answers for any user. */
  onCareTeam: false,
  /** Active family relationship row for the caller, or null. */
  relationship: null as { id: string; access_scopes: string[] | null } | null,
  /** Status of the resource row every lookup resolves to. */
  resourceStatus: "draft",
  /** Whether the caller holds a conversation participant row. */
  participant: true,
  /** Answer assignment and grant lookups from `onCareTeam` instead of a stock row. */
  strictAccess: false,
  /** Whether a lookup in the patients table finds a row. */
  patientExists: true,
  /** True while the schedule listing runs; it reads assignments through a stub. */
  listingSchedule: false,
  /** The last `where` argument seen per table, for predicate assertions. */
  whereByTable: {} as Record<string, unknown>,
}));

vi.mock("@carebridge/db-schema", () => {
  const table = (name: string) =>
    new Proxy(
      { __table: name },
      { get: (t, col) => (col === "__table" ? t.__table : `${name}.${String(col)}`) },
    );

  // Every lookup of a resource (a note, a medication, a flag, an
  // appointment, a care-team row) resolves to a row belonging to PATIENT.
  const resourceRow = {
    id: "cccc3333-3333-4333-8333-333333333333",
    patient_id: "aaaa1111-1111-4111-8111-111111111111",
    provider_id: "dddd4444-4444-4444-8444-444444444444",
    user_id: "dddd4444-4444-4444-8444-444444444444",
    status: "draft",
    version: 1,
    summary: "",
    start_time: "2030-01-01T10:00:00.000Z",
    end_time: "2030-01-01T10:30:00.000Z",
    appointment_type: "follow_up",
    reason: "annual review",
    location: "Room 1",
    // A lookup of the provider's account resolves to an active clinician.
    role: "physician",
    is_active: true,
  };

  function rowsFor(tableName: string | undefined): unknown[] {
    if (tableName === "familyRelationships") {
      return state.relationship ? [state.relationship] : [];
    }
    if (tableName === "conversationParticipants" && !state.participant) return [];
    if (tableName === "patients" && !state.patientExists) return [];
    if (state.strictAccess && tableName === "careTeamAssignments") {
      return state.onCareTeam
        ? [{ ...resourceRow, patient_id: "aaaa1111-1111-4111-8111-111111111111" }]
        : [];
    }
    if (state.strictAccess && tableName === "emergencyAccess") return [];
    return [{ ...resourceRow, status: state.resourceStatus }];
  }

  function chain(tableName?: string): Record<string, unknown> {
    let name = tableName;
    const c: Record<string, unknown> = {};
    const self = () => c;
    c.where = (predicate: unknown) => {
      if (name) state.whereByTable[name] = predicate;
      return c;
    };
    for (const m of [
      "innerJoin",
      "leftJoin",
      "orderBy",
      "limit",
      "offset",
      "for",
      "set",
      "values",
      "returning",
      "onConflictDoNothing",
    ]) {
      c[m] = self;
    }
    c.from = (t: { __table?: string }) => {
      name = t?.__table;
      return c;
    };
    c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(rowsFor(name)).then(resolve, reject);
    return c;
  }

  const db: Record<string, unknown> = {
    select: () => chain(),
    insert: (t: { __table?: string }) => chain(t?.__table),
    update: (t: { __table?: string }) => chain(t?.__table),
    delete: (t: { __table?: string }) => chain(t?.__table),
    execute: async () => [],
  };
  db.transaction = async (cb: (tx: unknown) => Promise<unknown>) => cb(db);

  return {
    getDb: () => db,
    hmacForIndex: (v: string) => `hmac:${v}`,
    patients: table("patients"),
    diagnoses: table("diagnoses"),
    allergies: table("allergies"),
    allergyOverrides: table("allergyOverrides"),
    auditLog: table("auditLog"),
    careTeamMembers: table("careTeamMembers"),
    careTeamAssignments: table("careTeamAssignments"),
    clinicalFlags: table("clinicalFlags"),
    clinicalNotes: table("clinicalNotes"),
    familyRelationships: table("familyRelationships"),
    users: table("users"),
    medications: table("medications"),
    appointments: table("appointments"),
    providerSchedules: table("providerSchedules"),
    scheduleBlocks: table("scheduleBlocks"),
    emergencyAccess: table("emergencyAccess"),
    conversations: table("conversations"),
    conversationParticipants: table("conversationParticipants"),
    messages: table("messages"),
  };
});

vi.mock("@carebridge/redis-config", () => ({
  getRedisConnection: () => ({}),
  CLINICAL_EVENTS_JOB_OPTIONS: {},
}));

vi.mock("bullmq", () => ({
  Queue: class {
    add = vi.fn(async () => undefined);
  },
}));

vi.mock("drizzle-orm", () => {
  const op =
    (name: string) =>
    (...args: unknown[]) => ({ op: name, args });
  return {
    eq: op("eq"),
    ne: op("ne"),
    and: op("and"),
    or: op("or"),
    gt: op("gt"),
    gte: op("gte"),
    lt: op("lt"),
    lte: op("lte"),
    isNull: op("isNull"),
    isNotNull: op("isNotNull"),
    inArray: op("inArray"),
    desc: op("desc"),
    asc: op("asc"),
    getTableColumns: () => ({
      id: 1, patient_id: 1, provider_id: 1, appointment_type: 1, start_time: 1,
      end_time: 1, status: 1, location: 1, reason: 1, notes: 1, encounter_id: 1,
      cancelled_at: 1, cancelled_by: 1, cancel_reason: 1, reminder_24h_job_id: 1,
      reminder_2h_job_id: 1, created_at: 1, updated_at: 1,
    }),
    sql: Object.assign(op("sql"), { raw: op("sql.raw") }),
  };
});

vi.mock("../middleware/patient-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middleware/patient-access.js")>()),
  // The schedule listing reads the active care-team assignments through
  // this stub; every other caller keeps the real lookup.
  listAssignedPatientIds: vi.fn(async (userId: string) =>
    state.listingSchedule
      ? state.onCareTeam
        ? ["aaaa1111-1111-4111-8111-111111111111"]
        : []
      : (
          await vi.importActual<typeof import("../middleware/patient-access.js")>(
            "../middleware/patient-access.js",
          )
        ).listAssignedPatientIds(userId),
  ),
}));

vi.mock("../middleware/rbac.js", () => ({
  // The lookup answers yes only for PATIENT, so a procedure that passed
  // any other id to the rule would be refused.
  assertCareTeamAccess: vi.fn(
    async (_userId: string, patientId: string) =>
      state.onCareTeam && patientId === "aaaa1111-1111-4111-8111-111111111111",
  ),
  assertPermission: vi.fn(),
  invalidateCareTeamCacheEntry: vi.fn(),
  invalidateCareTeamCache: vi.fn(async () => undefined),
}));

vi.mock("@carebridge/patient-records", () => ({
  listObservationsByPatient: vi.fn(async () => []),
  createObservation: vi.fn(async () => ({})),
  createDiagnosis: vi.fn(async () => ({})),
  updateDiagnosis: vi.fn(async () => ({})),
  createAllergy: vi.fn(async () => ({})),
  updateAllergy: vi.fn(async () => ({})),
}));

vi.mock("@carebridge/clinical-data", () => ({
  vitalRepo: {
    createVital: vi.fn(async () => ({})),
    getVitalsByPatient: vi.fn(async () => []),
    getLatestVitals: vi.fn(async () => []),
  },
  labRepo: {
    createLabPanel: vi.fn(async () => ({})),
    getLabPanelsByPatient: vi.fn(async () => []),
    getLabResultHistory: vi.fn(async () => []),
  },
  medicationRepo: {
    createMedication: vi.fn(async () => ({})),
    updateMedication: vi.fn(async () => ({})),
    getMedicationsByPatient: vi.fn(async () => []),
    logAdministration: vi.fn(async () => ({})),
  },
  procedureRepo: {
    createProcedure: vi.fn(async () => ({})),
    getProceduresByPatient: vi.fn(async () => []),
  },
  ConflictError: class ConflictError extends Error {},
}));

vi.mock("@carebridge/clinical-notes", () => ({
  noteService: {
    createNote: vi.fn(async () => ({})),
    updateNote: vi.fn(async () => ({})),
    signNote: vi.fn(async () => ({})),
    cosignNote: vi.fn(async () => ({})),
    amendNote: vi.fn(async () => ({ status: "amended", version: 2 })),
    getVersionHistory: vi.fn(async () => []),
    getNotesByPatient: vi.fn(async () => []),
    getNoteById: vi.fn(async () => ({
      note: {
        id: "cccc3333-3333-4333-8333-333333333333",
        patient_id: "aaaa1111-1111-4111-8111-111111111111",
      },
    })),
  },
  createSOAPTemplate: () => ({}),
  createProgressTemplate: () => ({}),
}));

vi.mock("@carebridge/ai-oversight", () => ({
  flagService: {
    getFlagsByPatient: vi.fn(async () => []),
    getOpenFlagCount: vi.fn(async () => 0),
    getAllOpenFlags: vi.fn(async () => []),
    getOpenFlagsForPatients: vi.fn(async () => []),
    getFlagById: vi.fn(async () => ({
      id: "cccc3333-3333-4333-8333-333333333333",
      patient_id: "aaaa1111-1111-4111-8111-111111111111",
    })),
    acknowledgeFlag: vi.fn(async () => undefined),
    resolveFlag: vi.fn(async () => undefined),
    dismissFlag: vi.fn(async () => undefined),
  },
  getReviewJobsByPatient: vi.fn(async () => []),
}));

vi.mock("@carebridge/epic-connector", () => ({
  enqueueFullSync: vi.fn(async () => undefined),
  enqueueIncrementalSync: vi.fn(async () => undefined),
  enqueueSingleResourceSync: vi.fn(async () => undefined),
  getAllSyncStatesForPatient: vi.fn(async () => []),
  listRecentFailures: vi.fn(async () => []),
  SUPPORTED_RESOURCE_TYPES: ["Observation"],
}));

vi.mock("@carebridge/fhir-gateway", async () => {
  const { z } = await import("zod");
  return {
    fhirGatewayRouter: {
      createCaller: () => ({
        exportPatient: async () => ({}),
        getByPatient: async () => [],
        importBundle: async () => ({}),
      }),
    },
    fhirBundleSchema: z.any(),
  };
});

vi.mock("@carebridge/scheduling", () => ({
  scheduleReminders: vi.fn(async () => ({})),
  cancelReminders: vi.fn(async () => undefined),
}));

vi.mock("@carebridge/logger", () => ({
  createLogger: () => ({
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  }),
}));

// Input schemas are replaced with permissive ones: this file is about who
// is admitted, not about input validation.
vi.mock("@carebridge/shared-types", async () => {
  const actual = await vi.importActual<typeof import("@carebridge/shared-types")>(
    "@carebridge/shared-types",
  );
  const { z } = await import("zod");
  const open = () => z.object({}).passthrough();
  return {
    ...actual,
    createPatientSchema: open(),
    updatePatientSchema: open(),
    createDiagnosisSchema: open(),
    updateDiagnosisSchema: open(),
    createAllergySchema: open(),
    updateAllergySchema: open(),
    overrideAllergyFlagSchema: open(),
    createVitalSchema: open(),
    vitalTypeSchema: z.string(),
    createLabPanelSchema: open(),
    createMedicationSchema: open(),
    updateMedicationSchema: open(),
    medStatusSchema: z.string(),
    createProcedureSchema: open(),
    createNoteSchema: open(),
    updateNoteSchema: open(),
    cosignNoteSchema: open(),
    amendNoteSchema: open(),
    noteTemplateTypeSchema: z.enum(["soap", "progress", "h_and_p", "discharge", "consult"]),
    flagStatusSchema: z.string(),
    appointmentTypeSchema: z.string(),
    cancelReasonSchema: z.string(),
    addCareTeamMemberSchema: open(),
    removeCareTeamMemberSchema: open(),
    updateCareTeamRoleSchema: open(),
    grantCareTeamAssignmentSchema: open(),
    revokeCareTeamAssignmentSchema: open(),
  };
});

import { patientRecordsRbacRouter } from "../routers/patient-records.js";
import { clinicalDataRbacRouter } from "../routers/clinical-data.js";
import { clinicalNotesRbacRouter } from "../routers/clinical-notes.js";
import { aiOversightRbacRouter } from "../routers/ai-oversight.js";
import { schedulingRbacRouter } from "../routers/scheduling.js";
import { fhirRbacRouter } from "../routers/fhir.js";
import { careTeamRbacRouter } from "../routers/care-team.js";
import { epicSyncRbacRouter } from "../routers/epic-sync.js";
import { emergencyAccessRbacRouter } from "../routers/emergency-access.js";
import { messagingRbacRouter } from "../routers/messaging.js";
import type { Context } from "../context.js";
import {
  vitalRepo,
  labRepo,
  medicationRepo,
  procedureRepo,
} from "@carebridge/clinical-data";
import { noteService } from "@carebridge/clinical-notes";
import { flagService } from "@carebridge/ai-oversight";

const ROUTERS = {
  patients: patientRecordsRbacRouter,
  clinicalData: clinicalDataRbacRouter,
  notes: clinicalNotesRbacRouter,
  aiOversight: aiOversightRbacRouter,
  scheduling: schedulingRbacRouter,
  fhir: fhirRbacRouter,
  careTeam: careTeamRbacRouter,
  epicSync: epicSyncRbacRouter,
  emergencyAccess: emergencyAccessRbacRouter,
  messaging: messagingRbacRouter,
} as const;

// ---------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------

interface Actor {
  role: UserRole;
  /** patients.id the account stands for (patient role only). */
  patientId?: string;
  onCareTeam: boolean;
  scopes?: ScopeToken[] | null; // caregiver: undefined = no relationship
  /** Holds a conversation participant row (default true). */
  participant?: boolean;
}

const ACTORS = {
  admin: { role: "admin", onCareTeam: false },
  physicianOnTeam: { role: "physician", onCareTeam: true },
  physicianOffTeam: { role: "physician", onCareTeam: false },
  specialistOnTeam: { role: "specialist", onCareTeam: true },
  nurseOnTeam: { role: "nurse", onCareTeam: true },
  // Reaches the patient but holds no participant row in the conversation.
  physicianNoThread: { role: "physician", onCareTeam: true, participant: false },
  nurseOffTeam: { role: "nurse", onCareTeam: false },
  patientSelf: { role: "patient", patientId: PATIENT, onCareTeam: false },
  patientOther: {
    role: "patient",
    patientId: OTHER_PATIENT,
    onCareTeam: false,
    participant: false,
  },
  // A patient / caregiver account for which the care-team lookup would
  // answer yes (for example a stray grant row). The answer is not theirs
  // to use.
  patientOtherWithGrant: {
    role: "patient",
    patientId: OTHER_PATIENT,
    onCareTeam: true,
    participant: false,
  },
  caregiverAllScopes: { role: "family_caregiver", onCareTeam: false, scopes: ["view_and_message"] },
  caregiverDefaultScopes: { role: "family_caregiver", onCareTeam: false, scopes: null },
  caregiverLabsOnly: { role: "family_caregiver", onCareTeam: false, scopes: ["view_labs"] },
  caregiverUnlinked: { role: "family_caregiver", onCareTeam: false },
  caregiverUnlinkedWithGrant: { role: "family_caregiver", onCareTeam: true },
  // A role the rule does not know, for which every lookup would answer yes.
  unknownRole: {
    role: "auditor" as UserRole,
    patientId: PATIENT,
    onCareTeam: true,
    scopes: ["view_and_message"],
    participant: false,
  },
} satisfies Record<string, Actor>;

type ActorName = keyof typeof ACTORS;
const ACTOR_NAMES = Object.keys(ACTORS) as ActorName[];

function userFor(name: ActorName): User {
  const actor: Actor = ACTORS[name];
  return {
    id: `user-${name}`,
    email: `${name}@carebridge.dev`,
    name,
    role: actor.role,
    patient_id: actor.patientId,
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  } as User;
}

function ctxFor(name: ActorName): Context {
  return {
    db: {} as Context["db"],
    user: userFor(name),
    sessionId: null,
    requestId: "matrix",
    clientIp: null,
  };
}

// ---------------------------------------------------------------------------
// Expected outcomes, per rule
// ---------------------------------------------------------------------------

const TEAM: ActorName[] = ["physicianOnTeam", "specialistOnTeam", "nurseOnTeam"];
const PRESCRIBERS_ON_TEAM: ActorName[] = ["physicianOnTeam", "specialistOnTeam"];
const NO_THREAD: ActorName[] = ["physicianNoThread"];
const ALL_CLINICIANS: ActorName[] = [
  "physicianNoThread",
  "physicianOnTeam",
  "physicianOffTeam",
  "specialistOnTeam",
  "nurseOnTeam",
  "nurseOffTeam",
];

const ADMITTED = {
  // Reads of one part of the chart, by the caregiver scope that covers it.
  "read:view_summary": ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes", "caregiverDefaultScopes"],
  "read:view_labs": ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes", "caregiverLabsOnly"],
  "read:view_medications": ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes"],
  "read:view_notes": ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes"],
  "read:view_appointments": ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes"],
  // The whole record in one response.
  fullRecord: ["admin", ...TEAM, ...NO_THREAD, "patientSelf"],
  // Material kept for the treating team.
  careTeamRead: ["admin", ...TEAM, ...NO_THREAD],
  // Clinical writes any clinical role on the team may make.
  clinicalWrite: ["admin", ...TEAM, ...NO_THREAD],
  // Clinical writes reserved for physicians and specialists.
  prescriberWrite: ["admin", ...PRESCRIBERS_ON_TEAM, ...NO_THREAD],
  // Managing the patient's appointments.
  appointments: ["admin", ...TEAM, ...NO_THREAD, "patientSelf", "caregiverAllScopes"],
  // Messages in a conversation: participants who still reach the patient;
  // caregivers read with view_and_message.
  messagingRead: ["admin", ...TEAM, "patientSelf", "caregiverAllScopes"],
  // Posting in a conversation: caregivers never post.
  messagingWrite: ["admin", ...TEAM, "patientSelf"],
  // First-person symptom journal.
  selfReport: ["admin", ...TEAM, ...NO_THREAD, "patientSelf"],
  // No patient yet / grant request: role alone decides.
  clinicalRole: ["admin", ...ALL_CLINICIANS],
  adminOnly: ["admin"],
  // Reports only on the caller's own grant.
  anyone: ACTOR_NAMES,
} satisfies Record<string, ActorName[]>;

type Rule = keyof typeof ADMITTED;

// ---------------------------------------------------------------------------
// The matrix: every patient-scoped procedure, its rule and an input
// ---------------------------------------------------------------------------

const byPatientId = { patientId: PATIENT };
const byPatient_id = { patient_id: PATIENT };
const byId = { id: RESOURCE };

const MATRIX: Record<string, { rule: Rule; input: unknown; settlesWith?: string }> = {
  // patients
  "patients.create": { rule: "clinicalRole", input: { name: "New Patient" } },
  "patients.update": { rule: "clinicalWrite", input: { id: PATIENT, name: "Renamed" } },
  "patients.listRecent": { rule: "adminOnly", input: {} },
  "patients.getById": { rule: "read:view_summary", input: { id: PATIENT } },
  "patients.getSummary": { rule: "read:view_summary", input: { id: PATIENT } },
  "patients.diagnoses.getByPatient": { rule: "read:view_summary", input: byPatientId },
  "patients.diagnoses.create": { rule: "clinicalWrite", input: byPatient_id },
  "patients.diagnoses.update": { rule: "clinicalWrite", input: byId },
  "patients.allergies.getByPatient": { rule: "read:view_summary", input: byPatientId },
  "patients.allergies.create": { rule: "clinicalWrite", input: byPatient_id },
  "patients.allergies.update": { rule: "clinicalWrite", input: byId },
  "patients.allergies.override": {
    rule: "prescriberWrite",
    input: { flag_id: RESOURCE, override_reason: "x", clinical_justification: "y" },
  },
  "patients.careTeam.getByPatient": { rule: "read:view_summary", input: byPatientId },
  "patients.observations.getByPatient": { rule: "read:view_summary", input: byPatientId },
  "patients.observations.create": {
    rule: "selfReport",
    input: { patientId: PATIENT, observationType: "general", description: "x" },
  },

  // clinicalData
  "clinicalData.vitals.create": { rule: "clinicalWrite", input: byPatient_id },
  "clinicalData.vitals.getByPatient": { rule: "read:view_summary", input: byPatientId },
  "clinicalData.vitals.getLatest": { rule: "read:view_summary", input: byPatientId },
  "clinicalData.labs.createPanel": { rule: "prescriberWrite", input: byPatient_id },
  "clinicalData.labs.getByPatient": { rule: "read:view_labs", input: byPatientId },
  "clinicalData.labs.getHistory": {
    rule: "read:view_labs",
    input: { patientId: PATIENT, testName: "Hemoglobin" },
  },
  "clinicalData.medications.create": { rule: "clinicalWrite", input: byPatient_id },
  "clinicalData.medications.update": { rule: "clinicalWrite", input: byId },
  "clinicalData.medications.getByPatient": { rule: "read:view_medications", input: byPatientId },
  "clinicalData.medications.logAdmin": {
    rule: "clinicalWrite",
    input: { medicationId: RESOURCE, administeredAt: "2030-01-01T10:00:00.000Z" },
  },
  "clinicalData.procedures.create": { rule: "clinicalWrite", input: byPatient_id },
  "clinicalData.procedures.getByPatient": { rule: "read:view_summary", input: byPatientId },

  // notes
  "notes.create": { rule: "clinicalWrite", input: byPatient_id },
  "notes.update": { rule: "clinicalWrite", input: byId },
  "notes.sign": { rule: "prescriberWrite", input: { noteId: RESOURCE } },
  "notes.cosign": { rule: "prescriberWrite", input: { noteId: RESOURCE } },
  "notes.amend": {
    rule: "prescriberWrite",
    input: { noteId: RESOURCE, sections: [], reason: "correction" },
  },
  "notes.getVersionHistory": { rule: "read:view_notes", input: { noteId: RESOURCE } },
  "notes.getByPatient": { rule: "read:view_notes", input: byPatientId },
  "notes.getById": { rule: "read:view_notes", input: byId },

  // aiOversight
  "aiOversight.flags.getByPatient": { rule: "careTeamRead", input: byPatientId },
  "aiOversight.flags.getOpenCount": { rule: "careTeamRead", input: byPatientId },
  "aiOversight.flags.acknowledge": { rule: "clinicalWrite", input: { flagId: RESOURCE } },
  "aiOversight.flags.resolve": {
    rule: "clinicalWrite",
    input: { flagId: RESOURCE, resolution_note: "done" },
  },
  "aiOversight.flags.dismiss": {
    rule: "clinicalWrite",
    input: { flagId: RESOURCE, dismiss_reason: "not applicable" },
  },
  "aiOversight.reviews.getByPatient": { rule: "careTeamRead", input: byPatientId },

  // scheduling
  "scheduling.appointments.listByPatient": { rule: "read:view_appointments", input: byPatientId },
  "scheduling.appointments.create": {
    rule: "appointments",
    settlesWith: "CONFLICT",
    input: {
      patientId: PATIENT,
      providerId: RESOURCE,
      appointmentType: "follow_up",
      startTime: "2030-01-02T10:00:00.000Z",
      endTime: "2030-01-02T10:30:00.000Z",
    },
  },
  "scheduling.appointments.cancel": {
    rule: "appointments",
    input: { appointmentId: RESOURCE, reason: "conflict" },
  },
  "scheduling.appointments.reschedule": {
    rule: "appointments",
    settlesWith: "CONFLICT",
    input: {
      appointmentId: RESOURCE,
      reason: "conflict",
      newStartTime: "2030-01-03T10:00:00.000Z",
      newEndTime: "2030-01-03T10:30:00.000Z",
    },
  },

  // fhir
  "fhir.exportPatient": { rule: "fullRecord", input: byPatientId },
  "fhir.getByPatient": { rule: "fullRecord", input: byPatientId },
  "fhir.importBundle": {
    rule: "adminOnly",
    input: { bundle: {}, source_system: "test", patient_id: PATIENT },
  },

  // careTeam
  "careTeam.addMember": {
    rule: "prescriberWrite",
    input: { patient_id: PATIENT, provider_id: RESOURCE, role: "primary" },
  },
  "careTeam.removeMember": { rule: "prescriberWrite", input: { member_id: RESOURCE } },
  "careTeam.updateRole": {
    rule: "prescriberWrite",
    input: { member_id: RESOURCE, role: "primary" },
  },
  "careTeam.assignments.grant": {
    rule: "prescriberWrite",
    input: { user_id: RESOURCE, patient_id: PATIENT, role: "covering" },
  },
  "careTeam.assignments.revoke": { rule: "prescriberWrite", input: { assignment_id: RESOURCE } },

  // epicSync
  "epicSync.triggerSync": { rule: "adminOnly", input: { mode: "full", patient_id: PATIENT } },
  "epicSync.getSyncStatus": { rule: "careTeamRead", input: byPatient_id },
  "epicSync.listSyncErrors": { rule: "adminOnly", input: {} },

  // emergencyAccess
  "emergencyAccess.request": {
    rule: "clinicalRole",
    input: { patientId: PATIENT, justification: "unresponsive patient in the ED" },
  },
  "emergencyAccess.check": { rule: "anyone", input: byPatientId },
  "emergencyAccess.listAll": { rule: "adminOnly", input: {} },

  // messaging
  "messaging.getConversation": { rule: "messagingRead", input: { conversationId: RESOURCE } },
  "messaging.listMessages": { rule: "messagingRead", input: { conversationId: RESOURCE } },
  "messaging.markRead": { rule: "messagingRead", input: { messageId: RESOURCE } },
  "messaging.sendMessage": {
    rule: "messagingWrite",
    input: { conversationId: RESOURCE, body: "hello" },
  },

  // scheduling: a provider's own weekly schedule
  "scheduling.schedule.setProviderSchedule": {
    rule: "clinicalRole",
    input: { dayOfWeek: 1, startTime: "09:00", endTime: "17:00" },
  },
};

/** Procedures on these routers that take no patient as input. */
const NOT_PATIENT_SCOPED = new Set([
  "patients.getMyPatients", // the caller's own patients
  "patients.list", // the caller's own patients; covered below
  "notes.templates.list",
  "notes.templates.get",
  "aiOversight.flags.getAllOpen", // the caller's own patients; covered below
  "scheduling.appointments.listByProvider", // the caller's own schedule; covered below
  "scheduling.schedule.availability",
  "emergencyAccess.revoke", // admin permission; covered by the rbac tests
  "messaging.listRecipients", // the patient's own roster; covered by the messaging tests
  "messaging.createConversation", // checks its participants; covered by the messaging tests
  "messaging.listConversations", // the caller's own threads; covered below
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function call(path: string, actor: ActorName, input: unknown): Promise<unknown> {
  const [routerName, ...rest] = path.split(".");
  const router = ROUTERS[routerName as keyof typeof ROUTERS];
  let target: unknown = router.createCaller(ctxFor(actor));
  for (const segment of rest) {
    target = (target as Record<string, unknown>)[segment];
  }
  return (target as (i: unknown) => Promise<unknown>)(input);
}

async function outcome(
  path: string,
  actor: ActorName,
  input: unknown,
  settlesWith?: string,
): Promise<string> {
  const a: Actor = ACTORS[actor];
  state.onCareTeam = a.onCareTeam;
  state.relationship =
    a.scopes !== undefined ? { id: "rel-1", access_scopes: a.scopes } : null;
  state.participant = a.participant ?? true;
  try {
    await call(path, actor, input);
    return "admitted";
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "FORBIDDEN") return "refused";
    if (settlesWith !== undefined && code === settlesWith) return "admitted";
    return `error: ${code ?? ""} ${(err as Error).message}`;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("patient access: role by procedure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resourceStatus = "draft";
    state.patientExists = true;
  });

  for (const [path, { rule, input, settlesWith }] of Object.entries(MATRIX)) {
    describe(`${path} (${rule})`, () => {
      const admitted = new Set<ActorName>(ADMITTED[rule] as ActorName[]);
      for (const actor of ACTOR_NAMES) {
        const expected = admitted.has(actor) ? "admitted" : "refused";
        it(`${actor} is ${expected}`, async () => {
          expect(await outcome(path, actor, input, settlesWith)).toBe(expected);
        });
      }
    });
  }

  it("refuses a caller with no session on every procedure", async () => {
    for (const [path, { input }] of Object.entries(MATRIX)) {
      const [routerName, ...rest] = path.split(".");
      let target: unknown = ROUTERS[routerName as keyof typeof ROUTERS].createCaller({
        db: {} as Context["db"],
        user: null,
        sessionId: null,
        requestId: "matrix",
        clientIp: null,
      });
      for (const segment of rest) target = (target as Record<string, unknown>)[segment];
      await expect(
        (target as (i: unknown) => Promise<unknown>)(input),
        path,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  });
});

describe("patient access: matrix covers every procedure", () => {
  it("lists every procedure of the patient-scoped routers", () => {
    const all: string[] = [];
    for (const [name, router] of Object.entries(ROUTERS)) {
      const procedures = (router as unknown as { _def: { procedures: Record<string, unknown> } })
        ._def.procedures;
      for (const key of Object.keys(procedures)) all.push(`${name}.${key}`);
    }
    expect(all.length).toBeGreaterThan(0);

    const unlisted = all.filter((p) => !(p in MATRIX) && !NOT_PATIENT_SCOPED.has(p));
    expect(unlisted, "add these procedures to MATRIX or NOT_PATIENT_SCOPED").toEqual([]);

    const stale = [...Object.keys(MATRIX), ...NOT_PATIENT_SCOPED].filter((p) => !all.includes(p));
    expect(stale, "these entries name procedures that no longer exist").toEqual([]);
  });
});

describe("clinical writes record the signed-in user", () => {
  const SOMEONE_ELSE = "eeee5555-5555-4555-8555-555555555555";
  const actor: ActorName = "physicianOnTeam";
  const me = `user-${actor}`;

  beforeEach(() => {
    vi.clearAllMocks();
    state.onCareTeam = true;
    state.relationship = null;
    state.resourceStatus = "draft";
  });

  it("notes.create sets provider_id from the session", async () => {
    await call("notes.create", actor, { patient_id: PATIENT, provider_id: SOMEONE_ELSE });
    expect(vi.mocked(noteService.createNote)).toHaveBeenCalledWith(
      expect.objectContaining({ patient_id: PATIENT, provider_id: me }),
    );
  });

  it("vitals.create sets provider_id from the session", async () => {
    await call("clinicalData.vitals.create", actor, { patient_id: PATIENT, provider_id: SOMEONE_ELSE });
    expect(vi.mocked(vitalRepo.createVital)).toHaveBeenCalledWith(
      expect.objectContaining({ provider_id: me }),
    );
  });

  it("labs.createPanel sets ordering_provider_id from the session", async () => {
    await call("clinicalData.labs.createPanel", actor, {
      patient_id: PATIENT,
      ordering_provider_id: SOMEONE_ELSE,
    });
    expect(vi.mocked(labRepo.createLabPanel)).toHaveBeenCalledWith(
      expect.objectContaining({ ordering_provider_id: me }),
    );
  });

  it("medications.create sets ordering_provider_id from the session", async () => {
    await call("clinicalData.medications.create", actor, {
      patient_id: PATIENT,
      ordering_provider_id: SOMEONE_ELSE,
    });
    expect(vi.mocked(medicationRepo.createMedication)).toHaveBeenCalledWith(
      expect.objectContaining({ ordering_provider_id: me }),
    );
  });

  it("medications.update leaves ordering_provider_id as it was", async () => {
    await call("clinicalData.medications.update", actor, {
      id: RESOURCE,
      ordering_provider_id: SOMEONE_ELSE,
      notes: "changed",
    });
    const [, fields] = vi.mocked(medicationRepo.updateMedication).mock.calls[0]!;
    expect(fields).toEqual({ notes: "changed" });
  });

  it("medications.logAdmin records the session user as administering", async () => {
    await call("clinicalData.medications.logAdmin", actor, {
      medicationId: RESOURCE,
      administeredAt: "2030-01-01T10:00:00.000Z",
      administeredBy: SOMEONE_ELSE,
    });
    expect(vi.mocked(medicationRepo.logAdministration)).toHaveBeenCalledWith(
      RESOURCE,
      "2030-01-01T10:00:00.000Z",
      undefined,
      undefined,
      me,
    );
  });

  it("procedures.create sets provider_id from the session", async () => {
    await call("clinicalData.procedures.create", actor, {
      patient_id: PATIENT,
      provider_id: SOMEONE_ELSE,
    });
    expect(vi.mocked(procedureRepo.createProcedure)).toHaveBeenCalledWith(
      expect.objectContaining({ provider_id: me }),
    );
  });
});

describe("notes.update edits drafts only", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.onCareTeam = true;
    state.relationship = null;
  });

  it("edits a draft", async () => {
    state.resourceStatus = "draft";
    await call("notes.update", "nurseOnTeam", { id: RESOURCE, sections: [] });
    expect(vi.mocked(noteService.updateNote)).toHaveBeenCalledTimes(1);
  });

  for (const status of ["signed", "cosigned", "amended"]) {
    it(`answers CONFLICT for a ${status} note and does not call the note service`, async () => {
      state.resourceStatus = status;
      await expect(
        call("notes.update", "physicianOnTeam", { id: RESOURCE, sections: [] }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(vi.mocked(noteService.updateNote)).not.toHaveBeenCalled();
    });
  }
});

describe("aiOversight.flags.getAllOpen returns the caller's inbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.onCareTeam = false;
    state.relationship = null;
    state.resourceStatus = "draft";
  });

  it("gives an admin every open flag", async () => {
    await call("aiOversight.flags.getAllOpen", "admin", undefined);
    expect(vi.mocked(flagService.getAllOpenFlags)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(flagService.getOpenFlagsForPatients)).not.toHaveBeenCalled();
  });

  for (const actor of ["physicianOffTeam", "nurseOnTeam", "specialistOnTeam"] as ActorName[]) {
    it(`asks for ${actor}'s active assignments and returns flags for those patients`, async () => {
      // The assignment lookup resolves to one row, for PATIENT.
      state.whereByTable = {};
      await call("aiOversight.flags.getAllOpen", actor, undefined);
      expect(state.whereByTable.careTeamAssignments).toEqual({
        op: "and",
        args: [
          { op: "eq", args: ["careTeamAssignments.user_id", `user-${actor}`] },
          { op: "isNull", args: ["careTeamAssignments.removed_at"] },
        ],
      });
      expect(vi.mocked(flagService.getOpenFlagsForPatients)).toHaveBeenCalledWith([PATIENT]);
      expect(vi.mocked(flagService.getAllOpenFlags)).not.toHaveBeenCalled();
    });
  }

  for (const actor of [
    "patientSelf",
    "caregiverAllScopes",
    "caregiverUnlinkedWithGrant",
    "unknownRole",
  ] as ActorName[]) {
    it(`refuses ${actor}`, async () => {
      await expect(
        call("aiOversight.flags.getAllOpen", actor, undefined),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(vi.mocked(flagService.getAllOpenFlags)).not.toHaveBeenCalled();
      expect(vi.mocked(flagService.getOpenFlagsForPatients)).not.toHaveBeenCalled();
    });
  }
});

describe("scheduling.appointments.listByProvider follows care-team scope", () => {
  const range = { startDate: "2030-01-01", endDate: "2030-01-31" };

  beforeEach(() => {
    vi.clearAllMocks();
    state.resourceStatus = "scheduled";
    state.patientExists = true;
  });

  async function listAs(actor: ActorName): Promise<Array<Record<string, unknown>>> {
    const a: Actor = ACTORS[actor];
    state.onCareTeam = a.onCareTeam;
    state.relationship =
      a.scopes !== undefined ? { id: "rel-1", access_scopes: a.scopes } : null;
    state.listingSchedule = true;
    try {
      return (await call("scheduling.appointments.listByProvider", actor, range)) as Array<
        Record<string, unknown>
      >;
    } finally {
      state.listingSchedule = false;
    }
  }

  for (const actor of ["physicianOnTeam", "specialistOnTeam", "nurseOnTeam", "admin"] as ActorName[]) {
    it(`gives ${actor} the full row`, async () => {
      const rows = await listAs(actor);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        patient_id: PATIENT,
        reason: "annual review",
        location: "Room 1",
      });
    });
  }

  for (const actor of ["physicianOffTeam", "nurseOffTeam"] as ActorName[]) {
    it(`gives ${actor} a busy slot for a patient outside their care team`, async () => {
      const rows = await listAs(actor);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: RESOURCE,
        start_time: "2030-01-01T10:00:00.000Z",
        end_time: "2030-01-01T10:30:00.000Z",
        status: "scheduled",
        appointment_type: "follow_up",
        patient_id: null,
        reason: null,
        location: null,
      });
    });
  }

  for (const actor of [
    "patientSelf",
    "patientOther",
    "caregiverAllScopes",
    "caregiverUnlinked",
    "unknownRole",
  ] as ActorName[]) {
    it(`gives ${actor} an empty list`, async () => {
      expect(await listAs(actor)).toEqual([]);
    });
  }

  it("keeps every column of the table in a busy slot, with only the schedule fields set", async () => {
    const busy = (await listAs("physicianOffTeam"))[0]!;
    expect(Object.keys(busy).sort()).toEqual(
      [
        "id", "patient_id", "provider_id", "appointment_type", "start_time", "end_time",
        "status", "location", "reason", "notes", "encounter_id", "cancelled_at",
        "cancelled_by", "cancel_reason", "reminder_24h_job_id", "reminder_2h_job_id",
        "created_at", "updated_at",
      ].sort(),
    );
    const visible = ["id", "provider_id", "start_time", "end_time", "status", "appointment_type"];
    for (const [key, value] of Object.entries(busy)) {
      if (!visible.includes(key)) expect(value).toBeNull();
    }
  });
});

describe("caregiver relationship lookup", () => {
  it("matches the caller, the requested patient and an active relationship", async () => {
    state.whereByTable = {};
    expect(await outcome("patients.getById", "caregiverAllScopes", { id: PATIENT })).toBe(
      "admitted",
    );
    expect(state.whereByTable.familyRelationships).toEqual({
      op: "and",
      args: [
        { op: "eq", args: ["familyRelationships.caregiver_id", "user-caregiverAllScopes"] },
        { op: "eq", args: ["users.patient_id", PATIENT] },
        { op: "eq", args: ["familyRelationships.status", "active"] },
      ],
    });
  });
});

describe("patients.list for a caregiver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resourceStatus = "draft";
    state.patientExists = true;
  });

  async function listAs(actor: ActorName): Promise<unknown[]> {
    const a: Actor = ACTORS[actor];
    state.onCareTeam = a.onCareTeam;
    state.relationship =
      a.scopes !== undefined ? { id: "rel-1", access_scopes: a.scopes } : null;
    return (await call("patients.list", actor, undefined)) as unknown[];
  }

  it("includes a patient whose relationship has the default scopes", async () => {
    expect(await listAs("caregiverDefaultScopes")).toHaveLength(1);
  });

  it("includes a patient whose relationship has every scope", async () => {
    expect(await listAs("caregiverAllScopes")).toHaveLength(1);
  });

  it("leaves out a patient whose relationship does not include view_summary", async () => {
    expect(await listAs("caregiverLabsOnly")).toEqual([]);
  });

  it("is empty with no relationship", async () => {
    expect(await listAs("caregiverUnlinked")).toEqual([]);
  });

  it("is empty for a role the rule does not know", async () => {
    expect(await listAs("unknownRole")).toEqual([]);
  });
});

describe("messaging.listConversations follows current access", () => {
  afterEach(() => {
    state.strictAccess = false;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.strictAccess = true;
    state.resourceStatus = "draft";
    state.patientExists = true;
  });

  async function listAs(actor: ActorName): Promise<unknown[]> {
    const a: Actor = ACTORS[actor];
    state.onCareTeam = a.onCareTeam;
    state.participant = a.participant ?? true;
    state.relationship =
      a.scopes !== undefined ? { id: "rel-1", access_scopes: a.scopes } : null;
    return (await call("messaging.listConversations", actor, undefined)) as unknown[];
  }

  for (const actor of ["physicianOnTeam", "nurseOnTeam", "patientSelf", "admin"] as ActorName[]) {
    it(`lists the thread for ${actor}`, async () => {
      expect(await listAs(actor)).toHaveLength(1);
    });
  }

  for (const actor of ["physicianOffTeam", "nurseOffTeam"] as ActorName[]) {
    it(`leaves the thread out for ${actor}, who is a participant but not on the team`, async () => {
      expect(await listAs(actor)).toEqual([]);
    });
  }

  it("leaves the thread out for a clinician who reaches the patient but is not a participant", async () => {
    expect(await listAs("physicianNoThread")).toEqual([]);
  });

  it("is empty for a role the rule does not know", async () => {
    expect(await listAs("unknownRole")).toEqual([]);
  });

  it("lists the thread for a caregiver with view_and_message", async () => {
    expect(await listAs("caregiverAllScopes")).toHaveLength(1);
  });

  for (const actor of ["caregiverLabsOnly", "caregiverUnlinked"] as ActorName[]) {
    it(`is empty for ${actor}`, async () => {
      expect(await listAs(actor)).toEqual([]);
    });
  }
});

describe("emergencyAccess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resourceStatus = "draft";
    state.patientExists = true;
    state.relationship = null;
    state.onCareTeam = false;
  });

  it("request answers NOT_FOUND when the patient record does not exist", async () => {
    state.patientExists = false;
    await expect(
      call("emergencyAccess.request", "physicianOffTeam", {
        patientId: PATIENT,
        justification: "unresponsive patient in the ED",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("check reports an active grant to a clinical role", async () => {
    expect(
      await call("emergencyAccess.check", "nurseOffTeam", { patientId: PATIENT }),
    ).toMatchObject({ hasAccess: true });
  });

  for (const actor of ["patientOther", "caregiverUnlinked", "admin", "unknownRole"] as ActorName[]) {
    it(`check reports no grant to ${actor}`, async () => {
      expect(
        await call("emergencyAccess.check", actor, { patientId: PATIENT }),
      ).toEqual({ hasAccess: false, expiresAt: null });
    });
  }
});
