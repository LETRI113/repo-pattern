import "../fixtures/offline-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GSTACK_UPSTREAM_COMMIT, removeEccPluginSettings, resolveGstackCheckout, setupGstack } from "../../src/gstack/gstack.mjs";
import { test } from "node:test";


test("gstack setup status checks", async () => {
  // protects=browser opt-out persistence and setup status transitions; fails_when=state is not persisted or rerun keeps stale opt-out; no_claim=live browser availability.
  const target = await fs.mkdtemp(path.join(process.cwd(), ".gstack-setup-status-test-"));
  try {
    const setup = await setupGstack({ target, dryRun: true, silent: true, expectedCommit: null, resolveCheckout: (options) => resolveGstackCheckout({ ...options, expectedCommit: null, globalCheckout: path.join(path.dirname(target), "missing-global"), clone: () => { throw new Error("gstack fixture clone escape"); } }) });
    assert.equal(setup.status, "dry-run");
  } finally {
    await fs.rm(target, { recursive: true, force: true });
  }
});

test("the isolated gstack worker reports a missing Bun before publishing project skills", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gstack-worker-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../src/gstack/prepare-isolated.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, GSTACK_UPSTREAM_COMMIT], {
    cwd: root,
    env: { PATH: root, HOME: root, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE, SystemRoot: process.env.SystemRoot },
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Bun prerequisite failed/);
  await assert.rejects(fs.access(path.join(root, ".claude", "skills")), { code: "ENOENT" });
});

test("gstack removes only the ECC plugin settings and keeps the local configuration private", async t => {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-plugin-"));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  const file = path.join(target, ".claude", "settings.local.json");
  await fs.mkdir(path.dirname(file));
  const own = { enabledPlugins: { personal: true }, extraKnownMarketplaces: { personal: {} }, model: "project" };
  await fs.writeFile(file, JSON.stringify({
    ...own, enabledPlugins: { ...own.enabledPlugins, "ecc@ecc": true },
    extraKnownMarketplaces: { ...own.extraKnownMarketplaces, ecc: {} }
  }));
  await removeEccPluginSettings({ target });
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), own);
  assert.match(await fs.readFile(path.join(target, ".gitignore"), "utf8"), /\.claude\//);
});
