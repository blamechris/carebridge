/**
 * Disposable-database guard for the synthetic demo.
 *
 * One pure function, used by BOTH the launcher and the demo seed so that
 * running either directly is equally safe. It never touches the network: the
 * caller reads the database marker (see DEMO_DB_MARKER_QUERY) and passes the
 * text in.
 */

export const DEMO_DB_NAME = "carebridge_demo";
export const DEMO_DB_PORT = 55432;
export const DEMO_REDIS_PORT = 56379;
export const DEMO_DB_MARKER = "carebridge synthetic demo - disposable";
export const DEMO_DB_MARKER_QUERY =
  "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export interface DemoGuardInput {
  databaseUrl: string | undefined;
  nodeEnv: string | undefined;
  databaseMode: string | undefined;
  /**
   * Text of the database's own comment. Only consulted when `phase` is
   * "full"; `null`/`undefined` means the database has no marker.
   */
  marker?: string | null;
  /** "preflight" checks everything knowable without connecting. */
  phase: "preflight" | "full";
}

export type DemoGuardResult =
  | { ok: true }
  | { ok: false; reasons: string[] };

export function evaluateDemoGuard(input: DemoGuardInput): DemoGuardResult {
  const reasons: string[] = [];

  if (input.nodeEnv === "production") {
    reasons.push("NODE_ENV is production");
  }
  if (input.databaseMode === "managed") {
    reasons.push("DATABASE_MODE is managed");
  }

  if (!input.databaseUrl) {
    reasons.push("DATABASE_URL is not set");
  } else {
    let url: URL | null = null;
    try {
      url = new URL(input.databaseUrl);
    } catch {
      reasons.push("DATABASE_URL is not a valid URL");
    }
    if (url) {
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        reasons.push("DATABASE_URL is not a postgres URL");
      }
      const host = url.hostname.startsWith("[")
        ? url.hostname.slice(1, -1)
        : url.hostname;
      if (!LOOPBACK_HOSTS.has(host)) {
        reasons.push(`database host "${host}" is not loopback`);
      }
      if (url.port !== String(DEMO_DB_PORT)) {
        reasons.push(
          `database port "${url.port || "(default)"}" is not the demo port ${DEMO_DB_PORT}`,
        );
      }
      // The driver uses the path undecoded, so compare it raw; any
      // percent-encoding is refused rather than interpreted.
      const database = url.pathname.replace(/^\//, "");
      if (database !== DEMO_DB_NAME) {
        reasons.push(`database name "${database}" is not "${DEMO_DB_NAME}"`);
      }
      // Query parameters such as ?host=... can redirect the driver to a
      // different server than the URL's authority suggests.
      if (url.search !== "" || url.hash !== "") {
        reasons.push("DATABASE_URL must not carry query parameters or a fragment");
      }
    }
  }

  if (input.phase === "full" && input.marker !== DEMO_DB_MARKER) {
    reasons.push(
      "database does not carry the disposable demo marker (it was not created by the demo compose file)",
    );
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Throws a single readable error when the guard refuses. */
export function assertDemoGuard(input: DemoGuardInput): void {
  const result = evaluateDemoGuard(input);
  if (!result.ok) {
    throw new Error(
      "REFUSING to run: this is not the disposable CareBridge demo database.\n" +
        result.reasons.map((r) => `  - ${r}`).join("\n"),
    );
  }
}
