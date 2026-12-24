/**
 * RBAC-enforced clinical-data router.
 *
 * Every patient-scoped procedure calls enforcePatientAccess() before
 * delegating to the underlying repository functions from @carebridge/clinical-data.
 *
 * Procedures where the patient must be resolved from another resource id
 * (medications.update, medications.logAdmin) perform a lightweight DB lookup
 * to obtain the patient_id before running the access check.
 */
import { z } from "zod";
import { TRPCError, initTRPC } from "@trpc/server";
import {
  createVitalSchema,
  vitalTypeSchema,
  createLabPanelSchema,
  createMedicationSchema,
  updateMedicationSchema,
  medStatusSchema,
  createProcedureSchema,
} from "@carebridge/shared-types";
import {
  vitalRepo,
  labRepo,
  medicationRepo,
  procedureRepo,
  ConflictError,
} from "@carebridge/clinical-data";
import { getDb, medications } from "@carebridge/db-schema";
import { eq } from "drizzle-orm";
import type { Context } from "../context.js";
import {
  PatientAccess,
  enforcePatientAccess,
  enforceRolePermission,
} from "../middleware/patient-access.js";

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const protectedProcedure = t.procedure.use(isAuthenticated);

// ─── Vitals ──────────────────────────────────────────────────────────────────

const vitalsRouter = t.router({
  create: protectedProcedure
    .input(createVitalSchema)
    .mutation(async ({ ctx, input }) => {
      await enforcePatientAccess(
        ctx.user,
        input.patient_id,
        PatientAccess.clinicalWrite("write:vitals"),
        ctx.clientIp,
      );
      // The recording provider is the signed-in user.
      return vitalRepo.createVital({ ...input, provider_id: ctx.user.id });
    }),

  getByPatient: protectedProcedure
    .input(z.object({ patientId: z.string().uuid(), type: vitalTypeSchema.optional() }))
    .query(async ({ ctx, input }) => {
      // Vitals belong to the summary tier (like observations/diagnoses).
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_summary"), ctx.clientIp);
      return vitalRepo.getVitalsByPatient(input.patientId, input.type);
    }),

  getLatest: protectedProcedure
    .input(z.object({ patientId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_summary"), ctx.clientIp);
      return vitalRepo.getLatestVitals(input.patientId);
    }),
});

// ─── Labs ─────────────────────────────────────────────────────────────────────

const labsRouter = t.router({
  createPanel: protectedProcedure
    .input(createLabPanelSchema)
    .mutation(async ({ ctx, input }) => {
      await enforcePatientAccess(
        ctx.user,
        input.patient_id,
        PatientAccess.clinicalWrite("write:labs"),
        ctx.clientIp,
      );
      // The ordering provider is the signed-in user.
      return labRepo.createLabPanel({
        ...input,
        ordering_provider_id: ctx.user.id,
      });
    }),

  getByPatient: protectedProcedure
    .input(z.object({ patientId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_labs"), ctx.clientIp);
      return labRepo.getLabPanelsByPatient(input.patientId);
    }),

  getHistory: protectedProcedure
    .input(z.object({ patientId: z.string().uuid(), testName: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_labs"), ctx.clientIp);
      return labRepo.getLabResultHistory(input.patientId, input.testName);
    }),
});

// ─── Medications ──────────────────────────────────────────────────────────────

const medicationsRouter = t.router({
  create: protectedProcedure
    .input(createMedicationSchema)
    .mutation(async ({ ctx, input }) => {
      await enforcePatientAccess(
        ctx.user,
        input.patient_id,
        PatientAccess.clinicalWrite("write:medications"),
        ctx.clientIp,
      );
      // The ordering provider is the signed-in user.
      return medicationRepo.createMedication({
        ...input,
        ordering_provider_id: ctx.user.id,
      });
    }),

  update: protectedProcedure
    .input(z.object({ id: z.string().uuid() }).merge(updateMedicationSchema))
    .mutation(async ({ ctx, input }) => {
      // Role first, so a caller who can never write learns nothing about
      // which medication ids exist.
      enforceRolePermission(ctx.user, "write:medications");
      // Resolve patientId from the medication record before checking access.
      const db = getDb();
      const [existing] = await db
        .select({ patient_id: medications.patient_id })
        .from(medications)
        .where(eq(medications.id, input.id))
        .limit(1);

      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Medication ${input.id} not found` });
      }

      await enforcePatientAccess(
        ctx.user,
        existing.patient_id,
        PatientAccess.clinicalWrite("write:medications"),
        ctx.clientIp,
      );

      // The ordering provider is set when the order is created and is not
      // editable afterwards.
      const { id, ordering_provider_id: _orderingProvider, ...rest } = input;
      try {
        return await medicationRepo.updateMedication(id, rest);
      } catch (err) {
        if (err instanceof ConflictError) {
          throw new TRPCError({ code: "CONFLICT", message: err.message });
        }
        throw err;
      }
    }),

  getByPatient: protectedProcedure
    .input(z.object({ patientId: z.string().uuid(), status: medStatusSchema.optional() }))
    .query(async ({ ctx, input }) => {
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_medications"), ctx.clientIp);
      return medicationRepo.getMedicationsByPatient(input.patientId, input.status);
    }),

  logAdmin: protectedProcedure
    .input(
      z.object({
        medicationId: z.string().uuid(),
        administeredAt: z.string().datetime(),
        doseAmount: z.number().positive().optional(),
        doseUnit: z.string().max(20).optional(),
        // Accepted for wire compatibility and ignored: the administering
        // user is always the signed-in user.
        administeredBy: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      enforceRolePermission(ctx.user, "write:medications");
      // Resolve patientId from the medication before checking access.
      const db = getDb();
      const [existing] = await db
        .select({ patient_id: medications.patient_id })
        .from(medications)
        .where(eq(medications.id, input.medicationId))
        .limit(1);

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Medication ${input.medicationId} not found`,
        });
      }

      await enforcePatientAccess(
        ctx.user,
        existing.patient_id,
        PatientAccess.clinicalWrite("write:medications"),
        ctx.clientIp,
      );

      // The administering user is the signed-in user.
      return medicationRepo.logAdministration(
        input.medicationId,
        input.administeredAt,
        input.doseAmount,
        input.doseUnit,
        ctx.user.id,
      );
    }),
});

// ─── Procedures ───────────────────────────────────────────────────────────────

const proceduresRouter = t.router({
  create: protectedProcedure
    .input(createProcedureSchema)
    .mutation(async ({ ctx, input }) => {
      await enforcePatientAccess(
        ctx.user,
        input.patient_id,
        PatientAccess.clinicalWrite("write:procedures"),
        ctx.clientIp,
      );
      // The recording provider is the signed-in user.
      return procedureRepo.createProcedure({ ...input, provider_id: ctx.user.id });
    }),

  getByPatient: protectedProcedure
    .input(z.object({ patientId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      // Procedures are summary-tier — part of the patient's clinical snapshot.
      await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_summary"), ctx.clientIp);
      return procedureRepo.getProceduresByPatient(input.patientId);
    }),
});

// ─── Composed router ──────────────────────────────────────────────────────────

export const clinicalDataRbacRouter = t.router({
  vitals: vitalsRouter,
  labs: labsRouter,
  medications: medicationsRouter,
  procedures: proceduresRouter,
});
