import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { prepareGstack } from "../../packages/packs/gstack-prepare.ts";
import { gstackPin, gstackRuntime, renderGstack, verifyInstallation } from "../../packages/packs/gstack.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { renderWorkspace } from "../../packages/adapters/index.ts";
import { fileURLToPath } from "node:url";
import { defaultManifest, manifestPath, lockPath, ledgerPath } from "../../packages/core/model.ts";
import { Output } from "../../packages/adapters/output.ts";
import { setupGstack } from "../../src/gstack/gstack.mjs";
import { installGstackRuntimeFixture, installGstackRenderedUpstreamSetupFixture, commitGstackFixture } from "../fixtures/fixtures.mjs";

test("gstack planning checks its prerequisites without installing or touching host files", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"v2-gstack-plan-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const manifest = defaultManifest(["claude"]);
  manifest.packs.gstack = true;
  await fs.writeFile(path.join(root,manifestPath),JSON.stringify(manifest));
  await assert.rejects(renderGstack(root,manifest,new Output()),/prepare-gstack/);
  assert.equal((await prepareGstack(root,"",{dryRun:true,offline:false})).steps[0].action,"prepare");
  await assert.rejects(prepareGstack(root,"",{dryRun:false,offline:true}),/offline/);
  assert.deepEqual(await fs.readdir(root),[manifestPath]);
});

