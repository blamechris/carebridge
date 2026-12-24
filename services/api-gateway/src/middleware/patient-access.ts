/**
 * The one patient-access rule for the gateway.
 *
 * Every router and REST route that reads or writes data belonging to a
 * patient decides access here. A procedure names the rule it needs (one of
 * the `PatientAccess` builders below) and calls `enforcePatientAccess`; the
 * role semantics live in this file and nowhere else.
 *
 * Who is admitted, by role:
 *
 *  - admin: every patient, subject to the rule's `permission`.
 *  - physician / specialist / nurse: patients they hold an active care-team
 *    assignment for, or an unexpired, unrevoked emergency-access grant —
 *    subject to the rule's `permission`. Emergency grants are honoured for
 *    these three roles only.
 *  - patient: their own record, and only for rules that set `self`.
 *  - family_caregiver: a patient they hold an active family relationship
 *    with, and only for rules that name a `caregiverScope` the relationship
 *    includes. A rule with `caregiverScope: null` never admits a caregiver.
 *  - any other role: denied.
 *
 * `permission` is checked against `ROLE_PERMISSIONS` for every role, so a
 * rule that names a `write:*` permission admits only the roles that hold it.
 *
 * `filterReachablePatientIds` answers the same question for a list of
 * patients at once, for list-style reads. It records no audit row and does
 * not consume anything; a real use of a patient's record still goes through
 * `enforcePatientAccess`.
 */
import { TRPCError } from "@trpc/server";
import {
  hasPermission,
  hasScope,
  normaliseScopes,
  type Permission,
  type ScopeToken,
  type User,
  type UserRole,
} from "@carebridge/shared-types";
import {
  getDb,
  careTeamAssignments,
  familyRelationships,
  emergencyAccess,
  users,
} from "@carebridge/db-schema";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { assertCareTeamAccess } from "./rbac.js";

/** Roles that reach a patient through the care team. */
export const CLINICAL_ROLES: readonly UserRole[] = [
  "physician",
  "specialist",
  "nurse",
];

export function isClinicalRole(role: string): boolean {
  return (CLINICAL_ROLES as readonly string[]).includes(role);
}

export interface PatientAccessRule {
  /** Short name used in denial messages and tests. */
  readonly name: string;
  /** The patient may use this on their own record. */
  readonly self: boolean;
  /**
   * A linked caregiver may use this when their relationship includes this
   * scope. `null` means caregivers are never admitted.
   */
  readonly caregiverScope: ScopeToken | null;
  /**
   * Permission the caller's role must hold. Applies to every role.
   * Omitted for rules that are not tied to a single permission.
   */
  readonly permission?: Permission;
}

export const PatientAccess = {
  /**
   * Read part of the chart. Patients read their own; caregivers need
   * `scope`; clinicians need the care team.
   */
  read(scope: ScopeToken): PatientAccessRule {
    return { name: `read:${scope}`, self: true, caregiverScope: scope };
  },

  /**
   * Read the whole record in one response (FHIR export and FHIR REST).
   * No caregiver scope covers the whole record.
   */
  readFullRecord: {
    name: "read:full-record",
    self: true,
    caregiverScope: null,
  } as PatientAccessRule,

  /**
   * Read material kept for the treating team: oversight flags, review
   * jobs, sync status.
   */
  careTeamRead: {
    name: "read:care-team",
    self: false,
    caregiverScope: null,
  } as PatientAccessRule,

  /**
   * Write clinical data. Only roles holding `permission` are admitted, so
   * patients and caregivers never are.
   */
  clinicalWrite(permission: Permission): PatientAccessRule {
    return {
      name: `write:${permission}`,
      self: false,
      caregiverScope: null,
      permission,
    };
  },

  /** Book, cancel or move the patient's appointments. */
  manageAppointments: {
    name: "appointments",
    self: true,
    caregiverScope: "view_appointments",
  } as PatientAccessRule,

  /**
   * Read or post in a patient's message threads. Patients use their own;
   * caregivers may read with `view_and_message` (writes are blocked by the
   * router); clinicians need current care-team access.
   */
  messaging: {
    name: "messaging",
    self: true,
    caregiverScope: "view_and_message",
  } as PatientAccessRule,

  /** Add to the patient's own symptom journal. First-person only. */
  selfReport: {
    name: "self-report",
    self: true,
    caregiverScope: null,
  } as PatientAccessRule,

  /** Change who is on the patient's care team. Role gate is the caller's. */
  manageCareTeam: {
    name: "care-team",
    self: false,
    caregiverScope: null,
  } as PatientAccessRule,
} as const;

