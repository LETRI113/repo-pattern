import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { defaultManifest, manifestPath, ledgerPath } from "../../packages/core/model.ts";

async function fixture(t, files, hosts = ["claude", "codex"]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rp-v2-owner-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, manifestPath), JSON.stringify(defaultManifest(hosts)));
  const render = async (_r, manifest) => ({
    files: files.filter(f => f.host === "shared" || manifest.hosts.includes(f.host)),
    sources: [], findings: [],
  });
  const run = (command, options = {}) => runWorkspace({
    command, root, sourceRoot: root, offline: true, dryRun: false, backup: false, ...options
  }, render);
  const text = file => fs.readFile(path.join(root, file), "utf8");
  return { root, run, text };
}
const artifact = (p, host, content, format) => ({ path:p, host, owner:"repo-pattern:fixture", bytes:Buffer.from(content), format });

test("a clean clone recognizes checked-in instructions without adopting the existing block", async t => {
  const { root, run, text } = await fixture(t,[artifact("AGENTS.md","shared","shared instruction","block")]);
  await run("apply");
  const before = await text("AGENTS.md");
  await fs.rm(path.join(root, ledgerPath));
  const second = await run("apply");
  assert.deepEqual(second.findings, []);
  assert.equal(second.status, 0);
  const uninstall = await run("uninstall");
  assert.equal(uninstall.status, 0);
  assert.equal(await text("AGENTS.md"), before);
});

test("uninstalling one host keeps instructions needed by the other installed host", async t => {
  const { run, text } = await fixture(t, [
    artifact("AGENTS.md","shared","common","block"),
    artifact(".codex/skills.md","codex","codex","file"),
    artifact(".claude/skills.md","claude","claude","file"),
  ]);
  await run("apply");
  const original = await text("AGENTS.md");
  await run("uninstall",{ hosts:["claude"] });
  assert.equal(await text("AGENTS.md"),original);
  assert.equal(await text(".codex/skills.md"),"codex");
  await assert.rejects(text(".claude/skills.md"), {code:"ENOENT"});
  await run("uninstall", { hosts: ["codex"] });
  await assert.rejects(text("AGENTS.md"), {code:"ENOENT"});
});

test("restoring an original backup requires a conflict decision after user edits", async t => {
  const { root, run, text } = await fixture(t, [artifact(".claude/settings.json","claude",'{"color":"blue"}',"json")]);
  const file = path.join(root, ".claude/settings.json");
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file, '{"color":"green"}');
  assert.equal((await run("apply",{backup:true})).status,0);
  await fs.writeFile(file, '{"color":"blue","user":"keep new work"}');
  assert.equal((await run("uninstall")).status,2);
  assert.equal(JSON.parse(await text(".claude/settings.json")).user,"keep new work");
  assert.equal((await run("uninstall",{ backup:true })).status,0);
  assert.deepEqual(JSON.parse(await text(".claude/settings.json")),{color:"green"});
  const backups = await fs.readdir(path.join(root,".repo-pattern/state/backups"));
  const values = await Promise.all(backups.map(h => text(".repo-pattern/state/backups/" + h)));
  assert(values.some(s => s.includes("keep new work")));
});

test("concurrent manifest edits invalidate an already rendered plan before files are promoted", async t => {
  const f = artifact("AGENTS.md", "shared", "old instructions", "block");
  const { root, text } = await fixture(t, [f]);
  const updated = { ...defaultManifest(["claude"]), instructions: "new instructions" };
  async function render() {
    await fs.writeFile(path.join(root, manifestPath), JSON.stringify(updated));
    return { files: [f], sources: [], findings: [] };
  }
  await assert.rejects(runWorkspace({
    command: "apply", root, sourceRoot: root, offline: true, dryRun: false, backup: false
  }, render), /changed/i);
  assert.deepEqual(JSON.parse(await text(manifestPath)), updated);
  await assert.rejects(text("AGENTS.md"), {code:"ENOENT"});
  await assert.rejects(text(ledgerPath), {code:"ENOENT"});
});

test("merging project settings preserves user-selected private permissions", { skip: process.platform === "win32" }, async t => {
  const f = { ...artifact(".claude/settings.json", "claude", '{"model":"workspace"}', "json"), mode: 0o644 };
  const { root, run } = await fixture(t, [f]);
  const settings = path.join(root, f.path);
  await fs.mkdir(path.dirname(settings));
  await fs.writeFile(settings, '{"color":"violet"}', { mode: 0o600 });
  assert.equal((await run("apply")).status, 0);
  assert.equal((await fs.stat(settings)).mode & 0o777, 0o600);
  assert.equal((await run("uninstall")).status, 0);
  assert.equal((await fs.stat(settings)).mode & 0o777, 0o600);
});

