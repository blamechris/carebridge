/**
 * GET /auth/epic/authorize — issuer allow-list, endpoint checks, roles and
 * bounded outbound requests.
 *
 * The real launch orchestrator and discovery code run here; only the
 * connection repository and logger are stubbed, and global fetch is a spy
 * so every outbound request is observable.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("../../../epic-connector/src/app-launch/connection-repo.js", () => ({
  upsertEpicConnection: vi.fn(),
  getConnectionsForUser: vi.fn(),
  getConnection: vi.fn(),
  deleteConnection: vi.fn(),
}));

vi.mock("@carebridge/epic-connector", async (importOriginal) => {
  // Real launch and issuer code; only the connection repository is stubbed.
  return await importOriginal<typeof import("@carebridge/epic-connector")>();
});

vi.mock("@carebridge/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const ISS = "https://fhir.example.com/api/FHIR/R4/";
process.env.EPIC_CLIENT_ID = "test-client-id";
process.env.EPIC_APP_LAUNCH_REDIRECT_URI = "https://app.carebridge.test/auth/epic/callback";
process.env.EPIC_FHIR_BASE_URL = ISS;
process.env.NODE_ENV = "test";

const { registerEpicAuthRoutes } = await import("../routes/epic-auth.js");

function userWithRole(role: string) {
  return { id: "user-1", email: "u@carebridge.dev", name: "U", role, is_active: true };
}

function buildServer(): FastifyInstance {
  const server = Fastify({ logger: false });
  server.addHook("preHandler", async (req) => {
    const role = req.headers["x-test-role"];
    if (typeof role === "string") {
      (req as unknown as Record<string, unknown>).user = userWithRole(role);
    }
  });
  registerEpicAuthRoutes(server);
  return server;
}

function discoveryResponse(extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      token_endpoint: "https://fhir.example.com/oauth2/token",
      authorization_endpoint: "https://fhir.example.com/oauth2/authorize",
      ...extra,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const authorize = (server: FastifyInstance, iss: string, role = "physician") =>
  server.inject({
    method: "GET",
    url: `/auth/epic/authorize?iss=${encodeURIComponent(iss)}`,
    headers: { "x-test-role": role },
  });

describe("GET /auth/epic/authorize — configured issuers", () => {
  let server: FastifyInstance;
  let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;

  beforeAll(async () => {
    server = buildServer();
    await server.ready();
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("answers 400 and makes no request for an unlisted issuer", async () => {
    const res = await authorize(server, "https://other.example.org/api/FHIR/R4/");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Unsupported issuer" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers 400 and makes no request for an http issuer", async () => {
    const res = await authorize(server, "http://fhir.example.com/api/FHIR/R4/");
    expect(res.statusCode).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("proceeds for the configured issuer", async () => {
    fetchSpy.mockResolvedValue(discoveryResponse());
    const res = await authorize(server, ISS);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toMatch(
      /^https:\/\/fhir\.example\.com\/oauth2\/authorize\?/,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("proceeds for the same issuer written with a different case and no trailing slash", async () => {
    fetchSpy.mockResolvedValue(discoveryResponse());
    const res = await authorize(server, "https://FHIR.example.com/api/FHIR/R4");
    expect(res.statusCode).toBe(302);
  });

  it("answers the generic 502 when an endpoint is on another origin", async () => {
    fetchSpy.mockResolvedValue(
      discoveryResponse({ token_endpoint: "https://elsewhere.example.org/token" }),
    );
    const res = await authorize(server, ISS);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Epic launch failed" });
  });

  it("answers the generic 502 for a redirect, an oversized body and a non-JSON body", async () => {
    const cases = [
      new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.org/" } }),
      new Response(JSON.stringify({ token_endpoint: ISS, pad: "x".repeat(70_000) }), { status: 200 }),
      new Response("<html>", { status: 200 }),
    ];
    for (const response of cases) {
      fetchSpy.mockResolvedValueOnce(response);
      const res = await authorize(server, ISS);
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual({ error: "Epic launch failed" });
    }
  });

  it("answers the generic 502 when the request times out", async () => {
    fetchSpy.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    const res = await authorize(server, ISS);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Epic launch failed" });
  });
});

describe("GET /auth/epic/authorize — roles", () => {
  let server: FastifyInstance;
  let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;

  beforeAll(async () => {
    server = buildServer();
    await server.ready();
  });
  afterAll(async () => {
    await server.close();
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async () => discoveryResponse());
  });

  it.each(["physician", "specialist", "nurse", "admin"])("admits %s", async (role) => {
    expect((await authorize(server, ISS, role)).statusCode).toBe(302);
  });

  it.each(["patient", "family_caregiver"])("refuses %s with 403 and no request", async (role) => {
    const res = await authorize(server, ISS, role);
    expect(res.statusCode).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
