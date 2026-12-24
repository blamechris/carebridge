/**
 * RBAC-enforced messaging router.
 *
 * Wraps the messaging service procedures with authentication and
 * authorization. userId is derived from ctx.user.id, never from client input.
 *
 * Access is default-deny by role: patient, admin and clinical roles use the
 * participant path, family_caregiver uses the delegated path, and any other
 * role is refused (empty list for listConversations).
 *
 * Access model (two paths; first match wins):
 *  1. Participant path (clinicians + patients): the caller is a direct
 *     member of `conversation_participants`. Clinical roles additionally
 *     need current care-team access to the conversation's patient
 *     (`PatientAccess.messaging`), so leaving the team ends their use of
 *     the thread. Patients use their own threads by participant row.
 *  2. Delegated-caregiver path (family_caregiver role, issue #909): the
 *     caller is not a participant but holds an active family_relationships
 *     row linking them to the conversation's patient_id, AND that row
 *     grants the `view_and_message` scope. This is the delegation grant
 *     defined by the resource→scope mapping in #896 — messaging requires
 *     the superset scope so caregivers only gain message visibility when
 *     explicitly opted-in.
 *
 * Write-side policy (HIPAA minimum-necessary):
 *  Caregivers are role-level BLOCKED from sendMessage and createConversation.
 *  The clinical value of the message log depends on authorship provenance
 *  (the patient is the first-person reporter), so caregivers read but never
 *  post on behalf of the patient. Mirrors the observations.create block.
 */

import { z } from "zod";
import { TRPCError, initTRPC } from "@trpc/server";
import { getDb } from "@carebridge/db-schema";
import {
  conversations,
  conversationParticipants,
  messages,
  familyRelationships,
  careTeamAssignments,
  careTeamMembers,
  patients,
  users,
} from "@carebridge/db-schema";
import { eq, and, desc, inArray, isNull } from "drizzle-orm";
import { Queue } from "bullmq";
import {
  getRedisConnection,
  CLINICAL_EVENTS_JOB_OPTIONS,
} from "@carebridge/redis-config";
import crypto from "node:crypto";
import type { Context } from "../context.js";
import {
  PatientAccess,
  filterReachablePatientIds,
  enforcePatientAccess,
  isClinicalRole,
} from "../middleware/patient-access.js";

const t = initTRPC.context<Context>().create();

const isAuthenticated = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const protectedProcedure = t.procedure.use(isAuthenticated);

const connection = getRedisConnection();
const clinicalEventsQueue = new Queue("clinical-events", {
  connection,
  defaultJobOptions: CLINICAL_EVENTS_JOB_OPTIONS,
});

const CLINICIAN_ROLES = new Set(["physician", "specialist", "nurse"]);

function denyConversationCreation(): never {
  throw new TRPCError({
    code: "FORBIDDEN",
    message: "This conversation could not be created for the patient and participants provided",
  });
}

/** Verify the authenticated user is a direct participant in the conversation. */
async function assertConversationAccess(userId: string, conversationId: string): Promise<void> {
  const db = getDb();
  const [participant] = await db.select().from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversation_id, conversationId),
        eq(conversationParticipants.user_id, userId),
      ),
    )
    .limit(1);

  if (!participant) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Access denied: not a participant in this conversation",
    });
  }
}

/**
 * Messaging read/write access for a conversation. Loads the conversation to
 * resolve its patient, then:
 *  - caregivers: the shared messaging rule (`view_and_message` scope); a
 *    missing conversation is FORBIDDEN, not NOT_FOUND;
 *  - clinical roles: a participant row AND current care-team access;
 *  - patients and admins: the participant row (admin as before);
 *  - any other role: FORBIDDEN.
 */
async function assertMessagingReadAccess(
  user: NonNullable<Context["user"]>,
  conversationId: string,
  clientIp?: string | null,
): Promise<void> {
  const db = getDb();
  if (user.role === "family_caregiver") {
    const [conversation] = await db
      .select({ id: conversations.id, patient_id: conversations.patient_id })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!conversation) {
      // A missing conversation reads the same as one the caller cannot see.
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Access denied: conversation not found or not accessible",
      });
    }
    await enforcePatientAccess(
      user,
      conversation.patient_id,
      PatientAccess.messaging,
      clientIp,
    );
    return;
  }

  if (user.role !== "patient" && user.role !== "admin" && !isClinicalRole(user.role)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Access denied: role not permitted to perform this operation",
    });
  }

  await assertConversationAccess(user.id, conversationId);

  if (isClinicalRole(user.role)) {
    const [conversation] = await db
      .select({ patient_id: conversations.patient_id })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!conversation) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Access denied: conversation not found or not accessible",
      });
    }
    await enforcePatientAccess(
      user,
      conversation.patient_id,
      PatientAccess.messaging,
      clientIp,
    );
  }
}

