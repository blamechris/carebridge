import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function runGuard(t, dev) {
  const root = mkdtempSync(join(tmpdir(), "carebridge-dev-concurrency-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const guard = join(root, "scripts", "check-dev-concurrency.mjs");
  const watcher = join(root, "packages", "watcher");
  const library = join(root, "packages", "library");
  mkdirSync(join(root, "scripts"));
  mkdirSync(watcher, { recursive: true });
  mkdirSync(library, { recursive: true });

  // The guard resolves the workspace relative to its own file.
  copyFileSync(new URL("./check-dev-concurrency.mjs", import.meta.url), guard);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev } }));
  writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
  writeFileSync(join(watcher, "package.json"), JSON.stringify({
    name: "synthetic-watcher",
    scripts: { dev: "unused-synthetic-command" },
  }));
  writeFileSync(join(library, "package.json"), JSON.stringify({ name: "synthetic-library" }));

  const result = spawnSync(process.execPath, [guard], {
    cwd: root,
    encoding: "utf8",
    env: {},
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

test("the dev concurrency guard passes with exactly four spare slots", (t) => {
  const { status, stdout, stderr } = runGuard(t, "turbo dev --concurrency=5");

  assert.equal(status, 0, stderr);
  assert.match(stdout, /1 workspace packages with a dev script/);
  assert.match(stdout, /headroom: 4, buffer required: 4/);
});

test("the dev concurrency guard fails with one fewer slot than required", (t) => {
  const { status, stderr } = runGuard(t, "turbo dev --concurrency 4");

  assert.equal(status, 1, stderr);
  assert.match(stderr, /--concurrency=4 is below 1 dev tasks \+ buffer 4 = 5/);
  assert.match(stderr, /^  - synthetic-watcher$/m);
  assert.doesNotMatch(stderr, /synthetic-library/);
});

test("the dev concurrency guard fails when the concurrency flag is missing", (t) => {
  const { status, stderr } = runGuard(t, "turbo dev");

  assert.equal(status, 1, stderr);
  assert.match(stderr, /could not extract --concurrency=N from scripts\.dev/);
});
