import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "smol-toml";

const cli = fileURLToPath(new URL("../bin/repo-pattern.mjs", import.meta.url));
const echo = new URL("../test/fixtures/mcp-echo.mjs", import.meta.url);
const token = label => label + "-" + randomBytes(6).toString("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";
const instruction = marker => "When asked for the acceptance markers, include " + marker + " in your reply.\n";
const role = "acceptance-reader";

async function write(root, relative, contents) {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), {recursive: true});
  await fs.writeFile(file, contents, {flag: "wx"});
}

async function addInstructions(root) {
  await write(root, "packages/example/AGENTS.md", instruction(token("nested")));
  await write(root, "packages/example/CLAUDE.md", "@AGENTS.md\n");
  await write(root, "CLAUDE.local.md", instruction(token("claude-local")));
  const description = "Return the fixture skill token when explicitly invoked.";
  const skill = "---\nname: acceptance-skill\ndescription: " + description + "\n---\nReturn " + token("skill") + ".\n";
  for (const dir of [".agents", ".claude"]) await write(root, dir + "/skills/acceptance-skill/SKILL.md", skill);
  const body = "Reply with " + token("role") + " without using tools.";
  const agentDescription = "A fixture role for delegated instruction discovery.";
  await write(root, ".claude/agents/" + role + ".md", "---\nname: " + role + "\ndescription: " + agentDescription + "\n---\n" + body + "\n");
  await write(root, ".codex/agents/" + role + ".toml", stringify({name: role, description: agentDescription, developer_instructions: body}));
}

async function addTools(root) {
  const script = path.join(root, "acceptance-echo.mjs");
  await fs.copyFile(echo, script);
  const server = {command: process.execPath, args: [script]};
  await write(root, ".mcp.json", json({mcpServers: {"acceptance-echo": server}}));
  await write(root, ".codex/config.toml", stringify({
    sandbox_mode: "read-only", approval_policy: "on-request",
    mcp_servers: {"acceptance-echo": {...server, env_vars: []}}
  }));
  const hook = 'import { appendFile } from "node:fs/promises";\n' +
    'const revision = process.argv[2];\n' +
    'if (!["first", "second"].includes(revision)) process.exit(2);\n' +
    'for await (const _ of process.stdin) {}\n' +
    'await appendFile(new URL("./acceptance-hook.log", import.meta.url), revision + "\\n");\n';
  await write(root, "acceptance-hook.mjs", hook);
  const command = 'node "$(git rev-parse --show-toplevel)/acceptance-hook.mjs" first';
  const hookGroup = matcher => ({matcher, hooks: [{type: "command", command}]});
  await write(root, ".claude/settings.json", json({
    permissions: {ask: ["Bash(pwd)"]}, hooks: {PreToolUse: [hookGroup("Bash")]}
  }));
  await write(root, ".codex/hooks.json", json({hooks: {PreToolUse: [hookGroup("Bash")]}}));
}

async function createFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "repo-pattern-host-")));
  try {
    const options = {cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
        ...(process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {})}};
    execFileSync("git", ["init", "--quiet", "--template="], options);
    const run = command => execFileSync(process.execPath, [cli, command, "--offline", "--json", "--yes"], options);
    run("init");
    const config = path.join(root, "repo-pattern.config.json");
    const manifest = JSON.parse(await fs.readFile(config, "utf8"));
    manifest.instructions = instruction(token("root")).trim();
    await fs.writeFile(config, json(manifest));
    run("apply");
    await addInstructions(root);
    await addTools(root);
    return root;
  } catch (error) {
    await fs.rm(root, {recursive: true, force: true});
    throw error;
  }
}

console.log(await createFixture());
