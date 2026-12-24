import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import Redis from "ioredis";
import { appRouter } from "./router.js";
import { createContext } from "./context.js";
import { registerRequestLimits, registerTrpc } from "./request-limits.js";
import { authMiddleware } from "./middleware/auth.js";
import { auditMiddleware } from "./middleware/audit.js";
import { registerNotificationSSE } from "./routes/notifications-sse.js";
import { registerFhirRestRoutes } from "./routes/fhir-rest.js";
import { registerEpicAuthRoutes } from "./routes/epic-auth.js";
import { handleAuthMe } from "./handlers/auth-me.js";
import { redactUrlIds } from "@carebridge/phi-sanitizer";
import { startBackgroundWorkers } from "./workers.js";
import { startCareTeamInvalidationSubscriber } from "./middleware/rbac-invalidation-subscriber.js";
import { closeCareTeamInvalidationPublisher } from "./middleware/rbac.js";

const API_PORT = Number(process.env.API_PORT) || 4000;
const API_HOST = process.env.API_HOST ?? "0.0.0.0";

function createRedisClient(): Redis {
  return new Redis({
    host: process.env.REDIS_HOST ?? "localhost",
    port: Number(process.env.REDIS_PORT ?? 6379),
    ...(process.env.REDIS_PASSWORD
      ? { password: process.env.REDIS_PASSWORD }
      : {}),
    ...(process.env.REDIS_TLS === "true" ? { tls: {} } : {}),
    lazyConnect: true,
    enableOfflineQueue: false,
  });
}

function resolveCorsOrigins(): string[] {
  const isProduction = process.env.NODE_ENV === "production";
  const rawOrigin = process.env.CORS_ORIGIN;

  if (isProduction) {
    if (!rawOrigin) {
      throw new Error(
        "CORS_ORIGIN must be explicitly set in production. " +
          "Refusing to start with a wildcard origin — this would expose all PHI to any requestor.",
      );
    }
    return rawOrigin.split(",").map((o) => o.trim());
  }

  // Development: use CORS_ORIGIN if set, otherwise fall back to local dev origins
  if (rawOrigin) {
    return rawOrigin.split(",").map((o) => o.trim());
  }
  return ["http://localhost:3000", "http://localhost:3001"];
}

async function main() {
  const corsOrigins = resolveCorsOrigins();
  const redisClient = createRedisClient();
  // Eagerly connect so the rate-limiter's first command doesn't race against
  // lazy-connect and fail with "Stream isn't writeable" (enableOfflineQueue is false).
  await redisClient.connect();

  const server = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      serializers: {
        req(request) {
          return {
            method: request.method,
            url: redactUrlIds(request.url),
            hostname: request.hostname,
            remoteAddress: request.ip,
          };
        },
      },
    },
  });

  // --- Request decorators ---
  // Register custom properties so Fastify knows about them at startup and
  // TypeScript can access them without double-casting via the augmentation
  // in ./fastify.d.ts.
  server.decorateRequest("user", undefined);
  server.decorateRequest("sessionId", undefined);

  // --- Plugins ---
  // Security headers. This is a JSON API, not an HTML app, so CSP and COEP
  // are disabled — they only make sense for browser-rendered documents.
  // HSTS is only meaningful over HTTPS, so we gate it on production.
  await server.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    hsts:
      process.env.NODE_ENV === "production"
        ? { maxAge: 31536000, includeSubDomains: true }
        : false,
  });

  await server.register(cors, {
    origin: corsOrigins,
    credentials: true,
  });

  // Register @fastify/cookie so request.cookies is populated and
  // reply.setCookie is available with proper security flags.
  const cookieSecret = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && !cookieSecret) {
    throw new Error(
      "SESSION_SECRET must be set in production for signed session cookies.",
    );
  }
  await server.register(cookie, {
    secret: cookieSecret ?? "dev-insecure-cookie-secret-do-not-use-in-prod",
    parseOptions: {},
  });

  // Per-IP, accept-invite, auth and per-user limits, in that order.
  // See ./request-limits.ts.
  await registerRequestLimits(server, {
    redis: redisClient,
    isDev: process.env.NODE_ENV === "development",
    auth: authMiddleware,
  });

  // --- Hooks ---
  server.addHook("onResponse", auditMiddleware);

  // --- tRPC ---
  await registerTrpc(server, { router: appRouter, createContext });

  // --- Session cookie endpoints ---
  //
  // The tRPC auth.login procedure lives in a shared package and cannot touch
  // Fastify's reply directly, so the client calls POST /auth/session with the
  // JWT it received from auth.login and we write it into an HttpOnly cookie
  // with the proper security flags. This prevents XSS from reading the
  // session token and blocks CSRF via SameSite=strict.
  const sessionCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict" as const,
    path: "/",
  };

  server.post<{ Body: { token?: string } }>(
    "/auth/session",
    async (request, reply) => {
      const token = request.body?.token;
      if (!token || typeof token !== "string") {
        return reply.code(400).send({ error: "Missing session token" });
      }
      reply.setCookie("session", token, sessionCookieOptions);
      return { ok: true };
    },
  );

  server.post("/auth/session/clear", async (_request, reply) => {
    reply.clearCookie("session", { path: "/" });
    return { ok: true };
  });

  // Returns the authenticated user's profile as resolved by the auth
  // middleware (JWT verification + DB lookup).  Clients call this on mount
  // to validate the identity stored in localStorage and to detect stale or
  // tampered sessions before rendering any PHI.
  //
  // The handler body lives in ./handlers/auth-me.ts so it can be unit-tested
  // without bootstrapping Fastify (issue #820).
  server.get("/auth/me", (request, reply) => handleAuthMe(request, reply));

  // --- SSE notification stream ---
  registerNotificationSSE(server);

  // --- FHIR R4 REST API surface (#394) ---
  // External-facing standards-compliant endpoints under /fhir/* — exists
  // alongside the internal /trpc/* surface for EHR / HIE / third-party
  // FHIR clients (Epic, HIEs, SMART apps). Read-only on first ship.
  registerFhirRestRoutes(server);

  // --- Epic SMART App Launch (#392) ---
  // GET /auth/epic/authorize + /auth/epic/callback. The route module
  // checks EPIC_CLIENT_ID + EPIC_APP_LAUNCH_REDIRECT_URI at startup —
  // if either is unset, registration is a no-op so local dev without
  // Epic credentials keeps booting unchanged.
  registerEpicAuthRoutes(server);

  // --- Health check ---
  server.get("/health", async () => {
    return {
      status: "ok",
      timestamp: new Date().toISOString(),
      service: "api-gateway",
    };
  });

  // --- Background workers ---
  // Must run before listen() so the session cleanup worker is enforcing the
  // 15-minute idle timeout the moment the gateway starts accepting traffic.
  await startBackgroundWorkers();

  // Subscribe to care-team cache invalidation broadcasts so revocation on any
  // replica clears the local Map immediately, not after the 2 s TTL.
  const careTeamInvalidationSub = await startCareTeamInvalidationSubscriber({
    warn: (obj, msg) => server.log.warn(obj, msg),
  });
  server.addHook("onClose", async () => {
    await careTeamInvalidationSub.quit();
    await closeCareTeamInvalidationPublisher();
  });

  // --- Start ---
  await server.listen({ port: API_PORT, host: API_HOST });
  server.log.info(
    `CareBridge API Gateway listening on http://${API_HOST}:${API_PORT}`,
  );
}

main().catch((err) => {
  console.error("Failed to start API Gateway:", err);
  process.exit(1);
});
