/**
 * Flag CRUD service.
 *
 * Handles creation, acknowledgment, resolution, and dismissal of clinical flags.
 * Every flag state transition is a permanent record — flags are never deleted,
 * only moved through their lifecycle.
 */

import { eq, and, or, gte, inArray, sql } from "drizzle-orm";
import { getDb } from "@carebridge/db-schema";
import { clinicalFlags } from "@carebridge/db-schema";
import type { ClinicalFlag, FlagStatus } from "@carebridge/shared-types";
import {
  recordFlagCreated,
  recordFlagDismissed,
  recordFlagResolved,
} from "./shadow-metrics.js";
import { emitNotificationEvent } from "@carebridge/notifications";
import {
  enqueueEpicFlagPushCreate,
  enqueueEpicFlagPushUpdate,
} from "@carebridge/epic-connector";

// 24 hours in milliseconds — window for LLM flag deduplication
const LLM_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Create a new clinical flag.
 *
 * Before inserting, checks for an existing open flag that would be a duplicate:
 *  - Rule-based flags: dedup on (patient_id, rule_id, status='open')
 *  - LLM flags (no rule_id): dedup on (patient_id, category, severity, status='open')
 *    within the last 24 hours to avoid suppressing genuinely new findings.
 *
 * Returns the existing flag if a duplicate is found, otherwise inserts and returns the new one.
 */