test("editing an input after promotion rolls back output before the transaction can commit", async t => {
  const { applyTransaction } = await import("../../packages/core/transaction/index.ts");
  const { readFileState } = await import("../../packages/core/fs/index.ts");
  const { root, text } = await fixture(t, []);
  const inputs = new Map([[manifestPath, await readFileState(root, manifestPath)]]);
  const writes = [{ path: "AGENTS.md", before: null, bytes: Buffer.from("earlier plan") }];
  await assert.rejects(applyTransaction(root, writes, {
    inputs,
    async onStep(step) {
      if (step === "done") await fs.writeFile(path.join(root, manifestPath), "user edits");
    }
  }), /Plan input changed/);
  assert.equal(await text(manifestPath), "user edits");
  await assert.rejects(text("AGENTS.md"), {code:"ENOENT"});
});

test("refresh and uninstall preserve private modes set after project settings were generated", {skip:process.platform === "win32"}, async t => {
  const file = { ...artifact(".claude/settings.json","claude",'{"color":"blue"}',"json"), mode:0o644 };
  const {root,run,text} = await fixture(t,[file]);
  await run("apply");
  const target = path.join(root,file.path);
  await fs.chmod(target,0o600);
  await fs.writeFile(target,'{"color":"blue","myPrivateSetting":true}');
  assert.equal((await run("apply")).status,0);
  assert.equal((await fs.stat(target)).mode & 0o777,0o600);
  assert.equal((await run("uninstall")).status,0);
  assert.deepEqual(JSON.parse(await text(file.path)),{myPrivateSetting:true});
  assert.equal((await fs.stat(target)).mode & 0o777,0o600);
});

test("partial uninstall never installs newly requested shared files", async t => {
  const files = [
    artifact("AGENTS.md","shared","shared guidance","block"),
    artifact(".claude/managed.md","claude","Claude\n","file"),
    artifact(".codex/managed.md","codex","Codex\n","file")
  ];
  const {run,text} = await fixture(t,files);
  await run("apply");
  files.push(artifact(".repo-pattern/npm/example/package-lock.json","shared","{}\n","file"));
  assert.equal((await run("uninstall",{hosts:["claude"]})).status,0);
  await assert.rejects(text(files.at(-1).path),{code:"ENOENT"});
  assert.equal(await text(".codex/managed.md"),"Codex\n");
});

test("a user's ordered MCP launcher arguments require an explicit replacement decision", async t => {
  const file = artifact(".mcp.json","claude",'{"mcpServers":{"local":{"command":"node","args":["managed-server.js"]}}}',"json");
  const {root,run,text} = await fixture(t,[file]);
  const existing = '{"mcpServers":{"local":{"command":"node","args":["project-server.js"]}}}\n';
  await fs.writeFile(path.join(root,file.path),existing);
  assert.equal((await run("apply")).status,2);
  assert.equal(await text(file.path),existing);
});

test("removing contributed permission entries restores pre-existing empty containers", async t => {
  const file = artifact(".claude/settings.json","claude",'{"permissions":{"deny":["EnterWorktree"]},"hooks":{"PreToolUse":[]}}',"json");
  const {root,run,text} = await fixture(t,[file]);
  const original = {permissions:{deny:[]},hooks:{}};
  await fs.mkdir(path.join(root,".claude"));
  await fs.writeFile(path.join(root,file.path),JSON.stringify(original));
  assert.equal((await run("apply")).status,0);
  assert.equal((await run("apply")).status,0);
  assert.equal((await run("uninstall")).status,0);
  assert.deepEqual(JSON.parse(await text(file.path)),original);
});

test("a pack script requires its executable bit and uninstall restores original permissions", {skip:process.platform === "win32"}, async t => {
  const script = {...artifact(".claude/skills/example/run.sh","claude","#!/bin/sh\nexit 0\n","file"),mode:0o755};
  const {root,run} = await fixture(t,[script]);
  const target = path.join(root,script.path);
  await fs.mkdir(path.dirname(target),{recursive:true});
  for (const original of [script.bytes.toString(), "a user script\n"]) {
    await fs.writeFile(target,original);
    await fs.chmod(target,0o644);
    assert.equal((await run("apply")).status,2);
    assert.equal((await run("apply",{backup:true})).status,0);
    assert.equal((await fs.stat(target)).mode & 0o777,0o755);
    assert.equal((await run("plan")).steps.find(s => s.path === script.path).action,"skip");
    assert.equal((await run("uninstall")).status,0);
    assert.equal((await fs.stat(target)).mode & 0o777,0o644);
    assert.equal(await fs.readFile(target,"utf8"),original);
  }
});
