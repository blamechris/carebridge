/**
 * Unit tests for the Epic launch issuer / endpoint allow-list.
 */
import { describe, it, expect, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@carebridge/logger", () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
}));

import {
  isAllowedEndpoint,
  isAllowedIssuer,
  loadIssuerPolicy,
  normalizeIssuer,
} from "../issuer.js";

const BASE = "https://fhir.example.com/api/FHIR/R4/";
const policyFor = (env: Record<string, string> = {}) =>
  loadIssuerPolicy({ EPIC_FHIR_BASE_URL: BASE, NODE_ENV: "test", ...env });

describe("isAllowedIssuer", () => {
  const policy = policyFor();

  it("accepts the exact configured issuer", () => {
    expect(isAllowedIssuer(BASE, policy)).toBe(true);
  });
  it("ignores a trailing slash difference", () => {
    expect(isAllowedIssuer("https://fhir.example.com/api/FHIR/R4", policy)).toBe(true);
  });
  it("ignores host case", () => {
    expect(isAllowedIssuer("https://FHIR.Example.COM/api/FHIR/R4/", policy)).toBe(true);
  });
  it("ignores an explicit default port", () => {
    expect(isAllowedIssuer("https://fhir.example.com:443/api/FHIR/R4/", policy)).toBe(true);
  });
  it("rejects a different port", () => {
    expect(isAllowedIssuer("https://fhir.example.com:8443/api/FHIR/R4/", policy)).toBe(false);
  });
  it("rejects userinfo", () => {
    expect(isAllowedIssuer("https://user:pw@fhir.example.com/api/FHIR/R4/", policy)).toBe(false);
  });
  it("rejects a query or fragment", () => {
    expect(isAllowedIssuer(`${BASE}?x=1`, policy)).toBe(false);
    expect(isAllowedIssuer(`${BASE}#frag`, policy)).toBe(false);
  });
  it("rejects a different host or path", () => {
    expect(isAllowedIssuer("https://fhir.example.org/api/FHIR/R4/", policy)).toBe(false);
    expect(isAllowedIssuer("https://fhir.example.com/api/FHIR/R5/", policy)).toBe(false);
  });
  it("rejects http for a listed host and non-url input", () => {
    expect(isAllowedIssuer("http://fhir.example.com/api/FHIR/R4/", policy)).toBe(false);
    expect(isAllowedIssuer("not a url", policy)).toBe(false);
    expect(isAllowedIssuer("", policy)).toBe(false);
  });
  it("accepts issuers from EPIC_ALLOWED_ISSUERS", () => {
    const p = policyFor({
      EPIC_ALLOWED_ISSUERS: " https://a.example.org/R4/ , https://b.example.org/R4 ",
    });
    expect(isAllowedIssuer("https://a.example.org/R4", p)).toBe(true);
    expect(isAllowedIssuer("https://b.example.org/R4/", p)).toBe(true);
    expect(isAllowedIssuer("https://c.example.org/R4", p)).toBe(false);
  });
  it("falls back to the sandbox base when EPIC_FHIR_BASE_URL is unset", () => {
    const p = loadIssuerPolicy({});
    expect(
      isAllowedIssuer("https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4/", p),
    ).toBe(true);
  });

  describe("local http issuers", () => {
    const env = {
      EPIC_ALLOWED_ISSUERS: "http://localhost:8080/fhir,http://127.0.0.1:9000/fhir",
    };
    it("are accepted when listed outside production", () => {
      const p = policyFor(env);
      expect(isAllowedIssuer("http://localhost:8080/fhir", p)).toBe(true);
      expect(isAllowedIssuer("http://127.0.0.1:9000/fhir/", p)).toBe(true);
    });
    it("are refused in production", () => {
      const p = policyFor({ ...env, NODE_ENV: "production" });
      expect(isAllowedIssuer("http://localhost:8080/fhir", p)).toBe(false);
    });
    it("are refused when not listed", () => {
      expect(isAllowedIssuer("http://localhost:8081/fhir", policyFor(env))).toBe(false);
    });
    it("do not extend to other hosts over http", () => {
      const p = policyFor({ EPIC_ALLOWED_ISSUERS: "http://ehr.example.org/fhir" });
      expect(isAllowedIssuer("http://ehr.example.org/fhir", p)).toBe(false);
    });
  });
});

