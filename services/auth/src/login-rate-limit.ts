/**
 * Per-account counter of failed sign-ins.
 *
 * - 10 failed attempts per 15-minute window, keyed on a SHA-256 of the
 *   normalized (trimmed, lower-cased) email so the raw address is never
 *   stored in Redis.
 * - The count is atomic (INCR + EXPIRE on the first increment).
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
    .update(email.trim().toLowerCase())
    .digest("hex");
  return `${KEY_PREFIX}${digest}`;
}

/** True when the email has already used up its failed-attempt budget. */
export async function isLoginLocked(email: string): Promise<boolean> {
  const raw = await getRedis().get(loginKey(email));
  return raw !== null && Number(raw) >= LOGIN_MAX_FAILED_ATTEMPTS;
}

/** Atomically count one failed sign-in for the email. */
export async function recordFailedLogin(email: string): Promise<void> {
  await incrementWindowCounter(
    loginKey(email),
    LOGIN_MAX_FAILED_ATTEMPTS,
    LOGIN_WINDOW_SECONDS,
  );
}

/** Clear the failed-sign-in count after a successful password check. */
export async function clearFailedLogins(email: string): Promise<void> {
  await getRedis().del(loginKey(email));
}
