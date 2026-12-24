/**
 * GET /auth/epic/authorize — issuer allow-list, endpoint checks, roles and
 * bounded outbound requests.
 *
 * The real launch orchestrator and discovery code run here; only the
 * connection repository and logger are stubbed, and global fetch is a spy
 * so every outbound request is observable.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach, type MockInstance } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { InMemoryLaunchStateStore } from "@carebridge/epic-connector";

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

function buildServer(store?: InMemoryLaunchStateStore): FastifyInstance {
  const server = Fastify({ logger: false });
  server.addHook("preHandler", async (req) => {
    const role = req.headers["x-test-role"];
    if (typeof role === "string") {
      (req as unknown as Record<string, unknown>).user = userWithRole(role);
    }
  });
  registerEpicAuthRoutes(server, store ? { store } : {});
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
  let fetchSpy: MockInstance<typeof fetch>;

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
  let fetchSpy: MockInstance<typeof fetch>;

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

const launchState = (overrides: Record<string, unknown> = {}) => ({
  codeVerifier: "verifier",
  iss: "https://fhir.example.com/api/FHIR/R4",
  tokenUrl: "https://fhir.example.com/oauth2/token",
  authorizeUrl: "https://fhir.example.com/oauth2/authorize",
  userId: "user-1",
  postLaunchRedirect: "/patients/abc",
  createdAt: new Date().toISOString(),
  ...overrides,
});

const tokenResponse = () =>
  new Response(
    JSON.stringify({
      access_token: "access",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid",
      refresh_token: "refresh",
      patient: "epic-patient-1",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

const callback = (server: FastifyInstance, state: string) =>
  server.inject({
    method: "GET",
    url: `/auth/epic/callback?state=${encodeURIComponent(state)}&code=abc`,
    headers: { "x-test-role": "physician" },
  });

describe("GET /auth/epic/callback", () => {
  let server: FastifyInstance;
  let store: InMemoryLaunchStateStore;
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(async () => {
    store = new InMemoryLaunchStateStore();
    server = buildServer(store);
    await server.ready();
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(async () => {
    fetchSpy.mockRestore();
    delete process.env.EPIC_ALLOWED_ISSUERS;
    delete process.env.EPIC_ALLOWED_ENDPOINT_ORIGINS;
    await server.close();
  });

  it("answers 400 epic_callback_failed for an unknown state", async () => {
    const res = await callback(server, "never-issued");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("epic_callback_failed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers the generic 502 and sends no token request when the stored issuer is no longer configured", async () => {
    await store.set("s1", launchState({ iss: "https://retired.example.org/R4" }), 60);
    const res = await callback(server, "s1");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Epic launch failed" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers the generic 502 without upstream text when the token request fails", async () => {
    await store.set("s2", launchState(), 60);
    fetchSpy.mockResolvedValue(new Response("upstream says: invalid_grant detail", { status: 400 }));
    const res = await callback(server, "s2");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Epic launch failed" });
    expect(res.body).not.toContain("invalid_grant");
  });

  it("completes a launch whose token endpoint is on a separately configured origin", async () => {
    process.env.EPIC_ALLOWED_ENDPOINT_ORIGINS = "https://auth.example.net";
    await store.set(
      "s3",
      launchState({ tokenUrl: "https://auth.example.net/oauth2/token" }),
      60,
    );
    fetchSpy.mockResolvedValue(tokenResponse());
    const res = await callback(server, "s3");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("/patients/abc");
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://auth.example.net/oauth2/token");
  });

  it("refuses a stored token endpoint on an origin that is not configured", async () => {
    await store.set(
      "s4",
      launchState({ tokenUrl: "https://auth.example.net/oauth2/token" }),
      60,
    );
    const res = await callback(server, "s4");
    expect(res.statusCode).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("GET /auth/epic/authorize — issuer spelling", () => {
  let server: FastifyInstance;
  let fetchSpy: MockInstance<typeof fetch>;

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

  it("fetches discovery and sets aud from the normalised issuer", async () => {
    fetchSpy.mockResolvedValue(discoveryResponse());
    const res = await authorize(server, "https://FHIR.Example.com/api/FHIR/R4/");
    expect(res.statusCode).toBe(302);
    expect(fetchSpy.mock.calls[0]![0]).toBe(
      "https://fhir.example.com/api/FHIR/R4/.well-known/smart-configuration",
    );
    expect(new URL(res.headers.location as string).searchParams.get("aud")).toBe(
      "https://fhir.example.com/api/FHIR/R4",
    );
  });

  it.each(["?", "#", " "])("answers 400 and sends no request for an issuer ending in %j", async (tail) => {
    const res = await authorize(server, `${ISS}${tail}`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Unsupported issuer" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
