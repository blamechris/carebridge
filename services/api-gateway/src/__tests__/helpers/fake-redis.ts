import { vi } from "vitest";

/**
 * In-memory stand-in for the Redis commands the request limiters use,
 * including the fixed-window command used by the per-IP rate limiter.
 */
export function createFakeRedis() {
  const counts = new Map<string, number>();
  const bump = (key: string) => {
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next;
  };
  return {
    _counts: counts,
    incr: vi.fn(async (key: string) => bump(key)),
    expire: vi.fn(async () => 1),
    ttl: vi.fn(async () => 45),
    rateLimit: vi.fn(
      (
        key: string,
        windowMs: number,
        _max: number,
        _continueExceeding: boolean,
        _exponentialBackoff: boolean,
        cb: (err: Error | null, result?: [number, number]) => void,
      ) => cb(null, [bump(key), windowMs]),
    ),
  };
}

export type FakeRedis = ReturnType<typeof createFakeRedis>;
