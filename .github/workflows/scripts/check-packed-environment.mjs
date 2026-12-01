import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { parse as parseToml } from "smol-toml";

const servers = [
  { id: "context7", pkg: "@upstash/context7-mcp", key: "CONTEXT7_API_KEY" },
  { id: "tavily", pkg: "tavily-mcp", key: "TAVILY_API_KEY" },
];
const markers = servers.map(({key}) => process.env[key]);
assert(markers.every(value => /^repo-pattern-fixture-[0-9a-f]{48}$/.test(value ?? "")),
  "Provide two fresh test markers with the CI fixture format");
assert(new Set(markers).size === servers.length, "Each server needs a distinct test marker");

function checkBytes(label, bytes) {
  for (const marker of markers) assert(!bytes.includes(marker), `Fixture value found in ${label}`);
}

async function checkTree(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    checkBytes("generated filename", entry.name);
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await checkTree(file);
    else if (entry.isFile()) checkBytes(file, await fs.readFile(file));
    else if (entry.isSymbolicLink()) checkBytes("link target", await fs.readlink(file));
    else throw new Error("Unexpected fixture file type");
  }
}

function run(command, args, cwd, env) {
  const proc = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 90_000 });
  if (proc.error) throw proc.error;
  checkBytes("command stdout", proc.stdout);
  checkBytes("command stderr", proc.stderr);
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  return proc.stdout;
}

function npm(args, cwd, env) {
  const flags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--logs-max=0"];
  if (process.platform === "win32") {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return run(process.execPath, [cli, ...args, ...flags], cwd, env);
  }
  return run("npm", [...args, ...flags], cwd, env);
}

// Use the shipped server definitions with tiny packages pinned to an unmistakable
// fixture version in this workspace's isolated cache. No registry is contacted.
async function seedRuntime({id, pkg}, root, project, env) {
  const version = "0.0.0-env-fixture";
  const dir = path.join(root, id);
  await fs.mkdir(dir);
  const bin = { [id]: "fixture.mjs" };
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({name:pkg, version, bin}));
  await fs.writeFile(path.join(dir, "fixture.mjs"), "#!/usr/bin/env node\n");
  const [packed] = JSON.parse(npm(["pack", "--json"], dir, env));
  npm(["cache", "add", "./" + packed.filename], dir, env);
  const resolved = "https://registry.npmjs.org/" + pkg + "/-/" + packed.filename;
  const lock = JSON.stringify({lockfileVersion:3, packages:{
    "":{dependencies:{[pkg]:version}},
    ["node_modules/" + pkg]:{version, bin, resolved, integrity:packed.integrity},
  }}, null, 2) + "\n";
  const target = path.join(project, ".repo-pattern", "npm", id);
  await fs.mkdir(target, {recursive:true});
  await fs.writeFile(path.join(target, "package-lock.json"), lock);
  return {name:"mcp:" + id, source:"npm:" + pkg, revision:version,
    integrity:"sha256:" + createHash("sha256").update(lock).digest("hex")};
}

async function runFixture(root, cli) {
  const project = path.join(root, "project");
  await fs.mkdir(project);
  const env = {HOME:root, USERPROFILE:root, npm_config_cache:path.join(root, "npm-cache"),
    GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:devNull};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", ...servers.map(s => s.key)]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  run("git", ["init", "--quiet", "--template="], project, env);
  const invoke = (command, flags = []) => run(process.execPath, [cli, command, "--offline", "--yes", ...flags], project, env);
  assert.equal(JSON.parse(invoke("init", ["--host", "claude,codex", "--json"])).status, 0);
  const manifestPath = path.join(project, "repo-pattern.config.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  await fs.writeFile(manifestPath, JSON.stringify({...manifest, mcpServers:servers.map(s => s.id)}));
  const sources = [];
  for (const server of servers) sources.push(await seedRuntime(server, root, project, env));
  await fs.writeFile(path.join(project, ".repo-pattern/lock.json"),
    JSON.stringify({schemaVersion:2, sources, artifacts:{}, attribution:manifest.attribution}));
  for (const command of ["plan", "apply", "doctor"]) {
    const result = JSON.parse(invoke(command, ["--json"]));
    assert.equal(result.status, 0);
    await checkTree(project);
  }
  invoke("plan", ["--verbose"]);
  invoke("doctor", ["--verbose"]);
  const claude = JSON.parse(await fs.readFile(path.join(project, ".mcp.json"), "utf8")).mcpServers;
  const codex = parseToml(await fs.readFile(path.join(project, ".codex/config.toml"), "utf8")).mcp_servers;
  for (const {id, key} of servers) {
    assert.deepEqual(claude[id].env, Object.fromEntries(servers.map(s => [s.key, s.key === key ? "${" + key + "}" : ""])));
    assert.deepEqual(codex[id].env_vars, [key]);
  }
}

const [archive, packLog] = process.argv.slice(2);
assert(archive && packLog && process.env.REPO_PATTERN_TEST_BIN, "Expected tarball, npm pack log and installed CLI path");
checkBytes("npm tarball headers or file contents", gunzipSync(await fs.readFile(archive)));
checkBytes("npm pack log", await fs.readFile(packLog));
const root = await fs.mkdtemp(path.join(tmpdir(), "repo-pattern-env-"));
try {
  await runFixture(root, path.resolve(process.env.REPO_PATTERN_TEST_BIN));
  console.log("Verified two MCP environment markers across packed bytes, CLI output and workspace files.");
} finally {
  await fs.rm(root, {recursive:true, force:true});
}