export type PatientAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: PatientAccessDenial; message: string };

export type PatientAccessDenial =
  | "role_not_permitted"
  | "not_own_record"
  | "no_family_relationship"
  | "caregiver_scope_missing"
  | "care_team_not_assigned";

type AccessUser = Pick<User, "id" | "role"> & { patient_id?: string | null };

/**
 * The patient record a patient-role account stands for. `patient_id` is the
 * canonical link; an account without one is matched on its own id.
 */
export function ownPatientRecordId(user: AccessUser): string {
  return user.patient_id ?? user.id;
}

/**
 * Active family relationship linking a caregiver to a patient record, with
 * its scope set. `family_relationships.patient_id` references the patient's
 * user account, while callers identify the patient by `patients.id`, so the
 * lookup joins through `users`.
 */
export async function findActiveFamilyRelationship(
  caregiverUserId: string,
  patientRecordId: string,
): Promise<{ id: string; access_scopes: ScopeToken[] | null } | null> {
  const db = getDb();
  const [row] = await db
    .select({
      id: familyRelationships.id,
      access_scopes: familyRelationships.access_scopes,
    })
    .from(familyRelationships)
    .innerJoin(users, eq(users.id, familyRelationships.patient_id))
    .where(
      and(
        eq(familyRelationships.caregiver_id, caregiverUserId),
        eq(users.patient_id, patientRecordId),
        eq(familyRelationships.status, "active"),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    access_scopes: (row.access_scopes ?? null) as ScopeToken[] | null,
  };
}

function roleNotPermittedMessage(role: string): string {
  return role === "family_caregiver"
    ? "Caregivers cannot perform this operation"
    : "Access denied: role not permitted to perform this operation";
}

/**
 * Decide whether `user` may use `rule` on `patientId`. Never throws for a
 * denial — callers choose the error surface (`enforcePatientAccess` for
 * tRPC, the REST helpers for Fastify routes).
 */
export async function checkPatientAccess(
  user: AccessUser,
  patientId: string,
  rule: PatientAccessRule,
  clientIp?: string | null,
): Promise<PatientAccessDecision> {
  if (rule.permission && !hasPermission(user as User, rule.permission)) {
    return {
      allowed: false,
      reason: "role_not_permitted",
      message: roleNotPermittedMessage(user.role),
    };
  }

  switch (user.role) {
    case "admin":
      return { allowed: true };

    case "patient": {
      if (!rule.self) {
        return {
          allowed: false,
          reason: "role_not_permitted",
          message: "Access denied: role not permitted to perform this operation",
        };
      }
      if (ownPatientRecordId(user) !== patientId) {
        return {
          allowed: false,
          reason: "not_own_record",
          message: "Access denied: patients may only access their own records",
        };
      }
      return { allowed: true };
    }

    case "family_caregiver": {
      if (rule.caregiverScope === null) {
        return {
          allowed: false,
          reason: "role_not_permitted",
          message: "Caregivers cannot perform this operation",
        };
      }
      const relationship = await findActiveFamilyRelationship(user.id, patientId);
      if (!relationship) {
        return {
          allowed: false,
          reason: "no_family_relationship",
          message:
            "Access denied: no active family relationship grants access to this patient",
        };
      }
      // A null / empty scope column is the minimum default, never "all".
      if (!hasScope(normaliseScopes(relationship.access_scopes), rule.caregiverScope)) {
        return {
          allowed: false,
          reason: "caregiver_scope_missing",
          message: `Access denied: caregiver lacks ${rule.caregiverScope} scope`,
        };
      }
      return { allowed: true };
    }

    case "physician":
    case "specialist":
    case "nurse": {
      // Care-team assignment, or an emergency-access grant. clientIp flows
      // through to the emergency_access_used audit row.
      const onTeam = await assertCareTeamAccess(user.id, patientId, clientIp);
      if (!onTeam) {
        return {
          allowed: false,
          reason: "care_team_not_assigned",
          message: "Access denied: no active care-team assignment for this patient",
        };
      }
      return { allowed: true };
    }

    default:
      return {
        allowed: false,
        reason: "role_not_permitted",
        message: "Access denied: role not permitted to perform this operation",
      };
  }
}

/**
 * tRPC form: throws `FORBIDDEN` when access is denied.
 */
export async function enforcePatientAccess(
  user: AccessUser,
  patientId: string,
  rule: PatientAccessRule,
  clientIp?: string | null,
): Promise<void> {
  const decision = await checkPatientAccess(user, patientId, rule, clientIp);
  if (!decision.allowed) {
    throw new TRPCError({ code: "FORBIDDEN", message: decision.message });
  }
}

/**
 * Role-only gate for writes that have no patient yet (creating a patient
 * record). Throws `FORBIDDEN` unless the role holds `permission`.
 */
export function enforceRolePermission(
  user: AccessUser,
  permission: Permission,
  message?: string,
): void {
  if (!hasPermission(user as User, permission)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: message ?? roleNotPermittedMessage(user.role),
    });
  }
}

