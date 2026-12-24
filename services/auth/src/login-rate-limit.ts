/**
 * Per-account counter of failed sign-ins.
 *
 * - 10 failed attempts per 15-minute window, keyed on a SHA-256 of the
 *   email exactly as the account lookup receives it (no further
 *   normalization), so the raw address is never stored in Redis and two
 *   spellings that name different accounts never share a count.
 * - The count is atomic (one MULTI/EXEC with the expiry set at creation) and taken
 *   before the password check.
 * - A successful password check clears the count.
 * - The key is derived from the submitted email only, so an existing and a
 *   missing account behave identically.
 *
 * Uses the Redis client shared with the MFA limiter. When Redis is
 * unavailable the calls reject, as they do for the MFA limiter, and the
 * sign-in request fails.
 */

import crypto from "node:crypto";
import { getRedis, incrementWindowCounter } from "./mfa-rate-limit.js";

export const LOGIN_MAX_FAILED_ATTEMPTS = 10;
export const LOGIN_WINDOW_SECONDS = 15 * 60;
const KEY_PREFIX = "login:failed:";

function loginKey(email: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(email)
    .digest("hex");
  return `${KEY_PREFIX}${digest}`;
}

/**
 * Atomically count one sign-in attempt for the email and report whether it
 * is within the budget. The attempt is counted before the password is
 * checked, so attempts made at the same moment cannot all pass a stale
 * check; a successful password check clears the count, so only failed
 * attempts accumulate.
 */
export async function consumeLoginAttempt(
  email: string,
): Promise<{ allowed: boolean; retryAfterMs?: number }> {
  return incrementWindowCounter(
    loginKey(email),
    LOGIN_MAX_FAILED_ATTEMPTS,
    LOGIN_WINDOW_SECONDS,
  );
}

/** Clear the failed-sign-in count after a successful password check. */
export async function clearFailedLogins(email: string): Promise<void> {
  await getRedis().del(loginKey(email));
}
