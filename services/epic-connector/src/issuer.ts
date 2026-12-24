/**
 * Issuer and endpoint allow-list for Epic App Launch.
 *
 * A launch only proceeds for an `iss` that matches one of the issuers the
 * deployment is configured for: `EPIC_FHIR_BASE_URL` plus the optional
 * comma-separated `EPIC_ALLOWED_ISSUERS`. Endpoints advertised by the
 * discovery document must be https and sit on the issuer's origin, the
 * origin of another configured issuer, or an origin listed in
 * `EPIC_ALLOWED_ENDPOINT_ORIGINS`.
 *
 * `http://localhost` and `http://127.0.0.1` are accepted for local sandbox
 * testing, only when explicitly listed and only outside production.
 */
import { EPIC_SANDBOX_FHIR_BASE_URL } from "./config.js";

export interface IssuerPolicy {
  /** Normalised issuers the deployment is configured for. */
  allowedIssuers: readonly string[];
  /** Extra origins (scheme + host + port) endpoints may live on. */
  allowedEndpointOrigins: readonly string[];
  /** `NODE_ENV` value; the local http exception is off when "production". */
  nodeEnv?: string;
}

/** Thrown when an issuer is not on the configured list. */
export class UnsupportedIssuerError extends Error {
  constructor() {
    super("Unsupported issuer");
    this.name = "UnsupportedIssuerError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value.trim());
  } catch {
    return null;
  }
}

function isLocalHttp(url: URL): boolean {
  return url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
}

/**
 * Canonical form of an issuer URL: lower-case host, default port removed,
 * trailing slashes dropped. Returns null for anything that is not a plain
 * http(s) URL without userinfo, query or fragment.
 */
export function normalizeIssuer(value: string): string | null {
  const url = parseUrl(value);
  if (!url) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Build the policy from process env (EPIC_FHIR_BASE_URL falls back to the sandbox, as in config). */
export function loadIssuerPolicy(
  env: NodeJS.ProcessEnv = process.env,
): IssuerPolicy {
  const issuers = [
    env.EPIC_FHIR_BASE_URL || EPIC_SANDBOX_FHIR_BASE_URL,
    ...splitList(env.EPIC_ALLOWED_ISSUERS),
  ]
    .map(normalizeIssuer)
    .filter((v): v is string => v !== null);
  const origins = splitList(env.EPIC_ALLOWED_ENDPOINT_ORIGINS)
    .map((v) => parseUrl(v))
    .filter((u): u is URL => u !== null && !u.username && !u.password)
    .map((u) => u.origin);
  return {
    allowedIssuers: [...new Set(issuers)],
    allowedEndpointOrigins: [...new Set(origins)],
    nodeEnv: env.NODE_ENV,
  };
}

/** True when `iss` equals a configured issuer after normalisation. */
export function isAllowedIssuer(iss: string, policy: IssuerPolicy): boolean {
  const normalized = normalizeIssuer(iss);
  if (!normalized) return false;
  const url = new URL(normalized);
  if (url.protocol === "http:") {
    if (!isLocalHttp(url) || policy.nodeEnv === "production") return false;
  }
  return policy.allowedIssuers.includes(normalized);
}

/**
 * True when a discovery-document endpoint is https (or the local http
 * exception) and its origin is the issuer's, a configured issuer's, or a
 * configured endpoint origin.
 */
export function isAllowedEndpoint(
  endpoint: string,
  iss: string,
  policy: IssuerPolicy,
): boolean {
  const url = parseUrl(endpoint);
  if (!url) return false;
  if (url.username || url.password) return false;
  if (url.protocol === "http:") {
    if (!isLocalHttp(url) || policy.nodeEnv === "production") return false;
  } else if (url.protocol !== "https:") {
    return false;
  }
  const origins = new Set<string>(policy.allowedEndpointOrigins);
  const issuerUrl = parseUrl(iss);
  if (issuerUrl) origins.add(issuerUrl.origin);
  for (const allowed of policy.allowedIssuers) {
    const u = parseUrl(allowed);
    if (u) origins.add(u.origin);
  }
  return origins.has(url.origin);
}
