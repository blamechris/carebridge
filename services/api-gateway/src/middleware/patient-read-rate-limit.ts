/**
 * Per-user rate limit for patient record read endpoints (issue #552).
 *
 * Prevents a logged-in user from enumerating patient data by calling
 * patients.getSummary or patients.getById in a tight loop.
 *
 * Each procedure has its own budget:
 *   - getSummary: 60 req/min/user (lower because it's a lightweight lookup)
 *   - getById:   120 req/min/user
 *
 * Uses Redis INCR with a sliding TTL per user+procedure pair. When a user
 * exceeds their budget, the hook returns 429 and emits an audit row so
 * security reviewers can spot enumeration attempts.
 */

import type { FastifyRequest, FastifyReply } from "fastify";
import type Redis from "ioredis";
import { getDb, auditLog } from "@carebridge/db-schema";
import crypto from "node:crypto";
import { resolveTrpcProcedures } from "./trpc-procedure.js";

export const PATIENT_READ_WINDOW_SECONDS = 60;
export const PATIENT_READ_KEY_PREFIX = "ratelimit:patientRead:";

export const PATIENT_READ_DEFAULTS = {
  getSummary: 60,
  getById: 120,
} as const;

/** Procedure names for the two rate-limited procedures. */
const PROCEDURE_MATCHERS: Array<{
  name: string;
  procedure: keyof typeof PATIENT_READ_DEFAULTS;
}> = [
  { name: "patients.getSummary", procedure: "getSummary" },
  { name: "patients.getById", procedure: "getById" },
];

/** Audit event shape emitted when a rate limit is exceeded. */
export interface RateLimitAuditEvent {
  userId: string;
  procedureName: string;
  ip: string;
}

export interface PatientReadRateLimitOptions {
  redis: Redis;
  /** Per-procedure maximums. Falls back to PATIENT_READ_DEFAULTS. */
  maxGetSummary?: number;
  maxGetById?: number;
  /**
   * Optional audit emitter — called when a rate limit is exceeded.
   * Defaults to inserting a row into the audit_log table via Drizzle.
   */
  onExceedance?: (event: RateLimitAuditEvent) => Promise<void>;
}

/** Default audit emitter: writes a row to the audit_log table. */
async function defaultAuditEmitter(event: RateLimitAuditEvent): Promise<void> {
  const db = getDb();
  await db.insert(auditLog).values({
    id: crypto.randomUUID(),
    user_id: event.userId,
    action: "rate_limit_exceeded",
    resource_type: "patients",
    resource_id: "",
    procedure_name: event.procedureName,
    patient_id: null,
    ip_address: event.ip,
    http_status_code: 429,
    success: false,
    error_message: "Too Many Requests",
    timestamp: new Date().toISOString(),
  });
}

/**
 * Build a Fastify `preHandler` hook that enforces per-user rate limits
 * on patients.getSummary and patients.getById.
 *
 * Runs in the preHandler phase so that authMiddleware has already
 * populated `req.user` before the rate-limit check executes.
 */
export function makePatientReadRateLimitHook(
  opts: PatientReadRateLimitOptions,
) {
  const { redis } = opts;
  const maxGetSummary = opts.maxGetSummary ?? PATIENT_READ_DEFAULTS.getSummary;
  const maxGetById = opts.maxGetById ?? PATIENT_READ_DEFAULTS.getById;
  const emitAudit = opts.onExceedance ?? defaultAuditEmitter;

  const limits: Record<string, number> = {
    getSummary: maxGetSummary,
    getById: maxGetById,
  };

  return async function patientReadRateLimit(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> {
    // Identify which procedure (if any) this request targets. When several
    // are named, the one with the lowest limit applies.
    const named = resolveTrpcProcedures(req.url);
    let procedure: string | undefined;
    for (const m of PROCEDURE_MATCHERS) {
      if (!named.includes(m.name)) continue;
      if (!procedure || limits[m.procedure]! < limits[procedure]!) {
        procedure = m.procedure;
      }
    }
    if (!procedure) return;

    // Must have an authenticated user — this hook runs as preHandler after
    // authMiddleware, so req.user should be populated. Guard defensively.
    const user = req.user;
    if (!user) return;

    const max = limits[procedure]!;
    const key = `${PATIENT_READ_KEY_PREFIX}${procedure}:${user.id}`;

    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, PATIENT_READ_WINDOW_SECONDS);
    }

    if (count > max) {
      const ttl = await redis.ttl(key);
      const retryAfter = ttl > 0 ? ttl : PATIENT_READ_WINDOW_SECONDS;

      // Emit an audit event for the exceedance so security can alert on it.
      // Fire-and-forget: don't block the 429 response on audit I/O, which
      // could otherwise let an attacker amplify DB latency via rate limiting.
      void emitAudit({
        userId: user.id,
        procedureName: `patients.${procedure}`,
        ip: req.ip,
      }).catch((err: unknown) => {
        req.log?.warn?.({ err }, "Failed to write rate-limit audit event");
      });

      reply.header("retry-after", String(retryAfter));
      return reply.code(429).send({
        error: "Too Many Requests",
        message: `Rate limit exceeded for patients.${procedure}. Try again in ${retryAfter} seconds.`,
      });
    }
  };
}
