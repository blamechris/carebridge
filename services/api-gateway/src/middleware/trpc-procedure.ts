/**
 * Resolve which tRPC procedure name(s) a request URL addresses.
 *
 * Mirrors how the tRPC fastify adapter reads the path: fastify decodes the
 * `:path` route parameter, `resolveResponse` decodes it once more and a
 * comma-separated list names several procedures. Per-route limits use this
 * instead of a raw URL prefix so every spelling of the same procedure name
 * is limited the same way.
 */

const TRPC_PREFIX = "/trpc/";

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Returns the procedure names addressed by `url`, or an empty array when the
 * URL is not a tRPC call.
 */
export function resolveTrpcProcedures(url: string | undefined): string[] {
  if (!url) return [];
  const queryIdx = url.indexOf("?");
  const path = queryIdx === -1 ? url : url.slice(0, queryIdx);
  if (!path.startsWith(TRPC_PREFIX)) return [];
  // Two decoding passes, matching the route-parameter decode followed by the
  // procedure-path decode.
  const name = safeDecode(safeDecode(path.slice(TRPC_PREFIX.length)));
  return name.split(",");
}

/** True when any procedure named by `url` is in `names`. */
export function requestTargetsProcedure(
  url: string | undefined,
  names: readonly string[],
): boolean {
  const resolved = resolveTrpcProcedures(url);
  return resolved.some((p) => names.includes(p));
}
