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

let subscriber: Redis | null = null;
const listeners = new Map<string, Set<Listener>>();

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

  sub.psubscribe(`${CHANNEL_PREFIX}*`).catch((err: Error) => {
    console.error(`[sse] Failed to subscribe to notifications: ${err.message}`);
  });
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

/** Close the shared subscriber and drop all listeners. */
export async function closeNotificationHub(): Promise<void> {
  const sub = subscriber;
  subscriber = null;
  listeners.clear();
  if (!sub) return;
  try {
    await sub.quit();
  } catch {
    sub.disconnect();
  }
}
