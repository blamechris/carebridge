#!/usr/bin/env node
/**
 * `pnpm demo:verify`: start a fresh disposable demo stack, wait for DEMO_READY,
 * run the Playwright walk-through of the demo script, tear the stack down, and
 * exit with Playwright's status. Always tears down, even on failure or Ctrl-C.
 *
 *   pnpm demo:verify                 full run (builds if needed)
 *   pnpm demo:verify --skip-build    reuse the previous portal build
 *   pnpm demo:verify -- <args>       extra arguments go to `playwright test`
 */
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const demoDir = join(root, "tooling", "demo");
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const own = sep === -1 ? argv : argv.slice(0, sep);
const pwArgs = sep === -1 ? [] : argv.slice(sep + 1);
const launchArgs = own.filter((a) => a === "--skip-build");

const READY_TIMEOUT_MS = 20 * 60_000;
const TEARDOWN_GRACE_MS = 60_000;
const started = Date.now();
const secs = () => `${Math.round((Date.now() - started) / 1000)}s`;
const say = (m) => console.log(`[demo:verify] ${m}`);

// A fresh stack each time; the password is pinned so the spec can log in.
const password = process.env.DEMO_PASSWORD || `Demo-${crypto.randomBytes(9).toString("base64url")}-1a`;

let stack = null;
let stackExited = false;
// Set once the launcher reports it passed its port/PID checks and owns the run.
// A refused launch (another demo already up) must not tear that demo down.
let stackClaimed = false;
let finishing = false;

function launchStack() {
  stack = spawn(process.execPath, [join(demoDir, "demo.mjs"), ...launchArgs], {
    cwd: root,
    env: { ...process.env, DEMO_PASSWORD: password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  stack.on("exit", () => {
    stackExited = true;
  });
  return new Promise((resolveReady, rejectReady) => {
    let buf = "";
    const timer = setTimeout(
      () => rejectReady(new Error("timed out waiting for DEMO_READY")),
      READY_TIMEOUT_MS,
    );
    stack.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      buf += chunk.toString();
      if (buf.includes("DEMO_CLAIMED")) stackClaimed = true;
      const m = buf.match(/DEMO_READY (.*)/);
      if (m) {
        clearTimeout(timer);
        const fields = Object.fromEntries(
          m[1].trim().split(/\s+/).map((kv) => {
            const i = kv.indexOf("=");
            return [kv.slice(0, i), kv.slice(i + 1)];
          }),
        );
        resolveReady(fields);
      }
      if (buf.length > 20_000) buf = buf.slice(-5_000);
    });
    stack.on("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`demo stack exited before ready (code ${code}, signal ${signal})`));
    });
  });
}

async function teardown() {
  if (!stack) return;
  if (!stackExited) {
    say("stopping the demo stack");
    stack.kill("SIGTERM");
    const deadline = Date.now() + TEARDOWN_GRACE_MS;
    while (!stackExited && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    if (!stackExited) stack.kill("SIGKILL");
  }
  if (!stackClaimed) {
    say("launcher never claimed the run; leaving any existing demo alone");
    return;
  }
  // Belt and braces: the launcher's own down path removes containers and strays.
  spawnSync(process.execPath, [join(demoDir, "demo.mjs"), "--down"], { cwd: root, stdio: "inherit" });
}

async function main() {
  let status = 1;
  try {
    const ready = await launchStack();
    say(`stack ready after ${secs()}; running Playwright`);
    // Provider keys from the caller's shell have no business in the browser run.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !/(_API_KEY|_TOKEN|_SECRET)$/.test(k) && !k.startsWith("EPIC_"),
      ),
    );
    Object.assign(env, {
      DEMO_CLINICIAN_URL: ready.clinician,
      DEMO_PATIENT_URL: ready.patient,
      DEMO_API_URL: ready.api,
      DEMO_PASSWORD: ready.password || password,
    });
    const pw = spawn("pnpm", ["exec", "playwright", "test", ...pwArgs], {
      cwd: demoDir,
      env,
      stdio: "inherit",
    });
    status = await new Promise((r) => {
      pw.on("exit", (code) => r(code ?? 1));
      pw.on("error", () => r(1));
    });
  } catch (err) {
    console.error(`[demo:verify] ${err.message}`);
    status = 1;
  } finally {
    finishing = true;
    await teardown();
  }
  say(`${status === 0 ? "PASS" : "FAIL"} (exit ${status}) in ${secs()}`);
  process.exit(status);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, async () => {
    if (finishing) return;
    finishing = true;
    await teardown();
    process.exit(130);
  });
}
main();
