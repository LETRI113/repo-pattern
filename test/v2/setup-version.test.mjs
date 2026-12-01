import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installed = process.env.REPO_PATTERN_TEST_BIN ?? fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "rp-release-dispatch-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const pkg = path.join(temp, "package");
  const project = path.join(temp, "project");
  const home = path.join(temp, "home");
  const base = path.dirname(path.dirname(await fs.realpath(installed)));
  await Promise.all([pkg, project, home].map(dir => fs.mkdir(dir)));
  const metadata = JSON.parse(await fs.readFile(path.join(base, "package.json"), "utf8"));
  for (const entry of ["bin", "dist", "mcp", ".claude.example", "src", ".repo-pattern.example.json"]) {
    await fs.cp(path.join(base, entry), path.join(pkg, entry), {recursive:true});
  }
  const fromPackage = createRequire(path.join(base, "package.json"));
  for (const name of Object.keys(metadata.dependencies)) {
    const search = fromPackage.resolve.paths(name);
    let directory;
    for (const modules of search) {
      const candidate = path.join(modules, name);
      if ((await fs.stat(candidate).catch(() => null))?.isDirectory()) { directory = candidate; break; }
    }
    assert(directory, "Installed package is missing " + name);
    const link = path.join(pkg, "node_modules", name);
    await fs.mkdir(path.dirname(link), { recursive:true });
    await fs.symlink(await fs.realpath(directory), link, "junction");
  }
  const env = {...process.env, HOME:home, USERPROFILE:home, GIT_CONFIG_GLOBAL:os.devNull, GIT_CONFIG_NOSYSTEM:"1"};
  assert.equal(spawnSync("git", ["init", "--quiet", "--template="], { cwd:project, env }).status, 0);
  const version = number => fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({...metadata, version:number}));
  const run = (...args) => spawnSync(process.execPath, [path.join(pkg,"bin/repo-pattern.mjs"), ...args], {
    cwd:project, env, encoding:"utf8", timeout:30_000,
  });
  return {project, version, run};
}

test("published package version selects the setup flow and limits its compatibility alias to 2.0", async t => {
  const {project, version, run} = await fixture(t);
  await version("1.2.8");
  const legacyPreview = run("setup", "--dry-run", "--yes");
  assert.equal(legacyPreview.status, 0, legacyPreview.stderr);
  assert.doesNotMatch(legacyPreview.stderr, /deprecated/);
  assert.match(legacyPreview.stdout, /ECC/iu);
  assert.equal(run("setup", "--dry-run", "--yes", "--setup-pipeline", "none").status, 0);
  assert.deepEqual(await fs.readdir(project), [".git"]);

  await version("2.0.0");
  assert.match(run("--help").stdout, /init.*migrate/);
  assert.doesNotMatch(run("--help").stdout, /--setup-pipeline/);
  assert.equal(run("doctor", "--offline", "--json").status, 3);
  assert.equal(run("rules", "--json").status, 1);
  assert.deepEqual(await fs.readdir(project), [".git"]);
  const incompatible = run("setup", "--setup-pipeline", "none", "--json", "--yes");
  assert.equal(incompatible.status, 1, incompatible.stderr);
  assert.match(JSON.parse(incompatible.stdout).findings.join(" "), /--setup-pipeline/);
  assert.deepEqual(await fs.readdir(project), [".git"]);
  const preview = run("setup", "--yes", "--offline", "--dry-run", "--json");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /deprecated.*init.*apply/);
  assert.deepEqual(await fs.readdir(project), [".git"]);
  const created = run("setup", "--yes", "--offline", "--json");
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(JSON.parse(created.stdout).steps, JSON.parse(preview.stdout).steps);
  const manifest = path.join(project, "repo-pattern.config.json");
  const initial = await fs.readFile(manifest, "utf8");
  assert.deepEqual(JSON.parse(initial).hosts, ["claude", "codex"]);
  const ledger = JSON.parse(await fs.readFile(path.join(project, ".repo-pattern/state/ledger.json"), "utf8"));
  assert(ledger.files["CLAUDE.md"]);
  assert.equal(run("doctor", "--json", "--offline").status, 0);

  assert.equal(JSON.parse(run("audit", "--json", "--offline").stdout).status, 0);
  await version("2.1.0");
  assert.doesNotMatch(run("--help").stdout, /Deprecated 2.0 alias/);
  const retired = run("setup", "--json", "--yes");
  assert.equal(retired.status, 1, retired.stderr);
  assert.match(JSON.parse(retired.stdout).findings.join(" "), /init.*apply/);
  assert.equal(await fs.readFile(manifest, "utf8"), initial);
  assert.equal(run("apply", "--json", "--offline").status, 0);
});

test("2.0 setup directs an existing v1 project to the real migration command", async t => {
  const {project, version, run} = await fixture(t);
  await version("2.0.0-rc.1");
  const existing = '{"workflow":"none"}\n';
  const oldFile = path.join(project, ".repo-pattern.json");
  await fs.writeFile(oldFile, existing);
  const attempt = run("setup", "--json", "--yes", "--offline");
  assert.equal(attempt.status, 2, attempt.stderr);
  assert.match(JSON.parse(attempt.stdout).findings.join(" "), /migrate/);
  assert.deepEqual((await fs.readdir(project)).sort(), [".git", ".repo-pattern.json"]);
  const migrated = run("migrate", "--host", "claude", "--json", "--yes", "--offline");
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(await fs.readFile(oldFile, "utf8"), existing);
  const refresh = run("setup", "--json", "--yes", "--offline");
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(project, "repo-pattern.config.json"), "utf8")).hosts, ["claude"]);
});

test("a v1 workspace resumes legacy commands after recovery of a pre-journal writer", async t => {
  const {project, version, run} = await fixture(t);
  await version("1.2.8");
  await fs.writeFile(path.join(project, ".repo-pattern.json"), JSON.stringify({workflow:"none"}));
  const lock = new URL("../../packages/core/transaction/lock.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e",
    `import {claimWorkspace} from ${JSON.stringify(lock)}; await claimWorkspace(process.cwd()); process.exit(73);`],
    {cwd:project, encoding:"utf8"});
  assert.equal(child.status, 73, child.stderr);
  assert.equal(run("rules", "--dry-run").status, 2);
  const recovery = run("recover", "--json");
  assert.equal(recovery.status, 0, recovery.stderr);
  const preview = run("rules", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Selected ECC rules/i);
  await fs.access(path.join(project, ".repo-pattern.json"));
  await assert.rejects(fs.stat(path.join(project, "repo-pattern.config.json")), {code:"ENOENT"});

  const transactions = path.join(project, ".repo-pattern/state/txn");
  await fs.mkdir(transactions, {recursive:true});
  await fs.writeFile(path.join(transactions, "unknown-record"), "");
  assert.equal(run("rules", "--dry-run").status, 2);
});
