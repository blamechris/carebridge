import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

// Mock ioredis with an in-memory store before importing the module
const store = vi.hoisted(
  () => new Map<string, { value: string; expiresAt: number }>(),
);

vi.mock("ioredis", async () => {
  const { createMockRedisClass } = await import("./helpers/mock-redis.js");
  return { default: createMockRedisClass(store) };
});

import {
  consumeMFAAttempt,
  clearMFAAttempts,
  _resetAllAttempts,
  MFA_MAX_ATTEMPTS,
  MFA_WINDOW_MS,
} from "../mfa-rate-limit.js";

describe("MFA rate limiter", () => {
  beforeEach(async () => {
    store.clear();
    await _resetAllAttempts();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function useUp(key: string, n: number) {
    for (let i = 0; i < n; i++) await consumeMFAAttempt(key);
  }

  it("allows up to MAX_ATTEMPTS attempts", async () => {
    for (let i = 0; i < MFA_MAX_ATTEMPTS; i++) {
      expect((await consumeMFAAttempt("user-1")).allowed).toBe(true);
    }
  });

  it("refuses the attempt after MAX_ATTEMPTS", async () => {
    await useUp("user-1", MFA_MAX_ATTEMPTS);
    const result = await consumeMFAAttempt("user-1");
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(result.retryAfterMs).toBeLessThanOrEqual(MFA_WINDOW_MS);
  });

  it("counts concurrent attempts atomically", async () => {
    const results = await Promise.all(
      Array.from({ length: MFA_MAX_ATTEMPTS + 3 }, () =>
        consumeMFAAttempt("user-1"),
      ),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(MFA_MAX_ATTEMPTS);
  });

  it("returns correct retryAfterMs", async () => {
    await useUp("user-1", MFA_MAX_ATTEMPTS);
    vi.advanceTimersByTime(5 * 60 * 1000);

    const result = await consumeMFAAttempt("user-1");
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeLessThanOrEqual(10 * 60 * 1000);
    expect(result.retryAfterMs).toBeGreaterThan(9 * 60 * 1000);
  });

  it("resets after the window expires", async () => {
    await useUp("user-1", MFA_MAX_ATTEMPTS);
    expect((await consumeMFAAttempt("user-1")).allowed).toBe(false);

    vi.advanceTimersByTime(MFA_WINDOW_MS + 1000);

    expect((await consumeMFAAttempt("user-1")).allowed).toBe(true);
  });

  it("clearMFAAttempts resets the counter for a key", async () => {
    await useUp("user-1", MFA_MAX_ATTEMPTS);
    expect((await consumeMFAAttempt("user-1")).allowed).toBe(false);

    await clearMFAAttempts("user-1");
    expect((await consumeMFAAttempt("user-1")).allowed).toBe(true);
  });

  it("tracks separate keys independently", async () => {
    await useUp("user-a", MFA_MAX_ATTEMPTS);
    expect((await consumeMFAAttempt("user-a")).allowed).toBe(false);
    expect((await consumeMFAAttempt("user-b")).allowed).toBe(true);
  });

  it("reports retryAfterMs in minutes correctly for error messages", async () => {
    await useUp("user-1", MFA_MAX_ATTEMPTS);

    const result = await consumeMFAAttempt("user-1");
    expect(result.allowed).toBe(false);

    const retryMinutes = Math.ceil((result.retryAfterMs ?? 0) / 60_000);
    expect(retryMinutes).toBe(15);
  });
});
