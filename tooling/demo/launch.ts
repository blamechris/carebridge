/**
 * One-command launcher for the synthetic CareBridge demo.
 *
 *   pnpm demo               start everything; Ctrl-C (or SIGTERM) tears it all down
 *   pnpm demo --skip-build  reuse the previous portal build
 *   pnpm demo --down        stop a running demo and remove its containers
 *
 * Flow: refuse early (ports, guard) -> disposable Postgres+Redis (tmpfs, loopback,
 * non-default ports) -> per-run random secrets (memory only) -> build -> migrate
 * -> seed -> services -> portals -> print URLs, logins and a DEMO_READY line.
 *
 * Isolation: every child process gets an allow-listed environment built from
 * scratch, so provider keys such as ANTHROPIC_API_KEY never reach them and the
 * demo makes no calls to external services.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import {
  DEMO_DB_MARKER_QUERY,
  DEMO_DB_NAME,
  DEMO_DB_PORT,
  DEMO_REDIS_PORT,
  assertDemoGuard,
} from "./guard.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEMO_DIR = join(ROOT, "tooling", "demo");
const COMPOSE_FILE = join(DEMO_DIR, "docker-compose.demo.yml");
const COMPOSE_PROJECT = "carebridge-demo";
const RUN_DIR = join(DEMO_DIR, ".run");
const LOG_DIR = join(RUN_DIR, "logs");
const PID_FILE = join(RUN_DIR, "launcher.json");
const DIST_DIR_NAME = ".next-demo";
const BANNER_TEXT = "Demo: synthetic data";

const PORTS = {
  clinicianPortal: 3000,
  patientPortal: 3001,
  api: 4000,
  aiOversightHealth: 4001,
  notificationsHealth: 4002,
  schedulingHealth: 4003,
  postgres: DEMO_DB_PORT,
  redis: DEMO_REDIS_PORT,
} as const;

const URLS = {
  clinician: `http://localhost:${PORTS.clinicianPortal}`,
  patient: `http://localhost:${PORTS.patientPortal}`,
  api: `http://localhost:${PORTS.api}`,
};

const args = new Set(process.argv.slice(2));

function log(msg: string) {
  console.log(`[demo] ${msg}`);
}

class Refusal extends Error {}

// ─── Environment ─────────────────────────────────────────────────────────

/** Variables copied from the caller. Everything else, including every provider key, is dropped. */
const ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM",
  "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_CONFIG_HOME",
];

/** Names that must never reach a child, even if someone adds them to the allowlist. */
const FORBIDDEN_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY",
  "GOOGLE_API_KEY", "EPIC_CLIENT_ID", "EPIC_APP_LAUNCH_REDIRECT_URI",
];

// The launcher itself must not hold provider keys either.
for (const key of FORBIDDEN_ENV) delete process.env[key];

/** Next.js manages NODE_ENV itself (production for build/start); passing "development" breaks the build. */
function withoutNodeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.NODE_ENV;
  return copy;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, extra);
  for (const key of FORBIDDEN_ENV) delete env[key];
  return env;
}

const hex = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");

interface Secrets {
  dbPassword: string;
  redisPassword: string;
  phiEncryptionKey: string;
  phiHmacKey: string;
  sessionSecret: string;
  jwtSecret: string;
  refreshHmacKey: string;
}

function generateSecrets(): Secrets {
  return {
    dbPassword: hex(16),
    redisPassword: hex(16),
    phiEncryptionKey: hex(32),
    phiHmacKey: hex(32),
    sessionSecret: hex(32),
    jwtSecret: hex(32),
    refreshHmacKey: hex(32),
  };
}

function databaseUrl(secrets: Secrets): string {
  return `postgresql://carebridge_demo:${secrets.dbPassword}@127.0.0.1:${PORTS.postgres}/${DEMO_DB_NAME}`;
}

