import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

// Mock ioredis with an in-memory store before importing the module
const store = new Map<string, { value: string; expiresAt: number }>();

vi.mock("ioredis", () => {
  class MockRedis {
    async get(key: string): Promise<string | null> {
      const entry = store.get(key);
      if (!entry) return null;
      if (Date.now() >= entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    }

    async set(key: string, value: string, _mode?: string, ttl?: number): Promise<"OK"> {
      const expiresAt = ttl ? Date.now() + ttl * 1000 : Infinity;
      store.set(key, { value, expiresAt });
      return "OK";
    }

    async del(...keys: string[]): Promise<number> {
      let deleted = 0;
      for (const key of keys) {
        if (store.delete(key)) deleted++;
      }
      return deleted;
    }

    async incr(key: string): Promise<number> {
      const entry = store.get(key);
      const live = entry && Date.now() < entry.expiresAt ? entry : undefined;
      const next = Number(live?.value ?? 0) + 1;
      store.set(key, { value: String(next), expiresAt: live?.expiresAt ?? Infinity });
      return next;
    }

    async expire(key: string, seconds: number): Promise<number> {
      const entry = store.get(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + seconds * 1000;
      return 1;
    }

    async ttl(key: string): Promise<number> {
      const entry = store.get(key);
      if (!entry || Date.now() >= entry.expiresAt) return -2;
      return entry.expiresAt === Infinity ? -1 : Math.ceil((entry.expiresAt - Date.now()) / 1000);
    }

    async exists(key: string): Promise<number> {
      const entry = store.get(key);
      if (!entry) return 0;
      if (Date.now() >= entry.expiresAt) {
        store.delete(key);
        return 0;
      }
      return 1;
    }

    async keys(pattern: string): Promise<string[]> {
      const prefix = pattern.replace("*", "");
      const now = Date.now();
      const result: string[] = [];
      for (const [k, v] of store) {
        if (k.startsWith(prefix) && now < v.expiresAt) {
          result.push(k);
        }
      }
      return result;
    }
  }

  return { default: MockRedis };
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
