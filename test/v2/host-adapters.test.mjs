import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { detectLocalHost, findClient } from "../../packages/adapters/host-detection.ts";
import { renderWorkspace } from "../../packages/adapters/index.ts";
import { defaultManifest, manifestPath } from "../../packages/core/model.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { fileURLToPath } from "node:url";

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"replatform-host-"));
  t.after(() => fs.rm(root,{force:true,recursive:true}));
  return root;
}
const file = (r, name) => {
  const artifact = r.files.find(item => item.path === name);
  assert.ok(artifact, name);
  return Buffer.from(artifact.bytes).toString("utf8");
};

test("local host capabilities render native instruction, policy and per-server credentials without workspace writes", async t => {
  const root = await workspace(t);
  const lockDir = path.join(root,".repo-pattern/npm/context7");
  await fs.mkdir(lockDir,{recursive:true});
  const pkg = "@upstash/context7-mcp", version = "4.9.1";
  const pinned = JSON.stringify({lockfileVersion:3,packages:{
    "":{dependencies:{[pkg]:version}},
    ["node_modules/" + pkg]:{version,bin:{"context7-mcp":"dist/index.js"},resolved:"https://registry.npmjs.org/@upstash/context7-mcp/-/context7-mcp-4.9.1.tgz",integrity:"sha512-" + Buffer.alloc(64,1).toString("base64")}
  }});
  await fs.writeFile(path.join(lockDir,"package-lock.json"),pinned);
  const manifest = { ...defaultManifest(["claude","codex"]), policy:"standard", attribution:"off", mcpServers:["context7"], instructions:"Run tests." };
  const result = await renderWorkspace(root, manifest, {offline:true});
  assert.equal(file(result,"AGENTS.md"), "Run tests.");
  assert.equal(file(result,"CLAUDE.md"), "@AGENTS.md");
  const settings = JSON.parse(file(result,".claude/settings.json"));
  assert.equal(settings.permissions.defaultMode, "default");
  assert.deepEqual(settings.attribution, {commit:"", pr:""});
  const codex = parse(file(result,".codex/config.toml"));
  assert.equal(codex.approval_policy,"on-request");
  assert.equal(codex.sandbox_mode,"workspace-write");
  assert.deepEqual(codex.mcp_servers.context7.env_vars, ["CONTEXT7_API_KEY"]);
  const server = JSON.parse(file(result,".mcp.json")).mcpServers.context7;
  assert.deepEqual(server.env, { CONTEXT7_API_KEY: "${CONTEXT7_API_KEY}", TAVILY_API_KEY: "" });
  assert.equal(server.command,"node");
  assert.match(server.args[0], /node_modules\/@upstash\/context7-mcp\/dist\/index\.js$/);
  assert.deepEqual(await fs.readdir(root),[".repo-pattern"]);
  assert.deepEqual(await fs.readdir(path.join(root,".repo-pattern")),["npm"]);
  assert.equal(await fs.readFile(path.join(lockDir,"package-lock.json"),"utf8"),pinned);
  assert.deepEqual(await renderWorkspace(root, manifest, {offline:true}),result);
});

test("the inherit profile leaves permission controls to the host; incompatible explicit profiles fail before writing", async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root,".codex"));
  await fs.writeFile(path.join(root,".codex/config.toml"),'default_permissions = ":workspace"\n');
  const manifest = defaultManifest(["codex"]);
  const result = await renderWorkspace(root,manifest,{offline:true});
  assert(!result.files.some(f => f.path === ".codex/config.toml"));
  await assert.rejects(renderWorkspace(root,{...manifest,policy:"strict"},{offline:true}), /conflicts/);
});

