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
 * 4. Every heartbeat re-checks the session; when it is no longer valid the
 *    stream sends `event: session-ended` and closes
 *
 * At most MAX_STREAMS_PER_USER streams may be open per user per process.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  addNotificationListener,
  closeNotificationHub,
} from "../notifications/stream-hub.js";
import {
  isDevAuthEnabled,
  isSessionStillValid,
} from "../middleware/session-validity.js";

export const HEARTBEAT_INTERVAL_MS = 30_000;

export function registerNotificationSSE(server: FastifyInstance): void {
  // Closers for every open stream, used on server shutdown.
  const openStreams = new Set<() => void>();

  server.addHook("onClose", async () => {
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

      const write = (chunk: string): void => {
        if (closed || raw.writableEnded || raw.destroyed) return;
        try {
          raw.write(chunk);
        } catch {
          // Socket already gone; clean-up runs on the close event.
        }
      };

      const unregister = addNotificationListener(userId, (message) => {
        write(`event: notification\ndata: ${message}\n\n`);
      });

      if (!unregister) {
        return reply
          .code(429)
          .send({ error: "Too many open notification streams" });
      }

      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unregister();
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

      openStreams.add(close);
      request.raw.on("close", cleanup);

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

      // Heartbeat every 30s to keep the connection alive; also re-check
      // that the session behind this stream is still valid. Dev-auth
      // requests carry no session row and are exempt.
      const exempt = !sessionId && isDevAuthEnabled;
      let checking = false;
      heartbeat = setInterval(() => {
        if (closed) return;
        write(`: heartbeat ${new Date().toISOString()}\n\n`);
        if (exempt || checking) return;
        checking = true;
        void (async () => {
          try {
            const valid = sessionId
              ? await isSessionStillValid(sessionId, userId)
              : false;
            if (!valid && !closed) {
              write("event: session-ended\ndata: \n\n");
              close();
            }
          } catch (err) {
            // Keep the stream open; the next heartbeat re-checks.
            console.error(`[sse] session re-check failed: ${(err as Error).message}`);
          } finally {
            checking = false;
          }
        })();
      }, HEARTBEAT_INTERVAL_MS);

      // Don't let Fastify close the reply — we're managing the stream
      await reply.hijack();
    },
  );
}
