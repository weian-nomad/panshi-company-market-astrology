import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Reverse test for scripts/assert-standalone-clean.mjs. next.config.ts excludes
// local SQLite caches from output file tracing so a developer's data/*.db stops
// failing every build — this file proves that change did not weaken the guard
// itself: anything in the security-relevant classes that actually reaches the
// artifact is still rejected. The guard resolves `.next/standalone` relative to
// cwd, so each case runs it against a synthetic tree in a temp directory
// instead of the real build output.
const guardScript = fileURLToPath(new URL("../scripts/assert-standalone-clean.mjs", import.meta.url));

// Minimal shape of a legitimate standalone output: an entrypoint plus one
// server bundle for the marker scan to read.
const cleanArtifact: Record<string, string> = {
  "server.js": "process.exit(0);\n",
  "package.json": '{"name":"panshi","private":true}\n',
  "data/twse-company-registry.json": '[{"code":"2330"}]\n',
  ".next/server/app/page.js": "export const dynamic = \"force-dynamic\";\n",
};

function runGuard(extraFiles: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "panshi-standalone-guard-"));
  try {
    for (const [relativePath, contents] of Object.entries({ ...cleanArtifact, ...extraFiles })) {
      const absolutePath = join(root, ".next", "standalone", relativePath);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, contents);
    }
    const result = spawnSync(process.execPath, [guardScript], { cwd: root, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("accepts a standalone artifact with no runtime secrets or caches", () => {
  const result = runGuard();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.status, "clean");
  assert.equal(report.fileCount, Object.keys(cleanArtifact).length);
});

// One entry per class the guard exists to block. `data/panshi-market.db` is the
// regression anchor: the tracing exclude keeps it out of the artifact, and this
// asserts that if it lands there anyway the build still fails.
const forbiddenPlants: Array<{ label: string; path: string; contents?: string }> = [
  { label: "env file", path: ".env" },
  { label: "environment-specific env file", path: ".env.production" },
  { label: "market SQLite cache", path: "data/panshi-market.db" },
  { label: "SQLite write-ahead log", path: "data/panshi-market.db-wal" },
  { label: "SQLite shared-memory file", path: "data/panshi-market.db-shm" },
  { label: "nested SQLite cache", path: "runtime-data/nested/panshi-studio.db" },
  { label: "private key", path: "certs/server.key" },
  { label: "PKCS#12 bundle", path: "assets/apple-pki/identity.p12" },
  { label: "PFX bundle", path: "assets/apple-pki/identity.pfx" },
  { label: "PEM certificate", path: "certs/chain.pem" },
];

for (const plant of forbiddenPlants) {
  test(`rejects a standalone artifact containing a ${plant.label}`, () => {
    const result = runGuard({ [plant.path]: plant.contents ?? "PLANTED_BY_TEST\n" });
    assert.notEqual(result.status, 0, `guard accepted ${plant.path}`);
    assert.match(result.stderr, /forbidden runtime files/);
    assert.ok(
      result.stderr.includes(plant.path),
      `expected the failure to name ${plant.path}, got: ${result.stderr}`,
    );
    // The message must keep pointing at the tracing config, so the next person
    // who hits this does not "fix" it by loosening the pattern.
    assert.match(result.stderr, /WEB_TRACE_EXCLUDES in next\.config\.ts/);
  });
}

test("rejects a standalone artifact containing a forbidden directory", () => {
  const result = runGuard({ "deploy/compose.yaml": "services: {}\n" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unexpectedly contains deploy\//);
});

test("rejects a standalone artifact containing worker source", () => {
  const result = runGuard({ "studio/render.ts": "export const render = () => undefined;\n" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /studio\/render\.ts/);
});

test("rejects server bundles that inline worker or OAuth code", () => {
  const result = runGuard({
    ".next/server/app/api/studio/route.js": "const token = process.env.YOUTUBE_REFRESH_TOKEN;\n",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /worker or OAuth code/);
  assert.match(result.stderr, /YOUTUBE_REFRESH_TOKEN/);
});
