import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { Output } from "../../packages/adapters/output.ts";
import { applyTransaction } from "../../packages/core/transaction/index.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { defaultManifest, jsonBytes, manifestPath } from "../../packages/core/model.ts";

const cli = fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rp-claude-migrate-")));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  execFileSync("git",["init","-q",root]);
  return {root, run(...args) {
    const result = spawnSync(process.execPath,[cli,...args,"--target",root],{encoding:"utf8"});
    if (result.error) throw result.error;
    return result;
  }};
}

test("v1 migration carries explicit disabled attribution and detects local overrides without changing private settings", async t => {
  const {root,run} = await fixture(t);
  const legacy = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
  const v1 = spawnSync(process.execPath,[legacy,"setup","--setup-pipeline","none","--yes","--target",root],{encoding:"utf8"});
  assert.equal(v1.status,0,v1.stderr);
  const shared = path.join(root,".claude/settings.json");
  const local = path.join(root,".claude/settings.local.json");
  const original = await fs.readFile(shared,"utf8");
  const privateSettings = JSON.parse(await fs.readFile(local,"utf8"));
  privateSettings.enabledPlugins = { "ecc@ecc":true, "other@custom":true };
  privateSettings.env.PRIVATE_TEST_KEY = "credential-sentinel";
  await fs.writeFile(local, JSON.stringify(privateSettings));
  const privateBytes = await fs.readFile(local);
  const migrated = run("migrate","--host","claude","--yes","--json");
  assert.equal(migrated.status,0,migrated.stdout);
  assert.deepEqual(await fs.readFile(local),privateBytes);
  assert.equal(await fs.readFile(shared,"utf8"),original);
  const manifest = JSON.parse(await fs.readFile(path.join(root,manifestPath),"utf8"));
  assert.equal(manifest.attribution,"off");
  assert.equal(manifest.policy,"inherit");
  manifest.packs.ecc = {delivery:"standalone",rules:[],rulesEnabled:false,allAgents:false};
  manifest.mcpServers = [];
  await fs.writeFile(path.join(root,manifestPath),jsonBytes(manifest));
  for (const cmd of ["plan","apply"]) {
    const result = run(cmd,"--json","--offline","--on-conflict=backup");
    assert.equal(result.status,2,result.stdout);
    assert.match(result.stdout,/enabledPlugins\.ecc@ecc/);
    assert.doesNotMatch(result.stdout,/credential-sentinel/);
    assert.deepEqual(await fs.readFile(local),privateBytes);
    assert.equal(await fs.readFile(shared,"utf8"),original);
  }
  delete privateSettings.enabledPlugins["ecc@ecc"];
  privateSettings.permissions = {defaultMode:"bypassPermissions"};
  await fs.writeFile(local,JSON.stringify(privateSettings));
  await fs.writeFile(path.join(root,manifestPath),jsonBytes({...manifest,policy:"strict"}));
  const strict = run("apply","--offline","--json");
  assert.equal(strict.status,2,strict.stdout);
  assert.match(strict.stdout,/permissions\.defaultMode/);
  assert.equal(await fs.readFile(shared,"utf8"),original);
  const localAttr = {...privateSettings,attribution:{commit:"custom"}};
  await fs.writeFile(local,JSON.stringify(localAttr));
  await fs.writeFile(path.join(root,manifestPath),jsonBytes(manifest));
  const off = run("plan","--offline","--json");
  assert.equal(off.status,2,off.stdout);
  assert.match(off.stdout,/attribution\.commit/);
});

test("new settings.local.json contributions use private file permissions", {skip:process.platform==="win32"}, async t => {
  const {root} = await fixture(t);
  await applyTransaction(root,[{path:manifestPath,before:null,bytes:jsonBytes(defaultManifest(["claude"]))}]);
  const out = new Output();
  out.config(".claude/settings.local.json","claude",{env:{GSTACK_HOME:"local-state"}},"json");
  const result = await runWorkspace({root,command:"apply",sourceRoot:root,offline:true,dryRun:false,backup:false},async () => out.finish());
  assert.equal(result.status,0);
  assert.equal((await fs.stat(path.join(root,".claude/settings.local.json"))).mode & 0o777,0o600);
});

test("Claude reuses a project-authored instruction import through the complete lifecycle", async t => {
  const {root, run} = await fixture(t);
  const file = path.join(root, "CLAUDE.md");
  const ledger = path.join(root, ".repo-pattern/state/ledger.json");
  const original = "# Team guidance\r\nRead @./AGENTS.md for project rules.\r\n";
  await fs.writeFile(file, original);
  const command = (name, ...args) => {
    const result = run(name, "--offline", "--json", "--yes", ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  command("init", "--host", "claude");
  for (const name of ["apply", "plan", "apply", "doctor"]) {
    command(name);
    assert.equal(await fs.readFile(file, "utf8"), original);
    assert(!Object.hasOwn(JSON.parse(await fs.readFile(ledger)).files, "CLAUDE.md"));
  }
  command("uninstall");
  assert.equal(await fs.readFile(file, "utf8"), original);

  const examples = "# Examples\n`@AGENTS.md`\n~~~~example\n@AGENTS.md\n~~~\n@AGENTS.md\n~~~~\n<!--\n@AGENTS.md\n-->\n    @AGENTS.md\n";
  await fs.writeFile(file, examples);
  command("apply");
  const managed = await fs.readFile(file, "utf8");
  assert.match(managed, /^<!-- repo-pattern:begin -->\n@AGENTS\.md\n/);
  assert(managed.endsWith(examples));
  const own = "See @AGENTS.md for the team's instructions.\n";
  await fs.appendFile(file, own);
  command("apply");
  assert.equal(await fs.readFile(file, "utf8"), examples + own);
  assert(!Object.hasOwn(JSON.parse(await fs.readFile(ledger)).files, "CLAUDE.md"));
  command("uninstall");
  assert.equal(await fs.readFile(file, "utf8"), examples + own);
});

test("standalone ECC requires the project-owned plugin to be disabled and removes its own plugin activation", async t => {
  const {root,run} = await fixture(t);
  const manifest = defaultManifest(["claude"]);
  manifest.packs.ecc = {delivery:"standalone",rules:[],rulesEnabled:false,allAgents:false};
  const settingsFile = path.join(root,".claude/settings.json");
  const configFile = path.join(root,manifestPath);
  await fs.mkdir(path.dirname(settingsFile));
  const own = {enabledPlugins:{"other@team":true}};
  await fs.writeFile(configFile,jsonBytes(manifest));
  const original = JSON.stringify({enabledPlugins:{...own.enabledPlugins,"ecc@ecc":true}});
  await fs.writeFile(settingsFile,original);
  for (const command of ["plan","apply","doctor"]) {
    const result = run(command,"--offline","--json","--on-conflict=backup");
    assert.equal(result.status,command === "doctor" ? 3 : 2,result.stdout);
    assert.match(result.stdout,/enabledPlugins\.ecc@ecc/);
    assert.equal(await fs.readFile(settingsFile,"utf8"),original);
  }
  await fs.writeFile(settingsFile,jsonBytes(own));
  manifest.packs.ecc.delivery = "plugin";
  await fs.writeFile(configFile,jsonBytes(manifest));
  assert.equal(run("apply","--offline","--json").status,0);
  assert.equal(JSON.parse(await fs.readFile(settingsFile)).enabledPlugins["ecc@ecc"],true);
  manifest.packs.ecc.delivery = "standalone";
  await fs.writeFile(configFile,jsonBytes(manifest));
  const transition = run("apply","--offline","--json");
  assert.equal(transition.status,0,transition.stdout);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsFile)),own);
});