function runtimeEnv(secrets: Secrets): Record<string, string> {
  return {
    NODE_ENV: "development",
    DATABASE_MODE: "local-dev",
    DATABASE_URL: databaseUrl(secrets),
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: String(PORTS.redis),
    REDIS_PASSWORD: secrets.redisPassword,
    REDIS_URL: `redis://:${secrets.redisPassword}@127.0.0.1:${PORTS.redis}`,
    PHI_ENCRYPTION_KEY: secrets.phiEncryptionKey,
    PHI_HMAC_KEY: secrets.phiHmacKey,
    SESSION_SECRET: secrets.sessionSecret,
    JWT_SECRET: secrets.jwtSecret,
    REFRESH_TOKEN_HMAC_KEY: secrets.refreshHmacKey,
    API_PORT: String(PORTS.api),
    API_HOST: "127.0.0.1",
    CORS_ORIGIN: `${URLS.clinician},${URLS.patient}`,
    HEALTH_PORT: String(PORTS.aiOversightHealth),
    NOTIFICATION_HEALTH_PORT: String(PORTS.notificationsHealth),
    SCHEDULING_HEALTH_PORT: String(PORTS.schedulingHealth),
    LOG_LEVEL: "warn",
    NEXT_PUBLIC_API_URL: URLS.api,
    NEXT_PUBLIC_CAREBRIDGE_DEMO: "synthetic",
    CAREBRIDGE_DEMO_DIST_DIR: DIST_DIR_NAME,
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function logPath(name: string) {
  return join(LOG_DIR, `${name}.log`);
}

function tail(file: string, lines = 40): string {
  try {
    return readFileSync(file, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

/** Run a command to completion, logging to .run/logs/<name>.log. */
function runStep(
  name: string,
  cmd: string,
  cmdArgs: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; capture?: boolean },
): Promise<{ status: number; stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const fd = openSync(logPath(name), "w");
    const child = spawn(cmd, cmdArgs, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", opts.capture ? "pipe" : fd, fd],
      detached: true, // own process group so shutdown reaches build grandchildren
    });
    let stdout = "";
    if (opts.capture) {
      child.stdout!.on("data", (d: Buffer) => {
        stdout += d.toString();
        writeFileSync(fd, d);
      });
    }
    child.on("error", (err) => {
      closeSync(fd);
      reject(err);
    });
    child.on("exit", (code) => {
      closeSync(fd);
      resolvePromise({ status: code ?? 1, stdout });
    });
    currentStep = child;
  });
}
let currentStep: ChildProcess | null = null;

async function mustRun(
  name: string,
  cmd: string,
  cmdArgs: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; capture?: boolean },
): Promise<string> {
  const { status, stdout } = await runStep(name, cmd, cmdArgs, opts);
  if (status !== 0) {
    throw new Error(`step "${name}" failed (exit ${status}). Last log lines:\n${tail(logPath(name))}`);
  }
  return stdout;
}

// ─── Port checks ─────────────────────────────────────────────────────────

function canConnect(port: number, host: string): Promise<boolean> {
  return new Promise((r) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(750);
    socket.once("connect", () => { socket.destroy(); r(true); });
    socket.once("timeout", () => { socket.destroy(); r(false); });
    socket.once("error", () => r(false));
  });
}

function canListen(port: number): Promise<boolean> {
  return new Promise((r) => {
    const server = net.createServer();
    server.once("error", () => r(false));
    server.listen(port, "127.0.0.1", () => server.close(() => r(true)));
  });
}

async function findBusyPorts(): Promise<Array<{ name: string; port: number }>> {
  const busy: Array<{ name: string; port: number }> = [];
  for (const [name, port] of Object.entries(PORTS)) {
    const inUse =
      (await canConnect(port, "127.0.0.1")) ||
      (await canConnect(port, "::1")) ||
      !(await canListen(port));
    if (inUse) busy.push({ name, port });
  }
  return busy;
}

// ─── Docker ──────────────────────────────────────────────────────────────

function dockerAvailable(): boolean {
  const r = spawnSync("docker", ["compose", "version"], { stdio: "ignore" });
  if (r.status !== 0) return false;
  return spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
}

