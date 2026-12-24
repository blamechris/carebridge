/**
 * Server-Sent Events endpoint for real-time notification delivery.
 *
 * Clients connect to GET /notifications/stream with their session cookie or
 * Authorization header. The connection stays open and pushes new
 * notifications as they arrive via Redis Pub/Sub.
 *
 * Flow:
 * 1. Client connects → auth validated → listener registered on the shared
 *    per-process subscriber (see ../notifications/stream-hub.ts)
 * 2. Notification dispatch worker publishes to Redis channel "notifications:{userId}"
 * 3. This SSE handler forwards the message to the connected client
 * 4. Every heartbeat re-checks the session; when it is no longer valid, or
 *    the check fails or times out twice in a row, the stream sends
 *    `event: session-ended` and closes
 * 5. The session's hard deadline is read once at connect and ends the stream
 *    at that moment regardless of re-checks
 *
 * A stream is tied to the session id it was opened under. After
 * `auth.refreshSession` (which gives the session a new id) the stream ends
 * with `session-ended` at its next heartbeat, and the client opens a new
 * stream with its new session.
 *
 * At most MAX_STREAMS_PER_USER streams may be open per user per process; an
 * additional stream is refused with 429. On shutdown the streams are ended in
 * `preClose`, before the server waits for connections to drain.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  addNotificationListener,
  closeNotificationHub,
} from "../notifications/stream-hub.js";
import {
  getSessionDeadline,
  isDevAuthEnabled,
  isSessionStillValid,
} from "../middleware/session-validity.js";

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const SESSION_CHECK_TIMEOUT_MS = 10_000;
export const MAX_CONSECUTIVE_CHECK_FAILURES = 2;
const KEEP_ALIVE_PROBE_MS = 30_000;

type CheckResult = "valid" | "invalid" | "failed";

async function checkSession(
  sessionId: string,
  userId: string,
): Promise<CheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const valid = await Promise.race([
      isSessionStillValid(sessionId, userId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("session check timed out")),
          SESSION_CHECK_TIMEOUT_MS,
        );
      }),
    ]);
    return valid ? "valid" : "invalid";
  } catch (err) {
    console.error(`[sse] session re-check failed: ${(err as Error).message}`);
    return "failed";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerNotificationSSE(server: FastifyInstance): void {
  // Closers for every open stream, used on server shutdown.
  const openStreams = new Set<() => void>();

  // Set once shutdown starts, so a request still being set up opens nothing.
  let shuttingDown = false;

  server.addHook("preClose", async () => {
    shuttingDown = true;
    for (const close of [...openStreams]) close();
    await closeNotificationHub();
  });

  server.get(
    "/notifications/stream",
    async (request: FastifyRequest, reply: FastifyReply) => {
      // Extract user ID from the auth context (set by authMiddleware)
      const userId = request.user?.id;

      if (!userId) {
        return reply.code(401).send({ error: "Authentication required" });
      }

      const sessionId = request.sessionId;
      const raw = reply.raw;
      let closed = false;
      let unregister: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        unregister?.();
        openStreams.delete(close);
        request.raw.off("close", cleanup);
      };

      function close(): void {
        if (closed) return;
        const alreadyEnded = raw.writableEnded || raw.destroyed;
        cleanup();
        if (!alreadyEnded) {
          try {
            raw.end();
          } catch {
            // Ignore errors from an already-closed socket.
          }
        }
      }

      const write = (chunk: string): void => {
        if (closed || raw.writableEnded || raw.destroyed) return;
        try {
          raw.write(chunk);
        } catch {
          // Socket already gone.
          close();
        }
      };

      const endSession = (): void => {
        write("event: session-ended\ndata: \n\n");
        close();
      };

      // Registered before any await so a request that ends early is noticed.
      request.raw.on("close", cleanup);

      // Dev-auth requests carry no session row and are exempt.
      const exempt = !sessionId && isDevAuthEnabled;
      let deadline: number | null = null;
      if (!exempt) {
        try {
          deadline = sessionId
            ? await getSessionDeadline(sessionId, userId)
            : null;
        } catch (err) {
          console.error(`[sse] session read failed: ${(err as Error).message}`);
          deadline = null;
        }
        if (deadline === null || deadline <= Date.now()) {
          cleanup();
          return reply.code(401).send({ error: "Authentication required" });
        }
      }

      // The request ended while the session was being read: nothing has
      // been registered yet, so there is nothing to open or release.
      if (closed) {
        await reply.hijack();
        return;
      }
      if (shuttingDown) {
        cleanup();
        return reply.code(503).send({ error: "Server is shutting down" });
      }

      unregister =
        addNotificationListener(userId, (message) => {
          write(`event: notification\ndata: ${message}\n\n`);
        }) ?? undefined;

      if (!unregister) {
        cleanup();
        return reply
          .code(429)
          .send({ error: "Too many open notification streams" });
      }

      // Heartbeat every 30s to keep the connection alive; also re-check
      // that the session behind this stream is still valid.
      let checking = false;
      let failures = 0;
      heartbeat = setInterval(() => {
        if (closed) return;
        write(`: heartbeat ${new Date().toISOString()}\n\n`);
        if (closed || exempt || checking) return;
        checking = true;
        void (async () => {
          try {
            const result = sessionId
              ? await checkSession(sessionId, userId)
              : "invalid";
            if (closed) return;
            if (result === "valid") {
              failures = 0;
            } else if (result === "invalid") {
              endSession();
            } else if (++failures >= MAX_CONSECUTIVE_CHECK_FAILURES) {
              endSession();
            }
          } finally {
            checking = false;
          }
        })();
      }, HEARTBEAT_INTERVAL_MS);

      if (deadline !== null) {
        deadlineTimer = setTimeout(
          endSession,
          Math.max(0, deadline - Date.now()),
        );
      }

      openStreams.add(close);

      // Detect dropped connections instead of holding the slot indefinitely.
      request.raw.socket?.setKeepAlive?.(true, KEEP_ALIVE_PROBE_MS);

      // The request may have ended while the stream was being set up.
      if (request.raw.destroyed || raw.destroyed || raw.writableEnded) {
        cleanup();
        await reply.hijack();
        return;
      }

      // Set SSE headers
      raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no", // Disable nginx buffering
      });

      // Send initial connection event
      write(
        `event: connected\ndata: ${JSON.stringify({ userId, timestamp: new Date().toISOString() })}\n\n`,
      );

      // Don't let Fastify close the reply — we're managing the stream
      await reply.hijack();
    },
  );
}
