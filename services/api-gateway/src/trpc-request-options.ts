import { requestTargetsProcedure } from "./middleware/trpc-procedure.js";

/**
 * Request-handling options shared by the gateway's tRPC plugin registration.
 *
 * One procedure per HTTP request: the per-route request limits count
 * requests, so a request that runs several procedures is refused.
 */
export const trpcRequestOptions = {
  allowBatching: false,
} as const;

/** Procedures that get the stricter per-IP request limit. */
export const STRICT_LIMIT_PROCEDURES = [
  "auth.login",
  "auth.refreshSession",
] as const;

/**
 * Per-IP requests/minute for a request URL: the stricter limit applies when
 * any procedure the request names is in STRICT_LIMIT_PROCEDURES.
 */
export function globalRequestLimit(
  url: string | undefined,
  isDev: boolean,
): number {
  if (requestTargetsProcedure(url, STRICT_LIMIT_PROCEDURES)) {
    return isDev ? 60 : 5;
  }
  return 100;
}
