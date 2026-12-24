/**
 * Unit tests for SMART configuration discovery (#389).
 */
import { describe, it, expect, vi } from "vitest";
import {
  fetchSmartConfiguration,
  smartConfigurationUrl,
} from "../capability.js";
import { loadIssuerPolicy } from "../issuer.js";

const BASE = "https://fhir.example.com/api/FHIR/R4/";
const POLICY = loadIssuerPolicy({ EPIC_FHIR_BASE_URL: BASE, NODE_ENV: "test" });

describe("smartConfigurationUrl (#389)", () => {
  it("appends /.well-known/smart-configuration to a base URL", () => {
    expect(
      smartConfigurationUrl("https://fhir.example.com/api/FHIR/R4/"),
    ).toBe("https://fhir.example.com/api/FHIR/R4/.well-known/smart-configuration");
  });

  it("normalises trailing slashes", () => {
    expect(
      smartConfigurationUrl("https://fhir.example.com/api/FHIR/R4////"),
    ).toBe("https://fhir.example.com/api/FHIR/R4/.well-known/smart-configuration");
  });
});

describe("fetchSmartConfiguration (#389)", () => {
  it("returns the parsed JSON on 200", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          token_endpoint: "https://fhir.example.com/oauth2/token",
          grant_types_supported: ["client_credentials"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const cfg = await fetchSmartConfiguration(
      "https://fhir.example.com/api/FHIR/R4/",
      fetchMock,
      { policy: POLICY },
    );
    expect(cfg.token_endpoint).toBe("https://fhir.example.com/oauth2/token");
  });

  it("throws on non-2xx response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("not found", { status: 404 }),
    );
    await expect(
      fetchSmartConfiguration(
        "https://fhir.example.com/api/FHIR/R4/",
        fetchMock,
        { policy: POLICY },
      ),
    ).rejects.toThrow(/SMART configuration discovery failed: 404/);
  });

  it("throws when token_endpoint is missing from the response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ grant_types_supported: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(
      fetchSmartConfiguration(
        "https://fhir.example.com/api/FHIR/R4/",
        fetchMock,
        { policy: POLICY },
      ),
    ).rejects.toThrow(/missing token_endpoint/);
  });

  it("refuses an unlisted issuer before any request", async () => {
    const fetchMock = vi.fn();
    await expect(
      fetchSmartConfiguration("https://other.example.org/R4", fetchMock, {
        policy: POLICY,
      }),
    ).rejects.toThrow(/Unsupported issuer/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a bounded request that does not follow redirects", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ token_endpoint: "https://fhir.example.com/token" }),
        { status: 200 },
      ),
    );
    await fetchSmartConfiguration(BASE, fetchMock, { policy: POLICY });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses a redirect response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: "https://elsewhere.example.org/x" },
      }),
    );
    await expect(
      fetchSmartConfiguration(BASE, fetchMock, { policy: POLICY }),
    ).rejects.toThrow(/discovery failed: 302/);
  });

  it("refuses a response larger than the size cap", async () => {
    const big = JSON.stringify({
      token_endpoint: "https://fhir.example.com/token",
      pad: "x".repeat(2000),
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(big, { status: 200 }));
    await expect(
      fetchSmartConfiguration(BASE, fetchMock, { policy: POLICY, maxBytes: 1000 }),
    ).rejects.toThrow(/too large/);
  });

  it("refuses a response that is not JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("<html>", { status: 200 }));
    await expect(
      fetchSmartConfiguration(BASE, fetchMock, { policy: POLICY }),
    ).rejects.toThrow(/not valid JSON/);
  });

  it("gives up when the server is slow to answer", async () => {
    const fetchMock = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    await expect(
      fetchSmartConfiguration(BASE, fetchMock as unknown as typeof fetch, {
        policy: POLICY,
        timeoutMs: 20,
      }),
    ).rejects.toBeDefined();
  });

  it("refuses endpoints on another origin or over http", async () => {
    for (const doc of [
      { token_endpoint: "https://elsewhere.example.org/token" },
      { token_endpoint: "http://fhir.example.com/token" },
      {
        token_endpoint: "https://fhir.example.com/token",
        authorization_endpoint: "https://elsewhere.example.org/authorize",
      },
    ]) {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify(doc), { status: 200 }));
      await expect(
        fetchSmartConfiguration(BASE, fetchMock, { policy: POLICY }),
      ).rejects.toThrow(/outside the configured origins/);
    }
  });

  it("accepts an endpoint origin listed in the policy", async () => {
    const policy = loadIssuerPolicy({
      EPIC_FHIR_BASE_URL: BASE,
      EPIC_ALLOWED_ENDPOINT_ORIGINS: "https://auth.example.net",
      NODE_ENV: "test",
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ token_endpoint: "https://auth.example.net/token" }),
        { status: 200 },
      ),
    );
    const cfg = await fetchSmartConfiguration(BASE, fetchMock, { policy });
    expect(cfg.token_endpoint).toBe("https://auth.example.net/token");
  });
});
