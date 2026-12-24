/**
 * Unit tests for the Epic launch issuer / endpoint allow-list.
 */
import { describe, it, expect } from "vitest";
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
