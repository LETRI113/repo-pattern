import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { defaultManifest, ledgerPath, manifestPath } from "../../packages/core/model.ts";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

async function replayClone(t, files, initialToml, render) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "rp-clone-eol-"));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const source = path.join(base, "upstream");
  const clone = path.join(base, "clone");
  git(base, "init", "-q", source);
  git(source, "config", "core.autocrlf", "false");
  await fs.writeFile(path.join(source, manifestPath), JSON.stringify({...defaultManifest(["claude", "codex"]), policy: "strict", attribution: "off"}));
  await fs.mkdir(path.join(source, ".codex"));
  await fs.writeFile(path.join(source, ".codex/config.toml"), initialToml);
  const run = (root, command) => runWorkspace({root, sourceRoot, command, offline: true, backup: false, dryRun: false}, render);
  assert.equal((await run(source, "apply")).status, 0);
  git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "shared project");
  git(base, "clone", "-q", "-c", "core.autocrlf=true", source, clone);

  await assert.rejects(fs.stat(path.join(clone, ledgerPath)), {code: "ENOENT"});
  const original = new Map();
  for (const [name] of files) {
    const bytes = await fs.readFile(path.join(clone, name));
    assert(bytes.includes("\r\n"), name);
    original.set(name, bytes);
  }
  const planned = await run(clone, "plan");
  assert.equal(planned.status, 0, JSON.stringify(planned.steps));
  assert.equal((await run(clone, "apply")).status, 0);
  const ledger = JSON.parse(await fs.readFile(path.join(clone, ledgerPath), "utf8"));
  for (const [name, change] of files) {
    assert(!Object.hasOwn(ledger.files, name), name);
    const file = path.join(clone, name);
    const bytes = original.get(name);
    assert.deepEqual(await fs.readFile(file), bytes);
    const changed = bytes.toString().replace(change, "user-change");
    assert.notEqual(changed, bytes.toString());
    await fs.writeFile(file, changed);
    const result = await run(clone, "apply");
    assert.equal(result.status, 2);
    assert(result.steps.some(step => step.action === "conflict" && step.path === name));
    assert.equal(await fs.readFile(file, "utf8"), changed);
    await fs.writeFile(file, bytes);
  }
  assert.equal((await run(clone, "uninstall")).status, 0);
  for (const [name, bytes] of original) assert.deepEqual(await fs.readFile(path.join(clone, name)), bytes);
}

test("a CRLF clone preserves committed instructions, config and generated hooks without claiming them", async t => {
  await replayClone(t, [
    ["AGENTS.md", "Follow the repository"],
    ["CLAUDE.md", "@AGENTS.md"],
    [".codex/config.toml", "read-only"],
    [".claude/hooks/remove-generated-attribution.mjs", "generated-attribution-removal"],
  ], '# Keep my policy\napproval_policy = "on-request"\n');
});

test("a CRLF clone preserves generated TOML fragments in a user table", async t => {
  const name = ".codex/config.toml";
  const render = async () => ({files: [{path: name, owner: "repo-pattern:fixture", host: "codex", format: "toml",
    bytes: Buffer.from('[mcp_servers.echo]\nenv_vars = ["EXTRA"]\ncommand = "node"\n')}], findings: [], sources: []});
  await replayClone(t, [[name, '"EXTRA"']], '[mcp_servers.echo]\nenv_vars = ["USER"] # keep\n', render);
});
