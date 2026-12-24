/**
 * RBAC-enforced emergency access router.
 *
 * Only clinicians (physician, specialist, nurse) and admins can request
 * emergency access. Patients cannot use this mechanism.
 */

import { z } from "zod";
import { TRPCError, initTRPC } from "@trpc/server";
import { getDb } from "@carebridge/db-schema";
import { emergencyAccess, auditLog, patients } from "@carebridge/db-schema";
import { eq, and, gt, isNull, desc } from "drizzle-orm";
import crypto from "node:crypto";
import type { Context } from "../context.js";
import { assertPermission, invalidateCareTeamCache } from "../middleware/rbac.js";
import { isClinicalRole } from "../middleware/patient-access.js";

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const protectedProcedure = t.procedure.use(isAuthenticated);

const DEFAULT_ACCESS_HOURS = 4;

export const emergencyAccessRbacRouter = t.router({
  request: protectedProcedure
    .input(z.object({
      patientId: z.string(),
      justification: z.string().min(10, "Justification must be at least 10 characters"),
    }))
    .mutation(async ({ ctx, input }) => {
      // Emergency access is for physicians, specialists, nurses and admins.
      // Every other role is refused, and a grant is only ever honoured for
      // the clinical roles (see ../middleware/patient-access.ts).
      if (!isClinicalRole(ctx.user.role) && ctx.user.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only clinicians and admins can request emergency access",
        });
      }

      const db = getDb();

      // The grant must name a patient record that exists.
      const [patient] = await db
        .select({ id: patients.id })
        .from(patients)
        .where(eq(patients.id, input.patientId))
        .limit(1);
      if (!patient) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Patient not found" });
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + DEFAULT_ACCESS_HOURS * 60 * 60 * 1000);
      const id = crypto.randomUUID();

      await db.insert(emergencyAccess).values({
        id,
        user_id: ctx.user.id,
        patient_id: input.patientId,
        justification: input.justification,
        granted_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        created_at: now.toISOString(),
      });

      await db.insert(auditLog).values({
        id: crypto.randomUUID(),
        user_id: ctx.user.id,
        action: "emergency_access",
        resource_type: "patient",
        resource_id: input.patientId,
        patient_id: input.patientId,
        procedure_name: "emergencyAccess.request",
        ip_address: ctx.clientIp ?? "",
        timestamp: now.toISOString(),
      });

      // Drop any cached "no access" answer for this pair so the grant is
      // usable on the caller's next request.
      await invalidateCareTeamCache(ctx.user.id, input.patientId);

      return { id, expires_at: expiresAt.toISOString(), duration_hours: DEFAULT_ACCESS_HOURS };
    }),

  check: protectedProcedure
    .input(z.object({ patientId: z.string() }))
    .query(async ({ ctx, input }) => {
      // Grants are honoured for clinical roles only, so no other role has
      // emergency access to report.
      if (!isClinicalRole(ctx.user.role)) {
        return { hasAccess: false, expiresAt: null };
      }
      const db = getDb();
      const now = new Date().toISOString();

      const [active] = await db.select().from(emergencyAccess)
        .where(
          and(
            eq(emergencyAccess.user_id, ctx.user.id),
            eq(emergencyAccess.patient_id, input.patientId),
            gt(emergencyAccess.expires_at, now),
            isNull(emergencyAccess.revoked_at),
          ),
        )
        .limit(1);

      return { hasAccess: !!active, expiresAt: active?.expires_at ?? null };
    }),

  revoke: protectedProcedure
    .input(z.object({ accessId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Centralized RBAC: `admin:users` is only granted to the admin role
      // in ROLE_PERMISSIONS, so this replaces the previous inline role check.
      // Pass the original human-readable message so the FORBIDDEN response
      // doesn't leak the internal permission identifier.
      assertPermission(
        ctx.user,
        "admin:users",
        "Only admins can revoke emergency access",
      );
      const db = getDb();
      const [existing] = await db
        .select({
          id: emergencyAccess.id,
          user_id: emergencyAccess.user_id,
          patient_id: emergencyAccess.patient_id,
        })
        .from(emergencyAccess)
        .where(eq(emergencyAccess.id, input.accessId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Emergency access grant not found",
        });
      }
      await db.update(emergencyAccess)
        .set({ revoked_at: new Date().toISOString(), revoked_by: ctx.user.id })
        .where(eq(emergencyAccess.id, input.accessId));
      await invalidateCareTeamCache(
        existing.user_id as string,
        existing.patient_id as string,
      );
      return { revoked: true };
    }),

  listAll: protectedProcedure
    .input(z.object({ limit: z.number().optional().default(50) }))
    .query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can view all emergency access records" });
      }
      const db = getDb();
      return db.select().from(emergencyAccess)
        .orderBy(desc(emergencyAccess.granted_at))
        .limit(50);
    }),
});