describe("normalizeIssuer", () => {
  it("produces origin plus path without trailing slashes", () => {
    expect(normalizeIssuer("HTTPS://Fhir.Example.com:443/a/b//")).toBe(
      "https://fhir.example.com/a/b",
    );
  });
  it("rejects an empty query or fragment and surrounding whitespace", () => {
    expect(normalizeIssuer("https://fhir.example.com/a?")).toBeNull();
    expect(normalizeIssuer("https://fhir.example.com/a#")).toBeNull();
    expect(normalizeIssuer("https://fhir.example.com/a ")).toBeNull();
    expect(normalizeIssuer(" https://fhir.example.com/a")).toBeNull();
  });
  it("rejects other schemes", () => {
    expect(normalizeIssuer("ftp://fhir.example.com/a")).toBeNull();
  });
});

describe("isAllowedEndpoint", () => {
  const policy = policyFor({ EPIC_ALLOWED_ENDPOINT_ORIGINS: "https://auth.example.net" });
  it("accepts the issuer origin and listed endpoint origins", () => {
    expect(isAllowedEndpoint("https://fhir.example.com/oauth2/token", BASE, policy)).toBe(true);
    expect(isAllowedEndpoint("https://auth.example.net/token", BASE, policy)).toBe(true);
  });
  it("accepts only the launched issuer's origin, not another configured issuer's", () => {
    const A = "https://a.example.org/R4";
    const B = "https://b.example.org/R4";
    const two = policyFor({ EPIC_FHIR_BASE_URL: A, EPIC_ALLOWED_ISSUERS: B });
    expect(isAllowedEndpoint("https://b.example.org/token", A, two)).toBe(false);
    expect(isAllowedEndpoint("https://b.example.org/token", B, two)).toBe(true);
    const listed = policyFor({
      EPIC_FHIR_BASE_URL: A,
      EPIC_ALLOWED_ISSUERS: B,
      EPIC_ALLOWED_ENDPOINT_ORIGINS: "https://b.example.org",
    });
    expect(isAllowedEndpoint("https://b.example.org/token", A, listed)).toBe(true);
  });
  it("rejects other origins, http and userinfo", () => {
    expect(isAllowedEndpoint("https://elsewhere.example.org/token", BASE, policy)).toBe(false);
    expect(isAllowedEndpoint("http://fhir.example.com/token", BASE, policy)).toBe(false);
    expect(isAllowedEndpoint("https://u:p@fhir.example.com/token", BASE, policy)).toBe(false);
    expect(isAllowedEndpoint("/relative", BASE, policy)).toBe(false);
  });
  it("allows a local http endpoint only outside production", () => {
    const local = "http://localhost:8080/fhir";
    const dev = policyFor({ EPIC_ALLOWED_ISSUERS: local });
    expect(isAllowedEndpoint("http://localhost:8080/token", local, dev)).toBe(true);
    const prod = policyFor({ EPIC_ALLOWED_ISSUERS: local, NODE_ENV: "production" });
    expect(isAllowedEndpoint("http://localhost:8080/token", local, prod)).toBe(false);
  });
});

describe("loadIssuerPolicy configuration entries", () => {
  it("ignores and reports endpoint origin entries that carry a path, query or fragment", () => {
    warn.mockClear();
    const p = policyFor({
      EPIC_ALLOWED_ENDPOINT_ORIGINS:
        "https://p.example.net/auth,https://q.example.net/?x=1,https://r.example.net/#f,https://ok.example.net/",
    });
    expect(p.allowedEndpointOrigins).toEqual(["https://ok.example.net"]);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]![1]).toEqual({
      variable: "EPIC_ALLOWED_ENDPOINT_ORIGINS",
      entry: "https://p.example.net/auth",
    });
    // Same entries again: not reported twice in one process.
    policyFor({ EPIC_ALLOWED_ENDPOINT_ORIGINS: "https://p.example.net/auth" });
    expect(warn).toHaveBeenCalledTimes(3);
  });
  it("ignores and reports issuer entries that cannot be normalised", () => {
    warn.mockClear();
    const p = policyFor({
      EPIC_ALLOWED_ISSUERS: "https://i.example.org/R4?x=1,not a url,https://good.example.org/R4",
    });
    expect(p.allowedIssuers).toEqual([
      "https://fhir.example.com/api/FHIR/R4",
      "https://good.example.org/R4",
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![1]).toEqual({
      variable: "EPIC_ALLOWED_ISSUERS",
      entry: "https://i.example.org/R4?x=1",
    });
  });
});
