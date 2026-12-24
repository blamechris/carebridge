/**
 * In-memory stand-in for the ioredis commands the auth service uses, with
 * ioredis-shaped MULTI/EXEC results (`[err, value]` pairs).
 */

export type MockStore = Map<string, { value: string; expiresAt: number }>;

/** Set `rejectAll` to make every command fail, as an unreachable server would. */
export const mockRedisControl = { rejectAll: false };

export function createMockRedisClass(store: MockStore) {
  const live = (key: string) => {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };
  const guard = () => {
    if (mockRedisControl.rejectAll) throw new Error("redis unavailable");
  };
  const doSet = (key: string, value: string, args: unknown[]) => {
    let ttl: number | undefined;
    let nx = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "EX") ttl = Number(args[++i]);
      else if (args[i] === "NX") nx = true;
    }
    if (nx && live(key)) return null;
    store.set(key, {
      value: String(value),
      expiresAt: ttl ? Date.now() + ttl * 1000 : Infinity,
    });
    return "OK";
  };
  const doIncr = (key: string) => {
    const entry = live(key);
    const next = Number(entry?.value ?? 0) + 1;
    store.set(key, {
      value: String(next),
      expiresAt: entry?.expiresAt ?? Infinity,
    });
    return next;
  };
  const doPttl = (key: string) => {
    const entry = live(key);
    if (!entry) return -2;
    return entry.expiresAt === Infinity ? -1 : entry.expiresAt - Date.now();
  };

  return class MockRedis {
    async get(key: string) {
      guard();
      return live(key)?.value ?? null;
    }
    async set(key: string, value: string, ...args: unknown[]) {
      guard();
      return doSet(key, value, args);
    }
    async del(...keys: string[]) {
      guard();
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    }
    async incr(key: string) {
      guard();
      return doIncr(key);
    }
    async expire(key: string, seconds: number) {
      guard();
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + seconds * 1000;
      return 1;
    }
    async ttl(key: string) {
      guard();
      const ms = doPttl(key);
      return ms < 0 ? ms : Math.ceil(ms / 1000);
    }
    async pttl(key: string) {
      guard();
      return doPttl(key);
    }
    async exists(key: string) {
      guard();
      return live(key) ? 1 : 0;
    }
    async keys(pattern: string) {
      guard();
      const prefix = pattern.replace("*", "");
      return [...store.keys()].filter((k) => k.startsWith(prefix) && live(k));
    }
    multi() {
      const ops: Array<() => unknown> = [];
      const chain = {
        set: (key: string, value: string, ...args: unknown[]) => {
          ops.push(() => doSet(key, value, args));
          return chain;
        },
        incr: (key: string) => {
          ops.push(() => doIncr(key));
          return chain;
        },
        pttl: (key: string) => {
          ops.push(() => doPttl(key));
          return chain;
        },
        exec: async () => {
          guard();
          return ops.map((op) => [null, op()] as [null, unknown]);
        },
      };
      return chain;
    }
  };
}
