#!/usr/bin/env node
/**
 * Entry point for `pnpm demo`. Plain JavaScript so it can run before any
 * dependency is installed: it installs the workspace if needed, then hands off
 * to launch.ts through tsx.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);

function run(cmd, cmdArgs) {
  const result = spawnSync(cmd, cmdArgs, { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`demo: could not run ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  return result.status ?? 1;
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: pnpm demo [--skip-build] | pnpm demo --down\n" +
      "  (no flags)    start the disposable synthetic demo stack; Ctrl-C stops it\n" +
      "  --skip-build  reuse the previous portal build in .next-demo (faster restarts)\n" +
      "  --down        stop a running demo and remove its containers",
  );
  process.exit(0);
}

const installed =
  existsSync(join(root, "node_modules", ".modules.yaml")) &&
  existsSync(join(root, "tooling", "demo", "node_modules", "tsx"));
if (!installed) {
  console.log("demo: installing dependencies (node_modules missing)...");
  const status = run("pnpm", ["install", "--frozen-lockfile"]);
  if (status !== 0) process.exit(status);
}

// Run the launcher and forward termination signals so `kill <pid>` on this
// wrapper (or on pnpm) still triggers the launcher's clean teardown.
const child = spawn(
  process.execPath,
  ["--import", "tsx", join(root, "tooling", "demo", "launch.ts"), ...args],
  { cwd: root, stdio: "inherit" },
);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => child.kill(sig));
}
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
