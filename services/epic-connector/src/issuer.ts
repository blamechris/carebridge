/**
 * Issuer and endpoint allow-list for Epic App Launch.
 *
 * A launch only proceeds for an `iss` that matches one of the issuers the
 * deployment is configured for: `EPIC_FHIR_BASE_URL` plus the optional
 * comma-separated `EPIC_ALLOWED_ISSUERS`. Endpoints advertised by the
 * discovery document must be https and sit on the launched issuer's own
 * origin or on an origin listed in `EPIC_ALLOWED_ENDPOINT_ORIGINS`. The
 * origin of one configured issuer does not extend to another's launch.
 *
 * `http://localhost` and `http://127.0.0.1` are accepted for local sandbox
 * testing, only when explicitly listed and only outside production.
 */
import { createLogger } from "@carebridge/logger";
import { EPIC_SANDBOX_FHIR_BASE_URL } from "./config.js";

const log = createLogger("epic-issuer");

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
 * http(s) URL without userinfo, query or fragment, including a raw value
 * with surrounding whitespace or an empty `?` / `#`.
 */
export function normalizeIssuer(value: string): string | null {
  if (value !== value.trim()) return null;
  if (value.includes("?") || value.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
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

const warnedEntries = new Set<string>();

/** Log each ignored configuration entry once per process. */
function warnIgnored(variable: string, entry: string): void {
  const key = `${variable}\u0000${entry}`;
  if (warnedEntries.has(key)) return;
  warnedEntries.add(key);
  log.warn("Ignoring invalid Epic launch configuration entry", {
    variable,
    entry,
  });
}

/** Origin of a bare-origin entry (no path beyond "/", query or fragment), else null. */
function parseOriginEntry(value: string): string | null {
  if (value.includes("?") || value.includes("#")) return null;
  const url = parseUrl(value);
  if (!url || url.username || url.password) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.pathname !== "/") return null;
  return url.origin;
}

/** Build the policy from process env (EPIC_FHIR_BASE_URL falls back to the sandbox, as in config). */
export function loadIssuerPolicy(
  env: NodeJS.ProcessEnv = process.env,
): IssuerPolicy {
  const issuers: string[] = [
    normalizeIssuer(env.EPIC_FHIR_BASE_URL || EPIC_SANDBOX_FHIR_BASE_URL),
  ].filter((v): v is string => v !== null);
  for (const entry of splitList(env.EPIC_ALLOWED_ISSUERS)) {
    const normalized = normalizeIssuer(entry);
    if (normalized) issuers.push(normalized);
    else warnIgnored("EPIC_ALLOWED_ISSUERS", entry);
  }
  const origins: string[] = [];
  for (const entry of splitList(env.EPIC_ALLOWED_ENDPOINT_ORIGINS)) {
    const origin = parseOriginEntry(entry);
    if (origin) origins.push(origin);
    else warnIgnored("EPIC_ALLOWED_ENDPOINT_ORIGINS", entry);
  }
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
 * exception) and its origin is the launched issuer's own or a configured
 * endpoint origin.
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
  return origins.has(url.origin);
}