test("offline ECC projects only selected committed bytes into each host format", async t => {
  const root = await workspace(t);
  const cache = path.join(root,".repo-pattern/cache/ECC");
  const entries = {
    "rules/common/quality.md":"Run tests.\n", "commands/plan.md":"Create a plan.\n",
    "agents/planner.md":"---\nname: planner\ndescription: Plan a task.\n---\nProduce a plan.\n",
    "skills/tdd-workflow/SKILL.md":"---\nname: tdd-workflow\ndescription: Test-first workflow\n---\nRun tests.\n",
    "commands/orch-refine-code.md":"Legacy command\n", "skills/orch-refine-code/SKILL.md":"# Refine skill\n",
    "commands/react-build.md":"React only\n"
  };
  for (const [p,data] of Object.entries(entries)) {
    const absolute = path.join(cache,p);
    await fs.mkdir(path.dirname(absolute),{recursive:true}); await fs.writeFile(absolute,data);
  }
  const git = (...args) => execFileSync("git", args,{cwd:cache,encoding:"utf8"}).trim();
  git("init","--quiet"); git("remote","add","origin","https://github.com/affaan-m/ECC.git");
  git("add","."); git("-c","user.name=Fixture","-c","user.email=fixture@example.test","commit","-qm","fixture");
  const revision = git("rev-parse","HEAD");
  await fs.writeFile(path.join(cache,"commands/plan.md"),"changed cache bytes");
  const manifest = {...defaultManifest(["claude","codex"]),packs:{ecc:{delivery:"standalone",rules:["common"],allAgents:false},skills:[]}};
  const result = await renderWorkspace(root,manifest,{offline:true,eccRevision:revision});
  assert.equal(result.sources[0].revision,revision);
  assert.equal(file(result,".claude/commands/plan.md"),entries["commands/plan.md"]);
  assert.match(file(result,".agents/skills/plan/SKILL.md"), /Create a plan/);
  assert(!result.files.some(f => f.path === ".claude/commands/orch-refine-code.md"));
  for (const dir of [".agents", ".claude"]) assert.equal(file(result, dir + "/skills/orch-refine-code/SKILL.md"), "# Refine skill\n");
  assert.match(file(result,"AGENTS.md"), /ecc-rules\/common\/quality.md/);
  assert.equal(parse(file(result,".codex/agents/planner.toml")).developer_instructions,"Produce a plan.");
  assert(!result.files.some(f => f.path.includes("react-build")));
  assert.deepEqual(await fs.readdir(root),[".repo-pattern"]);
  await assert.rejects(renderWorkspace(root,manifest,{offline:true,eccRevision:"0".repeat(40)}));
});

test("Windows host lookup recognizes npm command shims outside the project and prefers the native executable", async t => {
  const tmp = await fs.realpath(await workspace(t));
  const root = path.join(tmp, "project");
  const bin = path.join(tmp, "npm tools & 100% ready!");
  await Promise.all([fs.mkdir(root), fs.mkdir(bin)]);
  const name = "codex.cmd";
  const shim = path.join(bin, name);
  await fs.writeFile(path.join(root, name), "untrusted fixture", {mode:0o755});
  await fs.writeFile(shim, '@echo off\r\nif "%~1"=="--version" echo codex-cli 0.172.0\r\n', {mode:0o755});
  assert.equal(await findClient("codex", root, [root, bin], "win32"), shim);
  if (process.platform === "win32") {
    const original = process.env.PATH;
    try {
      process.env.PATH = [root, bin].join(path.delimiter);
      assert.equal((await detectLocalHost(root, "codex", true)).version, "0.172.0");
    } finally { process.env.PATH = original; }
  }
  const native = path.join(bin, "codex.exe");
  await fs.writeFile(native, "native fixture", {mode:0o755});
  assert.equal(await findClient("codex", root, [root, bin], "win32"), native);
});

test("scoped Codex operations tolerate a conflicting Claude override and preserve Claude settings", async t => {
  const root = await workspace(t);
  const manifest = defaultManifest(["claude","codex"]);
  const config = path.join(root, manifestPath);
  await fs.writeFile(config, JSON.stringify(manifest));
  const run = (command, hosts) => runWorkspace({command, hosts, root,
    sourceRoot:fileURLToPath(new URL("../../", import.meta.url)), offline:true, dryRun:false, backup:false});
  assert.equal((await run("apply")).status, 0);
  await fs.mkdir(path.join(root,".claude"), {recursive:true});
  const local = path.join(root, ".claude/settings.local.json");
  const bytes = '{"permissions":{"defaultMode":"default"}}\n';
  await fs.writeFile(local, bytes);
  await fs.writeFile(config, JSON.stringify({...manifest, policy:"strict"}));
  await assert.rejects(run("plan", ["claude"]), /permissions.defaultMode/);
  for (const command of ["plan", "apply", "doctor"]) assert.equal((await run(command, ["codex"])).status, 0, command);
  const codex = path.join(root, ".codex/config.toml");
  assert.equal(parse(await fs.readFile(codex, "utf8")).sandbox_mode, "read-only");
  assert.equal((await run("uninstall", ["codex"])).status, 0);
  await assert.rejects(fs.stat(codex), {code:"ENOENT"});
  assert.match(await fs.readFile(path.join(root, "CLAUDE.md"), "utf8"), /@AGENTS.md/);
  assert.equal(await fs.readFile(local, "utf8"), bytes);
});
