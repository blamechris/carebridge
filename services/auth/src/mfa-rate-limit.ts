/**
 * Redis-backed rate limiter for MFA verification attempts.
 * Prevents brute-force attacks on TOTP codes and recovery codes.
 *
 * - Max 5 code-entry attempts per 15-minute window, per user account
 * - Attempts are counted atomically (INCR + EXPIRE on the first increment)
 * - After 5 attempts, locked out for 15 minutes from the first attempt
 * - Successful verification clears the attempt history
 *
 * State is stored in Redis so it survives process restarts and is
 * consistent across multiple service replicas.
 */

import Redis from "ioredis";
import { getRedisConnection } from "@carebridge/redis-config";

const MFA_MAX_ATTEMPTS = 5;
const MFA_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MFA_WINDOW_SECONDS = Math.ceil(MFA_WINDOW_MS / 1000);

const KEY_PREFIX = "mfa:rate:";

let _redis: Redis | null = null;

export function getRedis(): Redis {
  if (!_redis) {
    const opts = getRedisConnection();
    _redis = new Redis({
      host: opts.host,
      port: opts.port,
      password: opts.password,
      tls: opts.tls,
      lazyConnect: true,
      maxRetriesPerRequest: 3,
    });
  }
  return _redis;
}

/**
 * Atomically count one code-entry attempt for the given key (a user id) and
 * decide whether it is within the limit. The attempt is counted before the
 * code is checked, so concurrent attempts cannot all pass a stale check.
 * Returns { allowed: true } for attempts 1..MFA_MAX_ATTEMPTS, or
 * { allowed: false, retryAfterMs } once the budget for the window is used.
 */
export async function consumeMFAAttempt(key: string): Promise<{
  allowed: boolean;
  retryAfterMs?: number;
}> {
  return incrementWindowCounter(
    `${KEY_PREFIX}${key}`,
    MFA_MAX_ATTEMPTS,
    MFA_WINDOW_SECONDS,
  );
}

/**
 * Atomically increment a fixed-window counter and report whether the count is
 * still within `max`. The window starts at the first increment.
 */
export async function incrementWindowCounter(
  redisKey: string,
  max: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; retryAfterMs?: number }> {
  const redis = getRedis();
  const count = await redis.incr(redisKey);
  if (count === 1) {
    await redis.expire(redisKey, windowSeconds);
  }
  if (count <= max) {
    return { allowed: true };
  }
  const ttl = await redis.ttl(redisKey);
  if (ttl < 0) {
    // Counter without an expiry (interrupted between INCR and EXPIRE): repair.
    await redis.expire(redisKey, windowSeconds);
  }
  const retryAfterMs = (ttl > 0 ? ttl : windowSeconds) * 1000;
  return { allowed: false, retryAfterMs };
}

/**
 * Clear MFA attempt history on successful verification.
 */
export async function clearMFAAttempts(key: string): Promise<void> {
  const redis = getRedis();
  await redis.del(`${KEY_PREFIX}${key}`);
}

/**
 * Exposed for testing: reset all rate-limit state.
 */
export async function _resetAllAttempts(): Promise<void> {
  const redis = getRedis();
  const keys = await redis.keys(`${KEY_PREFIX}*`);
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

export { MFA_MAX_ATTEMPTS, MFA_WINDOW_MS };
