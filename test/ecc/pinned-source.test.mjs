import "../fixtures/offline-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { applyEccRules } from "../../src/ecc/rules.mjs";
import { ECC_REPO_URL, ensureEccCache } from "../../src/ecc/ecc-source.mjs";
import { withVerifiedEccTree } from "../../src/ecc/ecc-verified-tree.mjs";
import { writeEccGitFixture } from "../fixtures/fixtures.mjs";

test("offline staging verifies every source surface and captures the exact bytes it checked", async t => {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "ecc-pinned-"));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  await assert.rejects(() => ensureEccCache(target, { offline: true }), /Offline ECC cache missing/);
  const cache = await writeEccGitFixture(target);
  const paths = ["commands/plan.md", ".claude/commands/demo.md", "skills/tdd-workflow/SKILL.md", "skills/tdd-workflow/tool.js"];
  const git = (...args) => execFileSync("git", args, { cwd: cache, encoding: "utf8" }).trim();
  for (const file of paths) {
    await fs.mkdir(path.dirname(path.join(cache, file)), { recursive: true });
    await fs.writeFile(path.join(cache, file), "reviewed\n");
  }
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "pinned fixture");
  const revision = git("rev-parse", "HEAD");
  assert.equal(await ensureEccCache(target, { offline: true, revision }), cache);
  for (const file of paths) {
    await fs.writeFile(path.join(cache, file), "modified\n");
    await assert.rejects(() => applyEccRules({ target, offline: true, eccRevision: revision, eccMode: "standalone" }), /pinned Git tree/);
    await assert.rejects(() => fs.access(path.join(target, ".claude")), { code: "ENOENT" });
    await fs.writeFile(path.join(cache, file), "reviewed\n");
  }
  await withVerifiedEccTree(cache, revision, async source => {
    await fs.writeFile(path.join(cache, paths[0]), "later edit\n");
    assert.equal(await fs.readFile(path.join(source, paths[0]), "utf8"), "reviewed\n");
  });
});

test("a cold fetch installs the exact detached revision and discards an incomplete stage", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ecc-cold-fetch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const upstream = await writeEccGitFixture(path.join(root, "publisher"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const revision = git(upstream, "rev-parse", "HEAD");
  const url = "url." + upstream + ".insteadOf";
  // The offline guard isolates the Git config and permits only file transport.
  git(upstream, "config", "--global", url, ECC_REPO_URL);
  t.after(() => git(os.tmpdir(), "config", "--global", "--unset-all", url));
  const project = path.join(root, "consumer");
  const empty = path.join(root, "missing");
  const cache = await ensureEccCache(project, { revision, silent: true });
  assert.equal(git(cache, "rev-parse", "HEAD"), revision);
  assert.equal(git(cache, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  assert.equal(await ensureEccCache(project, { revision, offline: true }), cache);
  await assert.rejects(ensureEccCache(empty, { revision: "0".repeat(40), silent: true }), /Could not sync ECC rules/);
  assert.deepEqual(await fs.readdir(path.join(empty, ".repo-pattern/cache")), []);
});
