/**
 * RBAC-enforced scheduling router.
 *
 * Wraps scheduling procedures with authentication. Patients can only
 * view/manage their own appointments. Providers can manage their schedule.
 *
 * Patient-ownership enforcement on mutations (HIPAA):
 *  - appointments.create / appointments.cancel both resolve the target
 *    patient record id and run the same access check used by
 *    appointments.listByPatient before touching the database. The rule
 *    lives in ../middleware/patient-access.ts (`manageAppointments`): the
 *    patient, a linked caregiver holding view_appointments, the care team
 *    and admins.
 */

import { z } from "zod";
import { TRPCError, initTRPC } from "@trpc/server";
import { getDb } from "@carebridge/db-schema";
import {
  appointments,
  providerSchedules,
  scheduleBlocks,
  users,
} from "@carebridge/db-schema";
import { eq, and, gt, gte, lt, lte, desc, ne, sql } from "drizzle-orm";
import crypto from "node:crypto";
import {
  appointmentTypeSchema,
  cancelReasonSchema,
} from "@carebridge/shared-types";
import {
  scheduleReminders,
  cancelReminders,
} from "@carebridge/scheduling";
import { createLogger } from "@carebridge/logger";
import type { Context } from "../context.js";
import {
  PatientAccess,
  checkPatientAccess,
  enforcePatientAccess,
  isClinicalRole,
  ownPatientRecordId,
} from "../middleware/patient-access.js";

const log = createLogger("scheduling");

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const protectedProcedure = t.procedure.use(isAuthenticated);