function composeArgs(rest: string[]): string[] {
  return ["compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE, ...rest];
}

function composeDown(secretsForInterpolation?: Secrets): void {
  // The compose file requires these for interpolation even when tearing down.
  const env = cleanEnv({
    DEMO_DB_PASSWORD: secretsForInterpolation?.dbPassword ?? "unused",
    REDIS_PASSWORD: secretsForInterpolation?.redisPassword ?? "unused",
  });
  spawnSync("docker", composeArgs(["down", "--volumes", "--remove-orphans", "--timeout", "5"]), {
    env,
    stdio: "ignore",
  });
}

// ─── Process supervision ─────────────────────────────────────────────────

interface Managed {
  name: string;
  child: ChildProcess;
}
const managed: Managed[] = [];
let shuttingDown = false;
let secretsInUse: Secrets | undefined;
// Only tear down what this invocation created, so a refused second launch
// never disturbs a demo that is already running.
let ownsRun = false;
let startedInfra = false;

function startManaged(name: string, cmd: string, cmdArgs: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const fd = openSync(logPath(name), "w");
  const child = spawn(cmd, cmdArgs, {
    cwd,
    env,
    stdio: ["ignore", fd, fd],
    detached: true, // own process group so teardown reaches grandchildren
  });
  closeSync(fd);
  managed.push({ name, child });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`[demo] ${name} exited unexpectedly (code ${code}, signal ${signal}). Last log lines:\n${tail(logPath(name))}`);
    void shutdown(1);
  });
  return child;
}

function signalGroup(child: ChildProcess, sig: NodeJS.Signals) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    /* already gone */
  }
}

function isAlive(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log("stopping...");
  if (currentStep && currentStep.exitCode === null) signalGroup(currentStep, "SIGTERM");
  for (const m of managed) signalGroup(m.child, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && managed.some((m) => isAlive(m.child))) await sleep(200);
  for (const m of managed) if (isAlive(m.child)) signalGroup(m.child, "SIGKILL");
  if (startedInfra) composeDown(secretsInUse);
  if (ownsRun) rmSync(PID_FILE, { force: true });
  log(startedInfra ? "stopped; containers removed" : "stopped");
  process.exit(code);
}

// ─── Readiness ───────────────────────────────────────────────────────────

