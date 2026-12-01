import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { defaultManifest, ledgerPath, lockPath, manifestPath } from "../../packages/core/model.ts";
import { eccPin } from "../../packages/packs/ecc.ts";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, {cwd, stdio:["ignore", "pipe", "pipe"]}).toString().trim();
const run = (root, command, hosts) => runWorkspace({command, root, hosts, sourceRoot, offline:true, dryRun:false, backup:false});
const commit = root => git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");

test("a CRLF clone reuses pinned ECC instruction documents and keeps strict bytes for skill payloads", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-pack-clone-"));
  t.after(() => fs.rm(tmp, {recursive:true, force:true}));
  const project = path.join(tmp, "project"), clone = path.join(tmp, "clone");
  const cacheDir = ".repo-pattern/cache/ECC", cache = path.join(project, cacheDir);
  git(tmp, "init", "-q", project);
  git(project, "config", "core.autocrlf", "false");
  await fs.mkdir(cache, {recursive:true});
  git(cache, "init", "-q");
  git(cache, "config", "core.autocrlf", "false");
  git(cache, "remote", "add", "origin", eccPin.source);
  const files = {
    "agents/planner.md":"---\nname: planner\ndescription: Plan a task.\n---\nProduce a plan.\n",
    "rules/common/quality.md":"# Project rules\nRun tests.\n",
    "skills/tdd-workflow/SKILL.md":"# Test workflow\nWrite a test.\n",
    "skills/tdd-workflow/run.md":"#!/bin/sh\nexit 0\n",
    "skills/tdd-workflow/data.md":Buffer.from([0, 10, 255]),
    "commands/plan.md":"Create a plan.\n",
  };
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(cache, name);
    await fs.mkdir(path.dirname(file), {recursive:true});
    await fs.writeFile(file, bytes);
  }
  git(cache, "add", ".");
  git(cache, "update-index", "--chmod=+x", "skills/tdd-workflow/run.md");
  commit(cache);
  const model = defaultManifest(["claude","codex"]);
  model.packs.ecc = {delivery:"standalone", rules:["common"], allAgents:true};
  await fs.writeFile(path.join(project, manifestPath), JSON.stringify(model));
  await fs.writeFile(path.join(project, lockPath), JSON.stringify({schemaVersion:2, artifacts:{},
    sources:[{...eccPin,revision:git(cache,"rev-parse","HEAD")}]}));
  await fs.writeFile(path.join(project,".gitattributes"), "run.md -text\ndata.md -text\n");
  assert.equal((await run(project, "apply")).status, 0);
  git(project, "add", ".");
  commit(project);
  git(tmp, "clone", "-q", "-c", "core.autocrlf=true", project, clone);
  await fs.cp(cache, path.join(clone, cacheDir), {recursive:true});
  const agentHook = ".claude/hooks/sanitize-agent-input.mjs";
  const documents = [".claude/agents/planner.md", ".codex/agents/planner.toml", ".agents/ecc-rules/common/quality.md",
    ".claude/skills/tdd-workflow/SKILL.md", ".agents/skills/plan/SKILL.md", ".claude/commands/plan.md", agentHook];
  const before = new Map();
  for (const file of documents) {
    const contents = await fs.readFile(path.join(clone,file));
    assert(contents.includes("\r\n"), file);
    before.set(file,contents);
  }
  const partial = path.join(tmp,"partial");
  git(tmp,"clone","-q","-c","core.autocrlf=true",project,partial);
  await fs.cp(cache,path.join(partial,cacheDir),{recursive:true});
  const linkedRule = ".agents/ecc-rules/common/quality.md";
  const codexAgent = ".codex/agents/planner.toml";
  const instructions = await fs.readFile(path.join(partial,"AGENTS.md"));
  await fs.unlink(path.join(partial,linkedRule));
  await fs.unlink(path.join(partial,codexAgent));
  for (const command of ["plan","apply","doctor"]) {
    const selected = await run(partial,command,["claude"]);
    assert.equal(selected.status,0,JSON.stringify(selected));
  }
  assert.deepEqual(await fs.readFile(path.join(partial,"AGENTS.md")),instructions);
  assert.match((await fs.readFile(path.join(partial,linkedRule))).toString(),/Run tests/);
  await assert.rejects(fs.stat(path.join(partial,codexAgent)),{code:"ENOENT"});
  const partialLedger = JSON.parse(await fs.readFile(path.join(partial,ledgerPath)));
  assert.deepEqual(partialLedger.installedHosts,["claude"]);
  assert.equal(partialLedger.files[linkedRule].host,"shared");
  assert(!partialLedger.files["AGENTS.md"]);
  assert.equal((await run(partial,"apply",["codex"])).status,0);
  assert.equal((await run(partial,"uninstall",["codex"])).status,0);
  assert.deepEqual(await fs.readFile(path.join(partial,"AGENTS.md")),instructions);
  assert.match((await fs.readFile(path.join(partial,linkedRule))).toString(),/Run tests/);
  const plan = await run(clone,"plan");
  assert.equal(plan.status, 0, JSON.stringify(plan.steps.filter(s => s.action === "conflict")));
  assert.equal((await run(clone,"apply")).status,0);
  const ledger = JSON.parse(await fs.readFile(path.join(clone,ledgerPath)));
  for (const [file, bytes] of before) {
    assert(!Object.hasOwn(ledger.files,file),file);
    assert.deepEqual(await fs.readFile(path.join(clone,file)),bytes);
  }
  for (const [file, replacement] of [
    [documents[0],Buffer.from("Different instructions.\r\n")],
    [documents[0],Buffer.from(before.get(documents[0]).toString().replace("\r\n", "\n"))],
    [agentHook, Buffer.from(before.get(agentHook).toString().replace("\r\n", "\n"))],
    [".agents/skills/tdd-workflow/run.md",Buffer.from("#!/bin/sh\r\nexit 0\r\n")],
    [".agents/skills/tdd-workflow/data.md",Buffer.from([0,13,10,255])],
  ]) {
    const full = path.join(clone,file), original = await fs.readFile(full);
    await fs.writeFile(full,replacement);
    const changed = await run(clone,"apply");
    assert.equal(changed.status,2,file);
    assert(changed.steps.some(step => step.action === "conflict" && step.path === file));
    assert.deepEqual(await fs.readFile(full),replacement);
    await fs.writeFile(full,original);
  }
  assert.equal((await run(clone,"uninstall")).status,0);
  for (const [file, bytes] of before) assert.deepEqual(await fs.readFile(path.join(clone,file)),bytes);
  const previousLock = JSON.parse(await fs.readFile(path.join(project,lockPath)));
  assert.equal((await run(project,"uninstall",["codex"])).status,0);
  assert.doesNotMatch(await fs.readFile(path.join(project,"AGENTS.md"),"utf8"),/ecc-rules/);
  const partialLock = JSON.parse(await fs.readFile(path.join(project,lockPath)));
  assert.deepEqual(partialLock.sources,previousLock.sources);
  assert.equal(partialLock.artifacts[codexAgent],previousLock.artifacts[codexAgent]);
  assert(!Object.hasOwn(partialLock.artifacts,linkedRule));
  for (const command of ["plan","doctor","apply"]) {
    const replay = await run(project,command,["claude"]);
    assert.deepEqual(replay.steps.filter(step => step.action !== "skip"),[],command);
    assert.equal(replay.status,0,JSON.stringify(replay.findings));
  }
  await assert.rejects(fs.stat(path.join(project,linkedRule)),{code:"ENOENT"});
  assert.equal((await run(project,"apply",["codex"])).status,0);
  assert.match(await fs.readFile(path.join(project,"AGENTS.md"),"utf8"),/ecc-rules/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(project,lockPath))),previousLock);
});
