import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { defaultManifest, jsonBytes, manifestPath } from "../../packages/core/model.ts";

async function workspace(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rp-native-")));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  return root;
}

test("native doctor reports unmanaged commands, skill descriptors and dangling project references without writing", async t => {
  const root = await workspace(t);
  const manifest = defaultManifest(["claude","codex"]);
  manifest.mcpServers = ["echo"];
  await fs.writeFile(path.join(root,manifestPath), jsonBytes(manifest));
  const files = [
    ["AGENTS.md","shared","- .agents/ecc-rules/common/testing.md","block"],
    ["CLAUDE.md","claude","@AGENTS.md","block"],
    [".claude/commands/draft.md","claude","Plan"],
    [".claude/skills/plan/SKILL.md","claude","Plan"],
    [".agents/skills/plan/SKILL.md","codex","Plan"],
    [".agents/ecc-rules/common/testing.md","codex","Test"],
    [".claude/hooks/example.mjs","claude",""],
    [".claude/settings.json","claude",JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:"command",command:'node "$CLAUDE_PROJECT_DIR/.claude/hooks/example.mjs"'}]}]}}),"json"],
    [".mcp.json","claude",JSON.stringify({mcpServers:{echo:{command:"node",args:[".repo-pattern/runtime/mcp/echo/fixture.mjs"]}}}),"json"],
    [".codex/config.toml","codex",'[mcp_servers.echo]\ncommand="node"\nargs=[".repo-pattern/runtime/mcp/echo/fixture.mjs"]\n',"toml"],
  ].map(([file,host,body,format])=>({path:file,host,bytes:Buffer.from(body),format:format??"file",owner:"fixture"}));
  const render = async () => ({files,sources:[],findings:[]});
  const run = command => runWorkspace({root,command,sourceRoot:root,offline:true,backup:false,dryRun:false},render);
  const runtime = path.join(root, ".repo-pattern/runtime/mcp/echo");
  await fs.mkdir(runtime,{recursive:true});
  await fs.writeFile(path.join(runtime,"fixture.mjs"),'import fs from "node:fs";fs.writeFileSync("started","unexpected");');
  assert.equal((await run("apply")).status,0);
  assert.equal((await run("doctor")).status,0);
  const userCommand = path.join(root,".claude/commands/custom.md");
  await fs.writeFile(userCommand, "Personal command");
  const missing = [".claude/skills/plan/SKILL.md",".agents/skills/plan/SKILL.md",".agents/ecc-rules/common/testing.md",".claude/hooks/example.mjs",".repo-pattern/runtime/mcp/echo/fixture.mjs"];
  for (const rel of missing) await fs.unlink(path.join(root,rel));
  const before = await fs.readFile(path.join(root,".repo-pattern/state/ledger.json"));
  const diagnostic = await run("doctor");
  assert.equal(diagnostic.status,3);
  for (const rel of [...missing,".claude/commands/custom.md"]) assert(diagnostic.findings.some(f => f.includes(rel)), rel);
  assert(diagnostic.findings.some(f => f.includes(".codex/config.toml")));
  assert(diagnostic.findings.some(f => f.includes(".mcp.json")));
  assert.deepEqual(diagnostic.hosts.map(r => [r.host,r.skills,r.session]), [["claude",1,"unverified"],["codex",1,"unverified"]]);
  assert.deepEqual(await fs.readFile(path.join(root,".repo-pattern/state/ledger.json")), before);
  assert.equal(await fs.readFile(userCommand,"utf8"),"Personal command");
  await assert.rejects(fs.access(path.join(root,"started")), {code:"ENOENT"});
});

async function exerciseEcho(t, offered, expected) {
  const root = await workspace(t);
  const sandbox = path.join(root,"echo.mjs");
  await fs.copyFile(new URL("../fixtures/mcp-echo.mjs",import.meta.url),sandbox);
  const child = spawn(process.execPath,[sandbox],{cwd:root,env:{},stdio:["pipe","pipe","pipe"]});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const replies = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let seq = 0;
  async function request(method, params) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
    const line = await replies.next();
    assert.equal(line.done,false);
    const response = JSON.parse(line.value);
    assert.equal(response.id,id);
    assert.equal(response.jsonrpc,"2.0");
    assert.equal(response.error,undefined);
    return response.result;
  }
  const initialized = await request("initialize",{protocolVersion:offered,capabilities:{},clientInfo:{name:"repo-pattern-stdio-fixture",version:"1.0.0"}});
  assert.equal(initialized.protocolVersion,expected);
  assert.equal(initialized.serverInfo.name,"repo-pattern-echo");
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
  const {tools} = await request("tools/list",{});
  assert.equal(tools[0].annotations.readOnlyHint,true);
  const response = await request("tools/call",{name:tools[0].name,arguments:{text:"hello from a local fixture"}});
  assert.deepEqual(response.content,[{type:"text",text:"hello from a local fixture"}]);
  child.stdin.end();
  assert.equal((await replies.next()).done,true);
}

for (const [offered, expected] of [
  ["2025-11-25", "2025-11-25"],
  ["2025-06-18", "2025-06-18"],
  ["2024-11-05", "2025-11-25"],
]) {
  test(`local MCP stdio offers ${offered}, negotiates ${expected}, lists and calls echo`,
    {timeout:10000}, t => exerciseEcho(t, offered, expected));
}
