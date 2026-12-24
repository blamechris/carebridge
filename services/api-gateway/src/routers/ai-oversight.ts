/**
 * RBAC-enforced ai-oversight router.
 *
 * Every patient-scoped procedure calls enforcePatientAccess() before
 * delegating to the flag service functions from @carebridge/ai-oversight.
 * userId is derived from ctx.user.id — never accepted as client input.
 *
 * Closes the IDOR in the raw ai-oversight router (issue #270) where
 * flags.getByPatient, flags.getOpenCount and reviews.getByPatient were
 * previously exposed as unauthenticated tRPC procedures.
 *
 * Also closes issue #272: flags.acknowledge / resolve / dismiss accept
 * only a flagId, so the wrapper loads the flag first to retrieve its
 * patient_id and enforces patient access before allowing the mutation.
 */
import { z } from "zod";
import { TRPCError, initTRPC } from "@trpc/server";
import { flagStatusSchema } from "@carebridge/shared-types";
import {
  flagService,
  getReviewJobsByPatient,
} from "@carebridge/ai-oversight";
import type { Context } from "../context.js";
import {
  PatientAccess,
  enforcePatientAccess,
  enforceRolePermission,
  isClinicalRole,
  listAssignedPatientIds,
} from "../middleware/patient-access.js";

/** Acknowledge, resolve and dismiss are open to roles that act on flags. */
const FLAG_ACTION = PatientAccess.clinicalWrite("acknowledge:flags");

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const protectedProcedure = t.procedure.use(isAuthenticated);

export const aiOversightRbacRouter = t.router({
  flags: t.router({
    getByPatient: protectedProcedure
      .input(
        z.object({
          patientId: z.string().uuid(),
          status: flagStatusSchema.optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.careTeamRead, ctx.clientIp);
        return flagService.getFlagsByPatient(input.patientId, input.status);
      }),

    getOpenCount: protectedProcedure
      .input(z.object({ patientId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.careTeamRead, ctx.clientIp);
        const count = await flagService.getOpenFlagCount(input.patientId);
        return { count };
      }),

    getAllOpen: protectedProcedure.query(async ({ ctx }) => {
      // The inbox holds open flags for the caller's own patients: admins
      // see every patient, clinical roles see the patients they hold an
      // active care-team assignment for, and no other role has an inbox.
      if (ctx.user.role === "admin") {
        return flagService.getAllOpenFlags();
      }
      if (!isClinicalRole(ctx.user.role)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Access denied: role not permitted to list the clinician inbox",
        });
      }
      const patientIds = await listAssignedPatientIds(ctx.user.id);
      return flagService.getOpenFlagsForPatients(patientIds);
    }),

    acknowledge: protectedProcedure
      .input(z.object({ flagId: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        enforceRolePermission(ctx.user, "acknowledge:flags");
        const flag = await flagService.getFlagById(input.flagId);
        if (!flag) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Flag not found" });
        }
        await enforcePatientAccess(ctx.user, flag.patient_id, FLAG_ACTION, ctx.clientIp);
        await flagService.acknowledgeFlag(input.flagId, ctx.user.id);
        return { success: true };
      }),

    resolve: protectedProcedure
      .input(
        z.object({
          flagId: z.string().uuid(),
          resolution_note: z.string().min(1).max(2000),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        enforceRolePermission(ctx.user, "acknowledge:flags");
        const flag = await flagService.getFlagById(input.flagId);
        if (!flag) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Flag not found" });
        }
        await enforcePatientAccess(ctx.user, flag.patient_id, FLAG_ACTION, ctx.clientIp);
        await flagService.resolveFlag(
          input.flagId,
          ctx.user.id,
          input.resolution_note,
        );
        return { success: true };
      }),

    dismiss: protectedProcedure
      .input(
        z.object({
          flagId: z.string().uuid(),
          dismiss_reason: z.string().min(1).max(2000),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        enforceRolePermission(ctx.user, "acknowledge:flags");
        const flag = await flagService.getFlagById(input.flagId);
        if (!flag) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Flag not found" });
        }
        await enforcePatientAccess(ctx.user, flag.patient_id, FLAG_ACTION, ctx.clientIp);
        await flagService.dismissFlag(
          input.flagId,
          ctx.user.id,
          input.dismiss_reason,
        );
        return { success: true };
      }),
  }),

  reviews: t.router({
    getByPatient: protectedProcedure
      .input(z.object({ patientId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.careTeamRead, ctx.clientIp);
        return getReviewJobsByPatient(input.patientId);
      }),
  }),
});

export type AiOversightRbacRouter = typeof aiOversightRbacRouter;