// READ COMMITTED gives the overlap query a fresh snapshot after this lock is granted.
function providerBookingLock(providerId: string) {
  const lockKey = `carebridge:scheduling:${providerId}`;
  return sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

const isoDateTimeSchema = z.string().datetime({ offset: true });
const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** An appointment may not run longer than this. */
const MAX_APPOINTMENT_MS = 8 * 60 * 60 * 1000;
/** A new booking may start at most this far before now. */
const PAST_GRACE_MS = 5 * 60 * 1000;

/**
 * Stored times compare as text, so every value is normalised to
 * `toISOString()` form before it is compared or saved. Rows written before
 * this check can hold other text; queries that compare stored times skip
 * those rows with this pattern so they cannot block a booking.
 */
const STORED_ISO_PATTERN =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$";

function storedTimesAreIso() {
  return sql`${appointments.start_time} ~ ${STORED_ISO_PATTERN} and ${appointments.end_time} ~ ${STORED_ISO_PATTERN}`;
}

function badRequest(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

function parseDateTime(value: string, label: string): string {
  if (!isoDateTimeSchema.safeParse(value).success) {
    badRequest(`${label} must be an ISO-8601 date and time with a UTC offset`);
  }
  return new Date(value).toISOString();
}

/** Validate and normalise an appointment's start and end. */
function parseAppointmentWindow(
  startValue: string,
  endValue: string,
  options: { allowPast: boolean },
): { start: string; end: string } {
  const start = parseDateTime(startValue, "Start time");
  const end = parseDateTime(endValue, "End time");
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (endMs <= startMs) {
    badRequest("End time must be after the start time");
  }
  if (endMs - startMs > MAX_APPOINTMENT_MS) {
    badRequest("An appointment cannot be longer than 8 hours");
  }
  if (!options.allowPast && startMs < Date.now() - PAST_GRACE_MS) {
    badRequest("Appointments cannot be booked in the past");
  }
  return { start, end };
}

function isCalendarDate(value: string): boolean {
  if (!calendarDateSchema.safeParse(value).success) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** A range bound from a list query: a calendar date or an ISO date-time. */
function parseRangeBound(value: string, label: string, edge: "start" | "end"): string {
  if (calendarDateSchema.safeParse(value).success) {
    if (!isCalendarDate(value)) badRequest(`${label} must be a real calendar date`);
    return `${value}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}Z`;
  }
  return parseDateTime(value, label);
}

/** The fields of an appointment row a viewer without access to the patient does not see. */
type BusySlotHidden =
  | "patient_id"
  | "location"
  | "reason"
  | "notes"
  | "encounter_id"
  | "cancelled_by"
  | "cancel_reason"
  | "reminder_24h_job_id"
  | "reminder_2h_job_id";

type AppointmentRow = typeof appointments.$inferSelect;
type ScheduleRow = {
  [K in keyof AppointmentRow]: K extends BusySlotHidden ? AppointmentRow[K] | null : AppointmentRow[K];
};

function toBusySlot(row: AppointmentRow): ScheduleRow {
  return {
    ...row,
    patient_id: null,
    location: null,
    reason: null,
    notes: null,
    encounter_id: null,
    cancelled_by: null,
    cancel_reason: null,
    reminder_24h_job_id: null,
    reminder_2h_job_id: null,
  };
}

export const schedulingRbacRouter = t.router({
  appointments: t.router({
    listByPatient: protectedProcedure
      .input(z.object({ patientId: z.string() }))
      .query(async ({ ctx, input }) => {
        // Appointments are gated by view_appointments (see #896).
        await enforcePatientAccess(ctx.user, input.patientId, PatientAccess.read("view_appointments"), ctx.clientIp);
        const db = getDb();
        return db.select().from(appointments)
          .where(eq(appointments.patient_id, input.patientId))
          .orderBy(desc(appointments.start_time));
      }),

    listByProvider: protectedProcedure
      .input(z.object({ startDate: z.string(), endDate: z.string() }))
      .query(async ({ ctx, input }): Promise<ScheduleRow[]> => {
        // A provider's schedule is for clinical roles and admins.
        if (!isClinicalRole(ctx.user.role) && ctx.user.role !== "admin") {
          return [];
        }
        const startDate = parseRangeBound(input.startDate, "Start date", "start");
        const endDate = parseRangeBound(input.endDate, "End date", "end");
        const providerId = ctx.user.id;
        const db = getDb();
        const rows = await db.select().from(appointments)
          .where(
            and(
              eq(appointments.provider_id, providerId),
              gte(appointments.start_time, startDate),
              lte(appointments.start_time, endDate),
            ),
          )
          .orderBy(appointments.start_time);

        // Full detail for patients on the caller's care team; a busy slot
        // (time, type and status only) for everyone else's.
        const patientIds = [...new Set(rows.map((row) => row.patient_id))];
        const accessible = new Set<string>();
        for (const patientId of patientIds) {
          const decision = await checkPatientAccess(
            ctx.user,
            patientId,
            PatientAccess.careTeamRead,
            ctx.clientIp,
          );
          if (decision.allowed) accessible.add(patientId);
        }
        return rows.map((row) => (accessible.has(row.patient_id) ? row : toBusySlot(row)));
      }),

    create: protectedProcedure
      .input(z.object({
        // Optional on the wire — defaulted from ctx.user.patient_id for
        // patient-role callers below so the existing patient portal client
        // code (which historically passed patientId implicitly) keeps
        // working without modification. For any other role the field is
        // required and the access check enforces care-team / family-link
        // membership.
        patientId: z.string().optional(),
        providerId: z.string(),
        appointmentType: appointmentTypeSchema,
        startTime: z.string(),
        endTime: z.string(),
        location: z.string().optional(),
        reason: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const window = parseAppointmentWindow(input.startTime, input.endTime, {
          allowPast: false,
        });

        // Resolve the target patient record.
        //  - patient role: default to the caller's linked record when absent;
        //    when present it must match (prevents a patient booking for
        //    someone else).
        //  - every other role: patientId must be supplied explicitly.
        let patientId: string;
        if (ctx.user.role === "patient") {
          const ownRecord = ownPatientRecordId(ctx.user);
          if (input.patientId !== undefined && input.patientId !== ownRecord) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Access denied: patients may only book their own appointments",
            });
          }
          patientId = ownRecord;
        } else {
          if (!input.patientId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "patientId is required for non-patient roles",
            });
          }
          patientId = input.patientId;
        }

        await enforcePatientAccess(ctx.user, patientId, PatientAccess.manageAppointments, ctx.clientIp);

        const db = getDb();

        // Looked up after the access check so the answer does not depend on
        // who is asking.
        const [provider] = await db
          .select({ id: users.id, role: users.role, is_active: users.is_active })
          .from(users)
          .where(eq(users.id, input.providerId))
          .limit(1);
        if (!provider || !provider.is_active || !isClinicalRole(provider.role)) {
          badRequest("Unknown provider");
        }

        const now = new Date().toISOString();

        return db.transaction(async (tx) => {
          await tx.execute(providerBookingLock(input.providerId));

          const overlapping = await tx
            .select({ id: appointments.id })
            .from(appointments)
            .where(
              and(
                eq(appointments.provider_id, input.providerId),
                ne(appointments.status, "cancelled"),
                // Half-open intervals match the availability check.
                storedTimesAreIso(),
                lt(appointments.start_time, window.end),
                gt(appointments.end_time, window.start),
              ),
            )
            .limit(1);

          if (overlapping.length > 0) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Time slot conflicts with an existing appointment",
            });
          }

          const appointment: typeof appointments.$inferInsert & {
            reminder_24h_job_id?: string | null;
            reminder_2h_job_id?: string | null;
          } = {
            id: crypto.randomUUID(),
            patient_id: patientId,
            provider_id: input.providerId,
            appointment_type: input.appointmentType,
            start_time: window.start,
            end_time: window.end,
            status: "scheduled",
            location: input.location ?? null,
            reason: input.reason ?? null,
            created_at: now,
            updated_at: now,
          };

          await tx.insert(appointments).values(appointment);

          // Issue #333 reminder hooks (moved from services/scheduling/src/
          // router.ts in #1006 — the previous router was dead, so reminders
          // never actually fired). Failures here are non-fatal — reminders
          // are nice-to-have and MUST NOT block appointment booking.
          try {
            const ids = await scheduleReminders(appointment);
            if (ids.reminder_24h_job_id || ids.reminder_2h_job_id) {
              await tx
                .update(appointments)
                .set({
                  reminder_24h_job_id: ids.reminder_24h_job_id,
                  reminder_2h_job_id: ids.reminder_2h_job_id,
                })
                .where(eq(appointments.id, appointment.id));
              appointment.reminder_24h_job_id = ids.reminder_24h_job_id;
              appointment.reminder_2h_job_id = ids.reminder_2h_job_id;
            }
          } catch (error) {
            log.warn("Failed to schedule appointment reminders", {
              appointmentId: appointment.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          return appointment;
        }, { isolationLevel: "read committed" });
      }),

    cancel: protectedProcedure
      // Issue #893: reason is server-authoritative — trim + min(1) reject
      // empty/whitespace with BAD_REQUEST even if the client UI fails to
      // enforce it.
      .input(z.object({ appointmentId: z.string(), reason: cancelReasonSchema }))
      .mutation(async ({ ctx, input }) => {
        const db = getDb();

        // Load the appointment so we can run the access check against the
        // target patient record before mutating. Single select by primary
        // key — cheap and keeps the check server-authoritative (a tampered
        // client can't supply its own patient_id). Also picks up the
        // reminder job IDs so we can cancel the queued reminders after
        // the row transitions to cancelled.
        const [existing] = await db
          .select({
            patient_id: appointments.patient_id,
            reminder_24h_job_id: appointments.reminder_24h_job_id,
            reminder_2h_job_id: appointments.reminder_2h_job_id,
          })
          .from(appointments)
          .where(eq(appointments.id, input.appointmentId))
          .limit(1);

        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Appointment ${input.appointmentId} not found`,
          });
        }

        await enforcePatientAccess(
          ctx.user,
          existing.patient_id,
          PatientAccess.manageAppointments,
          ctx.clientIp,
        );

        const now = new Date().toISOString();
        await db.update(appointments)
          .set({
            status: "cancelled",
            cancelled_at: now,
            cancelled_by: ctx.user.id,
            cancel_reason: input.reason,
            reminder_24h_job_id: null,
            reminder_2h_job_id: null,
            updated_at: now,
          })
          .where(eq(appointments.id, input.appointmentId));

        // Issue #333 reminder cancellation (moved from the dead scheduling
        // router in #1006). Best-effort — if BullMQ is unreachable or the
        // job already fired, the reminder worker double-checks
        // status === "cancelled" before emitting the notification.
        try {
          await cancelReminders({
            reminder_24h_job_id: existing.reminder_24h_job_id,
            reminder_2h_job_id: existing.reminder_2h_job_id,
          });
        } catch (error) {
          log.warn("Failed to cancel appointment reminders", {
            appointmentId: input.appointmentId,
            error: error instanceof Error ? error.message : String(error),
          });
        }

        return { success: true };
      }),

    /**
     * Atomic reschedule (issue #892): cancel the existing appointment AND
     * insert a new row at the requested slot inside a single transaction.
     *
     * Motivation: the patient-portal previously invoked cancel + create as
     * two separate RBAC-gated calls. If the network dropped between them
     * the patient ended up with their old slot cancelled and no new one
     * booked. Wrapping both mutations in a DB transaction makes the
     * operation all-or-nothing: a conflict on the new slot rolls back the
     * cancel, leaving the original appointment untouched.
     *
     * RBAC: the target patient_id is read from the existing appointment
     * row (not trusted from the wire) so the same enforcePatientAccess
     * check used by create/cancel applies here too.
     */
    reschedule: protectedProcedure
      .input(z.object({
        appointmentId: z.string(),
        newStartTime: z.string(),
        newEndTime: z.string(),
        reason: cancelReasonSchema,
      }))
      .mutation(async ({ ctx, input }) => {
        const window = parseAppointmentWindow(input.newStartTime, input.newEndTime, {
          allowPast: true,
        });
        const db = getDb();

        // Pre-transaction lookup: resolve the patient for the access check
        // without holding a write lock. If the appointment is gone, bail
        // with NOT_FOUND before we even open a transaction.
        const [existing] = await db
          .select({
            id: appointments.id,
            patient_id: appointments.patient_id,
            provider_id: appointments.provider_id,
            appointment_type: appointments.appointment_type,
            location: appointments.location,
            reason: appointments.reason,
            start_time: appointments.start_time,
            end_time: appointments.end_time,
            status: appointments.status,
          })
          .from(appointments)
          .where(eq(appointments.id, input.appointmentId))
          .limit(1);

        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Appointment ${input.appointmentId} not found`,
          });
        }

        await enforcePatientAccess(
          ctx.user,
          existing.patient_id,
          PatientAccess.manageAppointments,
          ctx.clientIp,
        );

        const now = new Date().toISOString();

        return db.transaction(async (tx) => {
          await tx.execute(providerBookingLock(existing.provider_id));

          // Lock and re-read the original before replacing it. A cancellation
          // or another reschedule may have won while this request waited.
          const [current] = await tx
            .select()
            .from(appointments)
            .where(eq(appointments.id, input.appointmentId))
            .for("update")
            .limit(1);
          if (!current) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Appointment no longer exists",
            });
          }
          if (current.status === "cancelled") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Appointment has already been cancelled",
            });
          }

          // Overlap check on the new slot against the same provider's
          // active appointments. Exclude the original to allow a move that
          // overlaps only its own previous slot.
          const overlapping = await tx
            .select({ id: appointments.id })
            .from(appointments)
            .where(
              and(
                eq(appointments.provider_id, current.provider_id),
                ne(appointments.status, "cancelled"),
                ne(appointments.id, input.appointmentId),
                storedTimesAreIso(),
                lt(appointments.start_time, window.end),
                gt(appointments.end_time, window.start),
              ),
            )
            .limit(1);

          if (overlapping.length > 0) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "New time slot conflicts with an existing appointment",
            });
          }

          // 1. Cancel the original row (also nulls reminder columns).
          await tx
            .update(appointments)
            .set({
              status: "cancelled",
              cancelled_at: now,
              cancelled_by: ctx.user.id,
              cancel_reason: input.reason,
              reminder_24h_job_id: null,
              reminder_2h_job_id: null,
              updated_at: now,
            })
            .where(eq(appointments.id, input.appointmentId));

          // Cancel the original's queued reminders best-effort, BEFORE we
          // commit and emit. Moved from the dead scheduling router in #1006.
          try {
            await cancelReminders({
              reminder_24h_job_id: current.reminder_24h_job_id,
              reminder_2h_job_id: current.reminder_2h_job_id,
            });
          } catch (error) {
            log.warn("Failed to cancel reminders on reschedule", {
              appointmentId: input.appointmentId,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          // 2. Insert the new appointment.
          const newAppt: typeof appointments.$inferInsert & {
            reminder_24h_job_id?: string | null;
            reminder_2h_job_id?: string | null;
          } = {
            id: crypto.randomUUID(),
            patient_id: current.patient_id,
            provider_id: current.provider_id,
            appointment_type: current.appointment_type,
            start_time: window.start,
            end_time: window.end,
            status: "scheduled",
            location: current.location ?? null,
            reason: current.reason ?? null,
            created_at: now,
            updated_at: now,
          };

          await tx.insert(appointments).values(newAppt);

          // Schedule reminders for the new slot. Best-effort.
          try {
            const ids = await scheduleReminders(newAppt);
            if (ids.reminder_24h_job_id || ids.reminder_2h_job_id) {
              await tx
                .update(appointments)
                .set({
                  reminder_24h_job_id: ids.reminder_24h_job_id,
                  reminder_2h_job_id: ids.reminder_2h_job_id,
                })
                .where(eq(appointments.id, newAppt.id));
              newAppt.reminder_24h_job_id = ids.reminder_24h_job_id;
              newAppt.reminder_2h_job_id = ids.reminder_2h_job_id;
            }
          } catch (error) {
            log.warn("Failed to schedule reminders on reschedule", {
              appointmentId: newAppt.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          return newAppt;
        }, { isolationLevel: "read committed" });
      }),
  }),

  schedule: t.router({
    availability: protectedProcedure
      .input(z.object({ providerId: z.string(), date: z.string() }))
      .query(async ({ input }) => {
        if (!isCalendarDate(input.date)) {
          badRequest("Date must be a calendar date in YYYY-MM-DD form");
        }
        const db = getDb();
        // `date` is a YYYY-MM-DD calendar date and slots are built on that
        // UTC day below, so take its weekday in UTC too. getDay() would use
        // the server's local zone and pick the previous day's template on a
        // server west of UTC.
        const dayOfWeek = new Date(`${input.date}T00:00:00.000Z`).getUTCDay();

        const [template] = await db.select().from(providerSchedules)
          .where(
            and(
              eq(providerSchedules.provider_id, input.providerId),
              eq(providerSchedules.day_of_week, dayOfWeek),
              eq(providerSchedules.is_active, "true"),
            ),
          );

        if (!template) return { slots: [] };

        const dayStart = `${input.date}T00:00:00.000Z`;
        const dayEnd = `${input.date}T23:59:59.999Z`;

        const existingAppts = await db.select().from(appointments)
          .where(
            and(
              eq(appointments.provider_id, input.providerId),
              ne(appointments.status, "cancelled"),
              storedTimesAreIso(),
              gte(appointments.start_time, dayStart),
              lte(appointments.start_time, dayEnd),
            ),
          );

        const blocks = await db.select().from(scheduleBlocks)
          .where(
            and(
              eq(scheduleBlocks.provider_id, input.providerId),
              lte(scheduleBlocks.start_time, dayEnd),
              gte(scheduleBlocks.end_time, dayStart),
            ),
          );

        const slots: Array<{ start: string; end: string; available: boolean }> = [];
        const slotMinutes = template.slot_duration_minutes;
        const [startHour, startMin] = template.start_time.split(":").map(Number);
        const [endHour, endMin] = template.end_time.split(":").map(Number);

        const slotStart = new Date(`${input.date}T00:00:00.000Z`);
        slotStart.setUTCHours(startHour, startMin, 0, 0);
        const scheduleEnd = new Date(`${input.date}T00:00:00.000Z`);
        scheduleEnd.setUTCHours(endHour, endMin, 0, 0);

        while (slotStart < scheduleEnd) {
          const slotEnd = new Date(slotStart.getTime() + slotMinutes * 60 * 1000);
          const startISO = slotStart.toISOString();
          const endISO = slotEnd.toISOString();

          const hasConflict = existingAppts.some((appt) =>
            appt.start_time < endISO && appt.end_time > startISO,
          );
          const isBlocked = blocks.some((block) =>
            block.start_time < endISO && block.end_time > startISO,
          );

          slots.push({ start: startISO, end: endISO, available: !hasConflict && !isBlocked });
          slotStart.setTime(slotStart.getTime() + slotMinutes * 60 * 1000);
        }

        return { slots };
      }),

    setProviderSchedule: protectedProcedure
      .input(z.object({
        dayOfWeek: z.number().min(0).max(6),
        startTime: z.string(),
        endTime: z.string(),
        slotDurationMinutes: z.number().min(10).max(120).optional().default(30),
        location: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // A provider schedule belongs to a provider: clinical roles and admins.
        if (!isClinicalRole(ctx.user.role) && ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "Only providers can set provider schedules" });
        }
        const db = getDb();
        const schedule = {
          id: crypto.randomUUID(),
          provider_id: ctx.user.id,
          day_of_week: input.dayOfWeek,
          start_time: input.startTime,
          end_time: input.endTime,
          slot_duration_minutes: input.slotDurationMinutes,
          location: input.location ?? null,
          is_active: "true",
          created_at: new Date().toISOString(),
        };
        await db.insert(providerSchedules).values(schedule);
        return schedule;
      }),
  }),
});
