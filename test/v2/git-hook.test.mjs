import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
const trailer = "Co-Authored-By: Claude <noreply@anthropic.com>";
function run(command, args, cwd, status = 0) {
  const child = spawnSync(command, args, { cwd, encoding:"utf8" });
  assert.equal(child.status, status, child.stderr + child.stdout);
  return child.stdout;
}

test("Git hook is explicitly installed and reversible and reads only the current worktree's staged v2 lock", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rp-v2-git-hook-"));
  t.after(() => fs.rm(tmp, {recursive:true,force:true}));
  const root = path.join(tmp,"project");
  const linked = path.join(tmp,"other branch");
  await fs.mkdir(root);
  const git = (...args) => run("git",args,root);
  const command = (...args) => JSON.parse(run(process.execPath,[cli,...args,"--yes","--json"],root));
  const message = cwd => {
    run("git", ["commit", "--allow-empty","-qm","Subject","-m",trailer], cwd);
    return run("git",["log","-1","--format=%B"],cwd);
  };
  git("init","-q");
  git("config","user.name","Hook Test");
  git("config","user.email","fixture@example.invalid");
  git("commit","--allow-empty","-qm","Initial");
  git("worktree","add","-q","-b","legacy",linked);
  command("init","--host","codex");
  const configPath = path.join(root,"repo-pattern.config.json");
  const manifest = JSON.parse(await fs.readFile(configPath));
  manifest.attribution = "off";
  await fs.writeFile(configPath, JSON.stringify(manifest));
  command("apply");
  const hookPath = path.join(root,".git/hooks/commit-msg");
  await assert.rejects(fs.access(hookPath),{code:"ENOENT"});
  // Executing an existing extensionless shell script requires a POSIX executable.
  // Git for Windows still exercises setup, removal and policy from each worktree.
  const original = process.platform === "win32" ? null : "#!/bin/sh\nexit 0\n";
  if (original) await fs.writeFile(hookPath, original, {mode:0o755});
  const originalMode = original ? (await fs.stat(hookPath)).mode : null;
  command("install-git-hook","--dry-run");
  if (original) assert.equal(await fs.readFile(hookPath,"utf8"),original);
  else await assert.rejects(fs.access(hookPath), {code:"ENOENT"});
  assert.equal(command("install-git-hook").steps[0].action,"installed");
  assert.equal(command("install-git-hook").steps[0].action,"managed");
  assert(message(root).includes(trailer));
  git("add",".repo-pattern/lock.json");
  assert(!message(root).includes(trailer));
  assert(message(linked).includes(trailer));
  await fs.writeFile(path.join(root,".repo-pattern/lock.json"), '{"schemaVersion":2,"attribution":"inherit"}');
  assert(!message(root).includes(trailer));
  command("remove-git-hook","--dry-run");
  assert(!message(root).includes(trailer));
  assert.equal(command("remove-git-hook").steps[0].action,"removed");
  if (original) assert.equal(await fs.readFile(hookPath,"utf8"),original);
  else await assert.rejects(fs.access(hookPath), {code:"ENOENT"});
  if (original) assert.equal((await fs.stat(hookPath)).mode,originalMode);
  assert(message(root).includes(trailer));
  git("config","core.hooksPath",".husky");
  const response = run(process.execPath,[cli,"install-git-hook","--json"],root,2);
  assert.match(JSON.parse(response).steps[0].reason,/hook manager/);
  await assert.rejects(fs.access(path.join(root,".husky")), {code:"ENOENT"});
});