export async function createFlag(
  flag: Omit<ClinicalFlag, "id" | "created_at">,
): Promise<ClinicalFlag> {
  const db = getDb();

  // Idempotency check — replay safety.
  //
  // The existing (patient, rule_id) and (patient, category, severity) dedup
  // only fires when the prior flag is still `status='open'`. If a previously
  // resolved/acknowledged flag's trigger event is replayed (outbox reconciler,
  // BullMQ retry, manual requeue), the partial-unique indexes won't match and
  // a duplicate flag for the same clinical event is created.
  //
  // Guard against that here by refusing to create a flag when any *existing*
  // flag (regardless of status) already records one of the incoming
  // trigger_event_ids. jsonb `@>` checks containment per event id; OR across
  // them so the check is correct even when a flag cites multiple events.
  if (flag.trigger_event_ids && flag.trigger_event_ids.length > 0) {
    const eventIdMatchers = flag.trigger_event_ids.map(
      (id) =>
        sql`${clinicalFlags.trigger_event_ids} @> ${JSON.stringify([id])}::jsonb`,
    );

    const byEventId = await db
      .select()
      .from(clinicalFlags)
      .where(
        and(
          eq(clinicalFlags.patient_id, flag.patient_id),
          or(...eventIdMatchers),
        ),
      )
      .limit(1);

    if (byEventId.length > 0) {
      return byEventId[0] as unknown as ClinicalFlag;
    }
  }

  // Check for existing open duplicate before inserting
  if (flag.rule_id) {
    // Rule-based flag: exact match on (patient_id, rule_id, status='open')
    const existing = await db
      .select()
      .from(clinicalFlags)
      .where(
        and(
          eq(clinicalFlags.patient_id, flag.patient_id),
          eq(clinicalFlags.rule_id, flag.rule_id),
          eq(clinicalFlags.status, "open"),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      return existing[0] as unknown as ClinicalFlag;
    }
  } else {
    // LLM-generated flag: dedup on (patient_id, category, severity, status='open')
    // within the last 24 hours
    const windowStart = new Date(Date.now() - LLM_DEDUP_WINDOW_MS).toISOString();

    const existing = await db
      .select()
      .from(clinicalFlags)
      .where(
        and(
          eq(clinicalFlags.patient_id, flag.patient_id),
          eq(clinicalFlags.category, flag.category),
          eq(clinicalFlags.severity, flag.severity),
          eq(clinicalFlags.status, "open"),
          gte(clinicalFlags.created_at, windowStart),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      return existing[0] as unknown as ClinicalFlag;
    }
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  const requiresHumanReview =
    flag.requires_human_review ?? flag.source === "ai-review";

  const record = {
    id,
    ...flag,
    requires_human_review: requiresHumanReview,
    created_at: now,
  };

  // Use ON CONFLICT DO NOTHING to handle the race condition where a
  // concurrent worker inserts a duplicate between our SELECT and INSERT.
  // The unique partial indexes (idx_flags_open_rule_dedup and
  // idx_flags_open_llm_dedup) enforce dedup at the DB level.
  const inserted = await db
    .insert(clinicalFlags)
    .values(record)
    .onConflictDoNothing()
    .returning();

  // If the insert was suppressed by the unique constraint, fetch and
  // return the existing flag that won the race.
  if (inserted.length === 0) {
    if (flag.rule_id) {
      const existing = await db
        .select()
        .from(clinicalFlags)
        .where(
          and(
            eq(clinicalFlags.patient_id, flag.patient_id),
            eq(clinicalFlags.rule_id, flag.rule_id),
            eq(clinicalFlags.status, "open"),
          ),
        )
        .limit(1);
      return existing[0] as unknown as ClinicalFlag;
    } else {
      const existing = await db
        .select()
        .from(clinicalFlags)
        .where(
          and(
            eq(clinicalFlags.patient_id, flag.patient_id),
            eq(clinicalFlags.category, flag.category),
            eq(clinicalFlags.severity, flag.severity),
            eq(clinicalFlags.status, "open"),
          ),
        )
        .limit(1);
      return existing[0] as unknown as ClinicalFlag;
    }
  }

  recordFlagCreated({ rule_id: flag.rule_id, source: flag.source });

  // Emit notification event for the new flag.
  // Always emit — the dispatch worker handles specialty filtering and
  // falls back to notifying all care team members when notify_specialties
  // is empty/undefined.
  await emitNotificationEvent({
    flag_id: id,
    patient_id: flag.patient_id,
    severity: flag.severity,
    category: flag.category,
    summary: flag.summary,
    suggested_action: flag.suggested_action,
    notify_specialties: flag.notify_specialties ?? [],
    source: flag.source,
    created_at: now,
  });

  // Push to Epic as a FHIR Flag resource (#393). The enqueue is a
  // no-op when EPIC_CLIENT_ID isn't configured, so this is safe to
  // call unconditionally — local dev without Epic creds just skips it.
  await enqueueEpicFlagPushCreate(id);

  return record as ClinicalFlag;
}

/**
 * Acknowledge a flag — clinician has seen it.
 */
export async function acknowledgeFlag(
  flagId: string,
  userId: string,
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();

  await db
    .update(clinicalFlags)
    .set({
      status: "acknowledged",
      acknowledged_by: userId,
      acknowledged_at: now,
    })
    .where(eq(clinicalFlags.id, flagId));

  await enqueueEpicFlagPushUpdate(flagId);
}

/**
 * Resolve a flag — clinician has addressed the concern.
 */
export async function resolveFlag(
  flagId: string,
  userId: string,
  note: string,
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();

  const rows = await db
    .update(clinicalFlags)
    .set({
      status: "resolved",
      resolved_by: userId,
      resolved_at: now,
      resolution_note: note,
    })
    .where(eq(clinicalFlags.id, flagId))
    .returning({ rule_id: clinicalFlags.rule_id, source: clinicalFlags.source });

  recordFlagResolved({
    rule_id: rows[0]?.rule_id ?? undefined,
    source: rows[0]?.source as ClinicalFlag["source"] | undefined,
  });

  await enqueueEpicFlagPushUpdate(flagId);
}

/**
 * Dismiss a flag — clinician has reviewed and determined it is not actionable.
 */
export async function dismissFlag(
  flagId: string,
  userId: string,
  reason: string,
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();

  const rows = await db
    .update(clinicalFlags)
    .set({
      status: "dismissed",
      dismissed_by: userId,
      dismissed_at: now,
      dismiss_reason: reason,
    })
    .where(eq(clinicalFlags.id, flagId))
    .returning({ rule_id: clinicalFlags.rule_id, source: clinicalFlags.source });

  recordFlagDismissed({
    rule_id: rows[0]?.rule_id ?? undefined,
    source: rows[0]?.source as ClinicalFlag["source"] | undefined,
  });

  await enqueueEpicFlagPushUpdate(flagId);
}

/**
 * Get a single flag by its id.
 *
 * Used by the gateway RBAC wrapper to look up a flag's patient_id before
 * enforcing patient access on mutations that accept only a flagId
 * (acknowledge / resolve / dismiss).
 */
export async function getFlagById(
  flagId: string,
): Promise<ClinicalFlag | null> {
  const db = getDb();
  const rows = await db
    .select()
    .from(clinicalFlags)
    .where(eq(clinicalFlags.id, flagId))
    .limit(1);
  return (rows[0] ?? null) as ClinicalFlag | null;
}

/**
 * Get flags for a patient, optionally filtered by status.
 */
export async function getFlagsByPatient(
  patientId: string,
  status?: FlagStatus,
): Promise<ClinicalFlag[]> {
  const db = getDb();

  const conditions = status
    ? and(
        eq(clinicalFlags.patient_id, patientId),
        eq(clinicalFlags.status, status),
      )
    : eq(clinicalFlags.patient_id, patientId);

  const rows = await db
    .select()
    .from(clinicalFlags)
    .where(conditions);

  return rows as unknown as ClinicalFlag[];
}

/**
 * Get all open flags across all patients (for the clinician inbox).
 */
export async function getAllOpenFlags(): Promise<ClinicalFlag[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(clinicalFlags)
    .where(eq(clinicalFlags.status, "open"));
  return rows as unknown as ClinicalFlag[];
}

/**
 * Get open flags for a given set of patients (the inbox of a clinician who
 * is assigned to those patients). An empty set returns no flags.
 */
export async function getOpenFlagsForPatients(
  patientIds: readonly string[],
): Promise<ClinicalFlag[]> {
  if (patientIds.length === 0) return [];
  const db = getDb();
  const rows = await db
    .select()
    .from(clinicalFlags)
    .where(
      and(
        eq(clinicalFlags.status, "open"),
        inArray(clinicalFlags.patient_id, [...patientIds]),
      ),
    );
  return rows as unknown as ClinicalFlag[];
}

/**
 * Get count of open flags for a patient.
 */
export async function getOpenFlagCount(patientId: string): Promise<number> {
  const db = getDb();

  const result = await db
    .select({ count: sql<number>`count(*)` })
    .from(clinicalFlags)
    .where(
      and(
        eq(clinicalFlags.patient_id, patientId),
        eq(clinicalFlags.status, "open"),
      ),
    );

  return Number(result[0]?.count ?? 0);
}