async function waitForHttp(
  label: string,
  url: string,
  opts: { timeoutMs: number; contains?: string },
): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("shutting down");
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const body = await res.text();
      if (res.ok && (!opts.contains || body.includes(opts.contains))) return;
      lastError = res.ok ? `body lacks "${opts.contains}"` : `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(500);
  }
  throw new Error(`${label} did not become ready at ${url}: ${lastError}`);
}

async function readMarker(secrets: Secrets): Promise<string | null> {
  const sql = postgres(databaseUrl(secrets), { max: 1, connect_timeout: 10 });
  try {
    const rows = await sql.unsafe(DEMO_DB_MARKER_QUERY);
    return (rows[0]?.marker as string | null | undefined) ?? null;
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// ─── Down ────────────────────────────────────────────────────────────────

async function down(): Promise<void> {
  if (existsSync(PID_FILE)) {
    try {
      const { pid } = JSON.parse(readFileSync(PID_FILE, "utf8")) as { pid: number };
      const cmd = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout;
      if (cmd.includes("tooling/demo/launch")) {
        log(`asking running demo (pid ${pid}) to stop...`);
        process.kill(pid, "SIGTERM");
        for (let i = 0; i < 60; i++) {
          await sleep(500);
          try { process.kill(pid, 0); } catch { break; }
        }
      }
    } catch {
      /* stale file */
    }
    rmSync(PID_FILE, { force: true });
  }
  composeDown();
  log("demo containers removed");
}

// ─── Main ────────────────────────────────────────────────────────────────

async function main() {
  mkdirSync(LOG_DIR, { recursive: true });

  if (args.has("--down")) {
    await down();
    return;
  }

  if (existsSync(PID_FILE)) {
    try {
      const { pid } = JSON.parse(readFileSync(PID_FILE, "utf8")) as { pid: number };
      process.kill(pid, 0);
      throw new Refusal(`a demo launcher is already running (pid ${pid}). Stop it with \`pnpm demo --down\`.`);
    } catch (err) {
      if (err instanceof Refusal) throw err;
      rmSync(PID_FILE, { force: true }); // stale
    }
  }

  const secrets = generateSecrets();
  secretsInUse = secrets;
  const runtime = runtimeEnv(secrets);

  // Refusal 1: the target must be the demo database, decided before anything starts.
  assertDemoGuard({
    databaseUrl: runtime.DATABASE_URL,
    nodeEnv: runtime.NODE_ENV,
    databaseMode: runtime.DATABASE_MODE,
    phase: "preflight",
  });

  if (!dockerAvailable()) {
    throw new Refusal("Docker is not available. Install and start Docker Desktop (or another engine with `docker compose`).");
  }

  // Refusal 2: nothing else may hold the ports the demo needs.
  const busy = await findBusyPorts();
  if (busy.length > 0) {
    throw new Refusal(
      "required ports are already in use:\n" +
        busy.map((b) => `  - ${b.port} (${b.name})`).join("\n") +
        "\nStop whatever is using them, or run `pnpm demo --down` if a previous demo is still up.",
    );
  }

  writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  ownsRun = true;
  // demo:verify keys on this line: only a run that got this far is its to tear down.
  log("DEMO_CLAIMED this launcher owns the demo run");
  const t0 = Date.now();
  const elapsed = () => `${Math.round((Date.now() - t0) / 1000)}s`;

  // Build (workspace packages + services, then both portals with the demo flag baked in).
  const buildEnv = cleanEnv(runtime);
  const nextEnv = withoutNodeEnv(buildEnv);
  const skipBuild =
    args.has("--skip-build") &&
    existsSync(join(ROOT, "apps", "patient-portal", DIST_DIR_NAME, "BUILD_ID")) &&
    existsSync(join(ROOT, "apps", "clinician-portal", DIST_DIR_NAME, "BUILD_ID"));
  if (skipBuild) {
    log("skipping build (--skip-build, previous .next-demo found)");
  } else {
    log("building workspace packages and services (cached builds are fast)...");
    await mustRun("build-workspace", "pnpm", ["turbo", "build", "--filter=./packages/*", "--filter=./services/*"], { cwd: ROOT, env: buildEnv });
    for (const app of ["patient-portal", "clinician-portal"]) {
      log(`building ${app} (demo banner enabled)...`);
      const appDir = join(ROOT, "apps", app);
      rmSync(join(appDir, DIST_DIR_NAME), { recursive: true, force: true });
      // `next build` rewrites these tracked files to mention the custom
      // distDir; put them back so a demo never dirties the working tree.
      const tracked = ["next-env.d.ts", "tsconfig.json"].map((f) => join(appDir, f));
      const snapshot = tracked.map((f) => [f, readFileSync(f, "utf8")] as const);
      try {
        await mustRun(`build-${app}`, process.execPath, [join(appDir, "node_modules", "next", "dist", "bin", "next"), "build"], { cwd: appDir, env: nextEnv });
      } finally {
        for (const [f, content] of snapshot) writeFileSync(f, content);
      }
    }
  }

  // Disposable infrastructure.
  log("starting disposable Postgres and Redis (tmpfs, loopback only)...");
  startedInfra = true;
  composeDown(secrets); // clear leftovers from a crashed run (ports were verified free above)
  const composeEnv = cleanEnv({ DEMO_DB_PASSWORD: secrets.dbPassword, REDIS_PASSWORD: secrets.redisPassword });
  await mustRun("compose-up", "docker", composeArgs(["up", "-d", "--wait", "--wait-timeout", "120"]), { cwd: ROOT, env: composeEnv });

  // Refusal 3: the live database must carry the marker only the demo compose creates.
  const marker = await readMarker(secrets);
  assertDemoGuard({
    databaseUrl: runtime.DATABASE_URL,
    nodeEnv: runtime.NODE_ENV,
    databaseMode: runtime.DATABASE_MODE,
    marker,
    phase: "full",
  });

  const svcEnv = cleanEnv(runtime);
  log("applying migrations...");
  await mustRun("migrate", process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: join(ROOT, "packages", "db-schema"), env: svcEnv });

  log("seeding synthetic data...");
  const seedOut = await mustRun("seed", process.execPath, ["--import", "tsx", "seed-demo.ts"], {
    cwd: DEMO_DIR,
    // DEMO_PASSWORD is the one caller-controlled input: it lets a scripted run pin the demo password.
    env: process.env.DEMO_PASSWORD ? { ...svcEnv, DEMO_PASSWORD: process.env.DEMO_PASSWORD } : svcEnv,
    capture: true,
  });
  const password = /^DEMO_PASSWORD=(.+)$/m.exec(seedOut)?.[1]?.trim();
  if (!password) throw new Error("seed did not report DEMO_PASSWORD");

  // Services, then portals.
  log("starting services...");
  for (const svc of ["api-gateway", "ai-oversight", "notifications", "scheduling"]) {
    startManaged(svc, process.execPath, ["dist/server.js"], join(ROOT, "services", svc), svcEnv);
  }
  const nextBin = (app: string) => join(ROOT, "apps", app, "node_modules", "next", "dist", "bin", "next");
  startManaged("clinician-portal", process.execPath, [nextBin("clinician-portal"), "start", "-p", String(PORTS.clinicianPortal), "-H", "127.0.0.1"], join(ROOT, "apps", "clinician-portal"), withoutNodeEnv(svcEnv));
  startManaged("patient-portal", process.execPath, [nextBin("patient-portal"), "start", "-p", String(PORTS.patientPortal), "-H", "127.0.0.1"], join(ROOT, "apps", "patient-portal"), withoutNodeEnv(svcEnv));

  log("waiting for everything to answer...");
  const wait = { timeoutMs: 120_000 };
  await Promise.all([
    waitForHttp("api-gateway", `http://127.0.0.1:${PORTS.api}/health`, wait),
    waitForHttp("ai-oversight", `http://127.0.0.1:${PORTS.aiOversightHealth}/health`, wait),
    waitForHttp("notifications", `http://127.0.0.1:${PORTS.notificationsHealth}/health`, wait),
    waitForHttp("scheduling", `http://127.0.0.1:${PORTS.schedulingHealth}/health`, wait),
    waitForHttp("clinician-portal", `http://127.0.0.1:${PORTS.clinicianPortal}/login`, { ...wait, contains: BANNER_TEXT }),
    waitForHttp("patient-portal", `http://127.0.0.1:${PORTS.patientPortal}/login`, { ...wait, contains: BANNER_TEXT }),
  ]);

  const domain = "demo.carebridge.test";
  console.log("");
  console.log("  CareBridge synthetic demo is running. Every record is made up.");
  console.log("");
  console.log(`  Clinician portal  ${URLS.clinician}`);
  console.log(`  Patient portal    ${URLS.patient}`);
  console.log(`  API gateway       ${URLS.api}`);
  console.log("");
  console.log(`  Password for every demo login:  ${password}`);
  console.log(`    Clinician (oncology)  avery.placeholder@${domain}`);
  console.log(`    Clinician (neurology) quinn.specimen@${domain}`);
  console.log(`    Nurse                 nora.fictional@${domain}`);
  console.log(`    Patient               juniper.sample@${domain}`);
  console.log("");
  console.log("  Press Ctrl-C to stop and remove everything (or `pnpm demo --down` from another shell).");
  console.log(`  Logs: tooling/demo/.run/logs/`);
  console.log("");
  console.log(`DEMO_READY clinician=${URLS.clinician} patient=${URLS.patient} api=${URLS.api} password=${password} startup=${elapsed()}`);

  // Stay alive until signalled; unexpected child exits are handled in startManaged.
  await new Promise<never>(() => {});
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    void shutdown(0);
  });
}

main().catch(async (err) => {
  if (shuttingDown) return;
  if (err instanceof Refusal) {
    console.error(`[demo] REFUSING to start: ${err.message}`);
    await shutdown(2);
  } else if (err instanceof Error && err.message.startsWith("REFUSING")) {
    console.error(`[demo] ${err.message}`);
    await shutdown(2);
  } else {
    console.error(`[demo] failed: ${err instanceof Error ? err.message : err}`);
    await shutdown(1);
  }
});