/**
 * Patient records the caller reaches through an active care-team
 * assignment. Used to scope list-style reads for clinical roles.
 */
export async function listAssignedPatientIds(userId: string): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .select({ patient_id: careTeamAssignments.patient_id })
    .from(careTeamAssignments)
    .where(
      and(
        eq(careTeamAssignments.user_id, userId),
        isNull(careTeamAssignments.removed_at),
      ),
    );
  return [...new Set(rows.map((r) => r.patient_id as string))];
}

/**
 * The subset of `patientIds` the caller reaches under `rule`, for
 * list-style reads. Clinical roles are answered from two queries in total
 * (active assignments, and unexpired unrevoked emergency grants limited to
 * the candidates) and nothing is written. Every other role is decided per
 * id by `checkPatientAccess`. Order of `patientIds` is preserved.
 */
export async function filterReachablePatientIds(
  user: AccessUser,
  patientIds: string[],
  rule: PatientAccessRule,
  clientIp?: string | null,
): Promise<string[]> {
  const candidates = [...new Set(patientIds)];
  if (candidates.length === 0) return [];

  if (!isClinicalRole(user.role)) {
    const decisions = await Promise.all(
      candidates.map((id) => checkPatientAccess(user, id, rule, clientIp)),
    );
    return candidates.filter((_, i) => decisions[i].allowed);
  }

  if (rule.permission && !hasPermission(user as User, rule.permission)) {
    return [];
  }

  const assigned = new Set(await listAssignedPatientIds(user.id));
  const remaining = candidates.filter((id) => !assigned.has(id));
  const reachable = new Set(candidates.filter((id) => assigned.has(id)));

  if (remaining.length > 0) {
    const db = getDb();
    const grants = await db
      .select({ patient_id: emergencyAccess.patient_id })
      .from(emergencyAccess)
      .where(
        and(
          eq(emergencyAccess.user_id, user.id),
          inArray(emergencyAccess.patient_id, remaining),
          isNull(emergencyAccess.revoked_at),
          gt(emergencyAccess.expires_at, new Date().toISOString()),
        ),
      );
    for (const g of grants) reachable.add(g.patient_id as string);
  }

  return candidates.filter((id) => reachable.has(id));
}
