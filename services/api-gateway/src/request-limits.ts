/**
 * Request-limit wiring shared by the server and its tests.
 *
 * Registration order matters and lives here in one place:
 *   1. per-IP rate limiter (onRequest)
 *   2. family-invite acceptance limit (onRequest)
 *   3. session/user resolution (preHandler)
 *   4. per-user FHIR export and patient-read limits (preHandler, after 3 so
 *      the signed-in user is known)
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import type { AnyRouter } from "@trpc/server";
import type Redis from "ioredis";
import { requestTargetsProcedure } from "./middleware/trpc-procedure.js";
import { makeAcceptInviteRateLimitHook } from "./middleware/accept-invite-rate-limit.js";
import {
  makeFhirExportRateLimitHook,
  type FhirExportRateLimitOptions,
} from "./middleware/fhir-export-rate-limit.js";
import {
  makePatientReadRateLimitHook,
  type PatientReadRateLimitOptions,
} from "./middleware/patient-read-rate-limit.js";

/** One procedure per HTTP request: per-route limits count requests. */
export const trpcRequestOptions = {
  allowBatching: false,
} as const;

/** Procedures that share the stricter per-IP sign-in limit. */
export const STRICT_LIMIT_PROCEDURES = [
  "auth.login",
  "auth.refreshSession",
] as const;

export const GENERAL_REQUESTS_PER_MINUTE = 100;

type RoutedRequest = Pick<FastifyRequest, "routeOptions" | "params" | "ip">;

/** Per-IP requests/minute for a request. */
export function globalRequestLimit(req: RoutedRequest, isDev: boolean): number {
  if (requestTargetsProcedure(req, STRICT_LIMIT_PROCEDURES)) {
    return isDev ? 60 : 5;
  }
  return GENERAL_REQUESTS_PER_MINUTE;
}

/** Sign-in requests use their own per-IP bucket, separate from general traffic. */
export function globalRequestKey(req: RoutedRequest): string {
  return requestTargetsProcedure(req, STRICT_LIMIT_PROCEDURES)
    ? `${req.ip}:auth`
    : req.ip;
}

export interface RequestLimitDeps {
  redis: Redis;
  isDev: boolean;
  /** Resolves the signed-in user onto the request. */
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  fhirExport?: Omit<FhirExportRateLimitOptions, "redis">;
  patientRead?: Omit<PatientReadRateLimitOptions, "redis">;
  acceptInviteMax?: number;
}

export async function registerRequestLimits(
  server: FastifyInstance,
  deps: RequestLimitDeps,
): Promise<void> {
  const { redis, isDev } = deps;

  // Global per-IP limit across all endpoints; sign-in has its own tighter
  // bucket (5/min, 60 in development) so page traffic and sign-in attempts
  // do not use each other's allowance.
  await server.register(rateLimit, {
    global: true,
    max: (req, _key) => globalRequestLimit(req, isDev),
    timeWindow: "1 minute",
    redis,
    keyGenerator: (req) => globalRequestKey(req),
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
    }),
  });

  // Family invite acceptance: 10 attempts/hour/IP (100 in development).
  server.addHook(
    "onRequest",
    makeAcceptInviteRateLimitHook({
      redis,
      max: deps.acceptInviteMax ?? (isDev ? 100 : 10),
    }),
  );

  // Session/user resolution must come before the per-user limits below.
  server.addHook("preHandler", deps.auth);

  // Per-user limits: FHIR export (5/hour) and patient reads (60 or 120/min).
  server.addHook(
    "preHandler",
    makeFhirExportRateLimitHook({ redis, ...deps.fhirExport }),
  );
  server.addHook(
    "preHandler",
    makePatientReadRateLimitHook({ redis, ...deps.patientRead }),
  );
}

export async function registerTrpc(
  server: FastifyInstance,
  opts: { router: AnyRouter; createContext: (...args: never[]) => unknown },
): Promise<void> {
  await server.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: { ...trpcRequestOptions, ...opts },
  } as never);
}