export const messagingRbacRouter = t.router({
  listRecipients: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.role !== "patient") return [];

    const { db, user } = ctx;
    const linkedPatient = db
      .select({ id: users.patient_id })
      .from(users)
      .where(and(eq(users.id, user.id), eq(users.role, "patient"), eq(users.is_active, true)));
    const rows = await db
      .select({
        provider_id: careTeamMembers.provider_id,
        role: careTeamMembers.role,
        specialty: careTeamMembers.specialty,
        providerSpecialty: users.specialty,
      })
      .from(careTeamMembers)
      .innerJoin(users, eq(users.id, careTeamMembers.provider_id))
      .innerJoin(careTeamAssignments, and(
        eq(careTeamAssignments.patient_id, careTeamMembers.patient_id),
        eq(careTeamAssignments.user_id, careTeamMembers.provider_id),
        isNull(careTeamAssignments.removed_at),
      ))
      .where(and(
        inArray(careTeamMembers.patient_id, linkedPatient),
        eq(careTeamMembers.is_active, true),
        eq(users.is_active, true),
        inArray(users.role, [...CLINICIAN_ROLES]),
      ));

    return rows.map(({ providerSpecialty, ...recipient }) => ({
      ...recipient,
      specialty: recipient.specialty ?? providerSpecialty,
    }));
  }),

  listConversations: protectedProcedure.query(async ({ ctx }) => {
    const db = getDb();

    // Caregivers aren't participants in the patient's conversations.
    // Enumerate the patients they hold an active relationship with and keep
    // those the shared messaging rule admits, so the list matches what
    // getConversation would allow.
    if (ctx.user.role === "family_caregiver") {
      const rels = await db
        .select({ patient_user_id: familyRelationships.patient_id })
        .from(familyRelationships)
        .where(
          and(
            eq(familyRelationships.caregiver_id, ctx.user.id),
            eq(familyRelationships.status, "active"),
          ),
        );
      const patientUserIds = rels.map((r) => r.patient_user_id);
      if (patientUserIds.length === 0) return [];

      const userRows = await db
        .select({ id: users.id, patient_id: users.patient_id })
        .from(users)
        .where(inArray(users.id, patientUserIds));
      const candidateIds = [
        ...new Set(
          userRows
            .map((u) => u.patient_id)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const patientRecordIds = await filterReachablePatientIds(
        ctx.user,
        candidateIds,
        PatientAccess.messaging,
        ctx.clientIp,
      );
      if (patientRecordIds.length === 0) return [];

      return db
        .select()
        .from(conversations)
        .where(inArray(conversations.patient_id, patientRecordIds))
        .orderBy(desc(conversations.updated_at));
    }

    // Only patients, admins and clinical roles have participant threads.
    if (
      ctx.user.role !== "patient" &&
      ctx.user.role !== "admin" &&
      !isClinicalRole(ctx.user.role)
    ) {
      return [];
    }

    const participantRows = await db
      .select({ conversation_id: conversationParticipants.conversation_id })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.user_id, ctx.user.id));

    if (participantRows.length === 0) return [];

    const convIds = participantRows.map((r) => r.conversation_id);
    const rows = await db.select().from(conversations)
      .where(inArray(conversations.id, convIds))
      .orderBy(desc(conversations.updated_at));

    // Clinical roles only see threads for patients they currently reach.
    if (!isClinicalRole(ctx.user.role)) return rows;
    const accessible = new Set(
      await filterReachablePatientIds(
        ctx.user,
        [...new Set(rows.map((r) => r.patient_id as string))],
        PatientAccess.messaging,
        ctx.clientIp,
      ),
    );
    return rows.filter((r) => accessible.has(r.patient_id as string));
  }),

  getConversation: protectedProcedure
    .input(z.object({ conversationId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertMessagingReadAccess(ctx.user, input.conversationId, ctx.clientIp);

      const db = getDb();
      const [conversation] = await db.select().from(conversations)
        .where(eq(conversations.id, input.conversationId));

      const participants = await db.select().from(conversationParticipants)
        .where(eq(conversationParticipants.conversation_id, input.conversationId));

      return { ...conversation, participants };
    }),

  createConversation: protectedProcedure
    .input(z.object({
      patientId: z.string(),
      subject: z.string(),
      participantIds: z.array(z.string()),
    }))
    .mutation(async ({ ctx, input }) => {
      // HIPAA write-side block: caregivers read messages but never initiate
      // conversations on behalf of the patient. See module jsdoc.
      if (ctx.user.role === "family_caregiver") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Family caregivers cannot create conversations on behalf of a patient",
        });
      }

      const { user, db } = ctx;
      const patientInitiated = user.role === "patient";
      if (!patientInitiated && !CLINICIAN_ROLES.has(user.role)) {
        denyConversationCreation();
      }

      const participantIds = [...new Set([user.id, ...input.participantIds])];
      if (participantIds.length < 2) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Select a recipient" });
      }

      return db.transaction(async (tx) => {
        // Hold the eligibility rows until the conversation and its participants are saved.
        const participants = await tx
          .select({ id: users.id, role: users.role, patientId: users.patient_id })
          .from(users)
          .where(and(inArray(users.id, participantIds), eq(users.is_active, true)))
          .for("share");
        const creator = participants.find((participant) => participant.id === user.id);
        if (creator?.role !== user.role || participants.length !== participantIds.length) {
          denyConversationCreation();
        }

        const clinicianIds: string[] = [];
        for (const participant of participants) {
          if (CLINICIAN_ROLES.has(participant.role)) {
            clinicianIds.push(participant.id);
          } else if (
            participant.role !== "patient" ||
            participant.patientId !== input.patientId ||
            (patientInitiated && participant.id !== user.id)
          ) {
            denyConversationCreation();
          }
        }

        if (patientInitiated) {
          const roster = await tx
            .select({ id: careTeamMembers.provider_id })
            .from(careTeamMembers)
            .where(and(
              eq(careTeamMembers.patient_id, input.patientId),
              inArray(careTeamMembers.provider_id, clinicianIds),
              eq(careTeamMembers.is_active, true),
            ))
            .for("share");
          if (roster.length !== clinicianIds.length) denyConversationCreation();
        }

        const assignments = await tx
          .select({ id: careTeamAssignments.user_id })
          .from(careTeamAssignments)
          .innerJoin(patients, eq(careTeamAssignments.patient_id, patients.id))
          .where(and(
            eq(careTeamAssignments.patient_id, input.patientId),
            inArray(careTeamAssignments.user_id, clinicianIds),
            isNull(careTeamAssignments.removed_at),
          ))
          .for("share");
        if (assignments.length !== clinicianIds.length) denyConversationCreation();

        const now = new Date().toISOString();
        const conversationId = crypto.randomUUID();
        await tx.insert(conversations).values({
          id: conversationId,
          patient_id: input.patientId,
          subject: input.subject,
          status: "open",
          created_by: user.id,
          created_at: now,
          updated_at: now,
        });
        await tx.insert(conversationParticipants).values(
          participants.map((participant) => ({
            id: crypto.randomUUID(),
            conversation_id: conversationId,
            user_id: participant.id,
            role: participant.role === "patient" ? "patient" : "provider",
            joined_at: now,
          })),
        );

        return { id: conversationId };
      });
    }),

  listMessages: protectedProcedure
    .input(z.object({
      conversationId: z.string(),
      limit: z.number().optional().default(50),
    }))
    .query(async ({ ctx, input }) => {
      await assertMessagingReadAccess(ctx.user, input.conversationId, ctx.clientIp);

      const db = getDb();
      return db.select().from(messages)
        .where(eq(messages.conversation_id, input.conversationId))
        .orderBy(desc(messages.created_at))
        .limit(input.limit);
    }),

  sendMessage: protectedProcedure
    .input(z.object({
      conversationId: z.string(),
      body: z.string().min(1),
      messageType: z.enum(["text", "refill_request", "appointment_request"]).optional().default("text"),
    }))
    .mutation(async ({ ctx, input }) => {
      // HIPAA write-side block: caregivers are read-only for messaging even
      // when their scope grants `view_and_message`. Authorship provenance
      // matters clinically — the patient is the first-person reporter and
      // the UI surfaces the sender identity as such. See module jsdoc.
      if (ctx.user.role === "family_caregiver") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Family caregivers cannot send messages on behalf of a patient",
        });
      }

      await assertMessagingReadAccess(ctx.user, input.conversationId, ctx.clientIp);

      const db = getDb();
      const now = new Date().toISOString();
      const messageId = crypto.randomUUID();

      await db.insert(messages).values({
        id: messageId,
        conversation_id: input.conversationId,
        sender_id: ctx.user.id,
        body: input.body,
        message_type: input.messageType,
        read_by: [ctx.user.id],
        created_at: now,
      });

      await db.update(conversations)
        .set({ updated_at: now })
        .where(eq(conversations.id, input.conversationId));

      // Emit event for AI oversight if sender is a patient
      if (ctx.user.role === "patient") {
        const [conversation] = await db.select().from(conversations)
          .where(eq(conversations.id, input.conversationId));

        if (conversation) {
          await clinicalEventsQueue.add("message.received", {
            id: crypto.randomUUID(),
            type: "message.received",
            patient_id: conversation.patient_id,
            data: {
              message_id: messageId,
              conversation_id: input.conversationId,
              sender_role: "patient",
              message_type: input.messageType,
            },
            timestamp: now,
          });
        }
      }

      return { id: messageId };
    }),

  markRead: protectedProcedure
    .input(z.object({ messageId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [message] = await db.select().from(messages)
        .where(eq(messages.id, input.messageId));

      if (!message) return { success: false };

      // Verify access via conversation — caregivers go through the scope
      // path, everyone else through the existing participant path.
      await assertMessagingReadAccess(ctx.user, message.conversation_id, ctx.clientIp);

      const readBy = (message.read_by ?? []) as string[];
      if (!readBy.includes(ctx.user.id)) {
        readBy.push(ctx.user.id);
        await db.update(messages)
          .set({ read_by: readBy })
          .where(eq(messages.id, input.messageId));
      }

      return { success: true };
    }),
});