test("two gstack clones replay the locked source, preserve user files and keep native paths private", {
  skip: process.platform === "win32" && "The native gstack fixture creates and executes POSIX shell launchers.",
}, async t => {
  const probe = spawnSync("bun", ["--version"], { timeout: 5000 });
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return t.skip("The native gstack fixture requires Bun on PATH.");
  }
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"v2-gstack-native-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const upstream = path.join(root,"upstream");
  await fs.mkdir(path.join(upstream,"autoplan/sections"),{recursive:true});
  await fs.writeFile(path.join(upstream,"SKILL.md"),"# gstack\n");
  await fs.writeFile(path.join(upstream,"autoplan/SKILL.md"),"# Autoplan\nUse ~/.claude/skills/gstack/bin/browse. Read [section](sections/plan.md)\n");
  await fs.writeFile(path.join(upstream,"autoplan/sections/plan.md"),"Plan in stages.\n");
  await installGstackRuntimeFixture(upstream);
  await installGstackRenderedUpstreamSetupFixture(upstream);
  await fs.writeFile(path.join(upstream,".gitignore"),"node_modules/\n*/dist/\n.repo-pattern-runtime/\n");
  execFileSync("git",["init","-q"],{cwd:upstream});
  commitGstackFixture(upstream);
  const revision = execFileSync("git",["rev-parse","HEAD"],{cwd:upstream,encoding:"utf8"}).trim();
  async function installAt(project: string) {
    const runtime = path.join(project, gstackRuntime(revision));
    await fs.mkdir(runtime, {recursive:true});
    const install = await fs.mkdtemp(path.join(runtime, "build-"));
    const checkout = path.join(install, ".claude/skills/gstack");
    await fs.mkdir(path.dirname(checkout), {recursive:true});
    await fs.cp(upstream, checkout, {recursive:true});
    const result = await setupGstack({target:install, silent:true, expectedCommit:revision});
    assert.equal(result.status, "installed", "error" in result ? String(result.error) : undefined);
    const {integrity} = await verifyInstallation(install, revision);
    await fs.writeFile(path.join(runtime, "current.json"), JSON.stringify({instance:path.basename(install),integrity}));
    return install;
  }
  const project = path.join(root, "original");
  execFileSync("git", ["init", "-q", project]);
  const install = await installAt(project);
  const manifest = defaultManifest(["claude"]);
  manifest.packs.gstack = true;
  await fs.writeFile(path.join(project,manifestPath),JSON.stringify(manifest));
  const sources = [{...gstackPin, revision}];
  await fs.writeFile(path.join(project, lockPath), JSON.stringify({schemaVersion:2,sources,artifacts:{}}));
  const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
  const run = (command:"apply"|"plan"|"uninstall", dir = project)=>runWorkspace(
    {root:dir,command,sourceRoot,backup:false,dryRun:false,offline:true},renderWorkspace);
  const local = path.join(project,".claude/skills/autoplan/SKILL.md");
  await fs.mkdir(path.dirname(local),{recursive:true});
  const ignore = path.join(project, ".claude/skills/.gitignore");
  const originalIgnore = "!/autoplan/SKILL.md";
  await fs.writeFile(ignore, originalIgnore);
  await fs.writeFile(local,"Existing skill");
  execFileSync("git", ["add", "-f", ".claude/skills/autoplan/SKILL.md"], {cwd:project});
  await assert.rejects(run("apply"), /tracked by Git/);
  execFileSync("git", ["rm", "-q", "--cached", ".claude/skills/autoplan/SKILL.md"], {cwd:project});
  assert.equal((await run("apply")).status,2);
  assert.equal(await fs.readFile(local,"utf8"),"Existing skill");
  await fs.unlink(local);
  assert.equal((await run("apply")).status,0);
  assert.match(await fs.readFile(local,"utf8"),/Autoplan/);
  assert.equal((await run("plan")).steps.filter(s=>s.action !== "skip").length,0);
  const lock = await fs.readFile(path.join(project, lockPath), "utf8");
  const privateFiles = [".claude/settings.local.json", ".claude/skills/autoplan/SKILL.md"];
  const firstLedger = JSON.parse(await fs.readFile(path.join(project, ledgerPath), "utf8"));
  const userFile = ".claude/skills/autoplan/my-note.md";
  await fs.writeFile(path.join(project, userFile), "team note");
  const ignoreText = await fs.readFile(path.join(project, ".claude/skills/.gitignore"), "utf8");
  assert.match(ignoreText, /autoplan\/SKILL\.md/);
  commitGstackFixture(project);
  const clone = path.join(root, "other clone");
  execFileSync("git", ["clone", "-q", project, clone]);
  assert.equal(await fs.readFile(path.join(clone, userFile), "utf8"), "team note");
  for (const file of privateFiles) await assert.rejects(fs.stat(path.join(clone, file)), {code:"ENOENT"});
  await installAt(clone);
  const bin = process.env.REPO_PATTERN_TEST_BIN ?? path.join(sourceRoot, "bin/repo-pattern.mjs");
  const cli = (command: string) => JSON.parse(execFileSync(process.execPath, [bin, command, "--json", "--offline"], {cwd:clone,encoding:"utf8"}));
  assert.equal(cli("prepare-gstack").steps[0].action, "skip");
  assert.equal(cli("apply").status, 0);
  assert.equal(execFileSync("git", ["show", "HEAD:" + lockPath], {cwd:clone, encoding:"utf8"}), lock);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(clone, lockPath), "utf8")), JSON.parse(lock));
  assert(cli("plan").steps.every((step: {action:string}) => step.action === "skip"));
  assert.equal(cli("doctor").status, 0);
  const secondLedger = JSON.parse(await fs.readFile(path.join(clone, ledgerPath), "utf8"));
  for (const file of privateFiles) {
    assert.equal(JSON.parse(lock).artifacts[file], undefined);
    assert.notEqual(firstLedger.files[file].sha256, secondLedger.files[file].sha256);
  }
  assert.equal(execFileSync("git", ["status", "--porcelain"], {cwd:clone,encoding:"utf8"}), "");
  assert.equal((await run("uninstall")).status,0);
  assert.equal(await fs.readFile(ignore, "utf8"), originalIgnore);
  await assert.rejects(fs.stat(local),{code:"ENOENT"});
  const imported = new Output();
  await renderGstack(install,manifest,imported,{lockedSources:sources,offline:true});
  assert.equal(imported.result.files.length,0);
  assert.equal(imported.result.sources[0].revision,revision);
  await fs.appendFile(path.join(install,".claude/skills/autoplan/SKILL.md"),"Local edit");
  await assert.rejects(run("apply"),/changed|integrity/);
  await assert.rejects(fs.stat(local),{code:"ENOENT"});
});
