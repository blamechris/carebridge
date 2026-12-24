/**
 * Single Redis subscriber shared by every open notification stream in this
 * process. It pattern-subscribes to `notifications:*` once and fans messages
 * out to the in-process listeners registered for the matching user id.
 */

import Redis from "ioredis";
import { getRedisConnection } from "@carebridge/redis-config";

export const MAX_STREAMS_PER_USER = 5;

const CHANNEL_PREFIX = "notifications:";

type Listener = (message: string) => void;

const RETRY_INITIAL_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const QUIT_TIMEOUT_MS = 2_000;

let subscriber: Redis | null = null;
const listeners = new Map<string, Set<Listener>>();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = RETRY_INITIAL_MS;

function scheduleRetry(): void {
  if (retryTimer) return;
  const delay = retryDelay;
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (listeners.size === 0) {
      retryDelay = RETRY_INITIAL_MS;
      return;
    }
    ensureSubscriber();
  }, delay);
}

function subscribeTo(sub: Redis): void {
  sub.psubscribe(`${CHANNEL_PREFIX}*`).then(
    () => {
      if (subscriber === sub) retryDelay = RETRY_INITIAL_MS;
    },
    (err: Error) => {
      console.error(`[sse] Failed to subscribe to notifications: ${err.message}`);
      if (subscriber !== sub) return;
      // Drop this subscriber so the next stream creates a fresh one, and keep
      // trying for the streams that are already open.
      subscriber = null;
      try {
        sub.disconnect();
      } catch {
        // Already closed.
      }
      if (listeners.size > 0) scheduleRetry();
    },
  );
}

function ensureSubscriber(): void {
  if (subscriber) return;
  const sub = new Redis(getRedisConnection());
  subscriber = sub;

  // ioredis re-subscribes to patterns automatically after a reconnect.
  sub.on("error", (err: Error) => {
    console.error(`[sse] notification subscriber error: ${err.message}`);
  });

  sub.on("pmessage", (_pattern: string, channel: string, message: string) => {
    const userId = channel.slice(CHANNEL_PREFIX.length);
    const set = listeners.get(userId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(message);
      } catch (err) {
        console.error(`[sse] listener failed: ${(err as Error).message}`);
      }
    }
  });

  subscribeTo(sub);
}

/**
 * Register a listener for one user's notifications. Returns an unsubscribe
 * function, or null when the user already has the maximum number of open
 * streams in this process.
 */
export function addNotificationListener(
  userId: string,
  listener: Listener,
): (() => void) | null {
  let set = listeners.get(userId);
  if (set && set.size >= MAX_STREAMS_PER_USER) return null;

  ensureSubscriber();
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(listener);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const current = listeners.get(userId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(userId);
  };
}

/** Number of open listeners for a user (used by tests and diagnostics). */
export function listenerCount(userId: string): number {
  return listeners.get(userId)?.size ?? 0;
}

/**
 * Close the shared subscriber and drop all listeners. A subscriber that does
 * not answer `quit` within a short time is disconnected instead.
 */
export async function closeNotificationHub(): Promise<void> {
  const sub = subscriber;
  subscriber = null;
  listeners.clear();
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelay = RETRY_INITIAL_MS;
  if (!sub) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sub.quit().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, QUIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      sub.disconnect();
    } catch {
      // Already closed.
    }
  }
}
