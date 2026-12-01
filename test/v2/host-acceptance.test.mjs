import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

test("the offline host acceptance fixture provides locally executable tools and native discovery inputs", async t => {
  const generator = fileURLToPath(new URL("../../scripts/host-acceptance.mjs", import.meta.url));
  const root = execFileSync(process.execPath, [generator], {encoding: "utf8"}).trim();
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const read = relative => fs.readFile(path.join(root, relative), "utf8");
  assert.match(await read("AGENTS.md"), /root-[0-9a-f]{12}/);
  assert.match(await read("packages/example/AGENTS.md"), /nested-[0-9a-f]{12}/);
  assert.match(await read("CLAUDE.local.md"), /claude-local-[0-9a-f]{12}/);
  for (const host of [".agents", ".claude"]) assert.match(await read(host + "/skills/acceptance-skill/SKILL.md"), /skill-[0-9a-f]{12}/);
  const agent = parse(await read(".codex/agents/acceptance-reader.toml"));
  assert((await read(".claude/agents/acceptance-reader.md")).includes(agent.developer_instructions));
  const codex = parse(await read(".codex/config.toml"));
  const claude = JSON.parse(await read(".mcp.json")).mcpServers["acceptance-echo"];
  assert.equal(codex.sandbox_mode, "read-only");
  assert.deepEqual({...codex.mcp_servers["acceptance-echo"]}, {...claude, env_vars: []});
  assert.equal(claude.command, process.execPath);
  assert.equal(await fs.readFile(claude.args[0], "utf8"), await fs.readFile(new URL("../fixtures/mcp-echo.mjs", import.meta.url), "utf8"));
  const hook = JSON.parse(await read(".claude/settings.json")).hooks.PreToolUse[0].hooks[0];
  assert.deepEqual(JSON.parse(await read(".codex/hooks.json")).hooks.PreToolUse[0].hooks[0], hook);
  assert.equal(await fs.stat(path.join(root, "acceptance-hook.log")).catch(() => null), null);
  execFileSync(process.execPath, [path.join(root, "acceptance-hook.mjs"), "first"], {
    cwd: path.join(root, "packages/example"), input: "{}\n", env: {}
  });
  assert.equal(await read("acceptance-hook.log"), "first\n");
});
