/**
 * Resolve which tRPC procedure name(s) a request addresses.
 *
 * Reads what the router resolved rather than the raw URL: the tRPC fastify
 * adapter registers `/trpc/:path`, fastify percent-decodes the `:path`
 * parameter, and the tRPC handler decodes it once more before splitting it on
 * commas. Per-route limits use the same steps so every spelling of a request
 * that reaches a procedure is limited under that procedure's name.
 *
 * The route parameters are populated before `onRequest` hooks run, so this
 * works from any hook stage and inside rate-limit callbacks.
 */

import type { FastifyRequest } from "fastify";

export const TRPC_ROUTE_URL = "/trpc/:path";

type RoutedRequest = Pick<FastifyRequest, "routeOptions" | "params">;

/** Returns the procedure names the request addresses, or [] if it is not a tRPC call. */
export function resolveTrpcProcedures(req: RoutedRequest): string[] {
  if (req.routeOptions?.url !== TRPC_ROUTE_URL) return [];
  const raw = (req.params as { path?: unknown } | undefined)?.path;
  if (typeof raw !== "string") return [];
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return [];
  }
  return name.split(",");
}

/** True when any procedure the request addresses is in `names`. */
export function requestTargetsProcedure(
  req: RoutedRequest,
  names: readonly string[],
): boolean {
  return resolveTrpcProcedures(req).some((p) => names.includes(p));
}
