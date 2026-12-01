import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { auditProject } from "../../src/audit.mjs";
import { doctorProject } from "../../src/doctor.mjs";
import { provisionProject } from "../../src/setup/provision.mjs";
import { setupRetryOptions } from "../../src/setup/setup.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));

async function fixture(t) {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-review-"));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  return target;
}

test("an invalid standalone pack restores an empty target", async (t) => {
  const target = await fixture(t);
  await assert.rejects(provisionProject({ sourceRoot, target, eccMode: "standalone",
    ruleMode: "manual", rules: ["missing-pack"], interactiveSetup: true }), /Unknown ECC rule pack/);
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal((await auditProject(target)).state, "EMPTY");
});

test("base setup keeps existing ignore rules and adds only tool paths", async (t) => {
  const target = await fixture(t);
  const file = path.join(target, ".gitignore");
  await fs.writeFile(file, "user-cache/\n");
  await provisionProject({ sourceRoot, target, setupPipeline: "none", interactiveSetup: true });
  const ignored = (await fs.readFile(file, "utf8")).trim().split(/\r?\n/);
  assert(ignored.includes("user-cache/"));
  assert(ignored.includes(".mcp.json"));
  for (const pattern of ["bin/", "build/", "dist/", "target/", "*.db", "AGENTS.md", "CLAUDE.md"]) {
    assert(!ignored.includes(pattern), pattern);
  }
});

test("audit and doctor check configured hook files, command inventory and locked skill descriptors", async (t) => {
  const target = await fixture(t);
  await provisionProject({ sourceRoot, target, setupPipeline: "none", interactiveSetup: true });
  await fs.rm(path.join(target, ".claude/hooks/sanitize-agent-input.mjs"));
  await fs.mkdir(path.join(target, ".claude/commands"));
  await fs.mkdir(path.join(target, ".claude/skills/example"), { recursive: true });
  for (const name of ["owned.md", "custom.md"]) await fs.writeFile(path.join(target, ".claude/commands", name), name);
  const lockFile = path.join(target, ".repo-pattern/.repo-pattern.lock.json");
  const lock = JSON.parse(await fs.readFile(lockFile));
  lock.ecc = { workflowsSyncedBy: "repo-pattern-auto-cache", appliedCommands: ["owned.md"], appliedSkills: ["example"] };
  await fs.writeFile(lockFile, JSON.stringify(lock));
  const audit = await auditProject(target);
  assert.equal(audit.hasOnlyGeneratedAttributionHookFile, false);
  assert.equal(audit.hasManagedEccWorkflows, false);
  let report;
  await assert.rejects(doctorProject(target, { output: { doctor: (value) => { report = value; } } }), /Doctor failed/);
  assert(report.checks.some(row => !row.ok && row.label.includes("SKILL.md")));
});

test("standalone without rules is a healthy mode and plugin retry preserves the chosen mode", async (t) => {
  const target = await fixture(t);
  await provisionProject({ sourceRoot, target, setupPipeline: "ecc", eccMode: "standalone",
    applyRules: false, interactiveSetup: true });
  await doctorProject(target, { silent: true });
  const retry = setupRetryOptions({ setupPipeline: "ecc", eccMode: "plugin",
    mcpConfig: { mcpServers: [] }, ruleConfig: { rules: [], applyRules: false } });
  assert.equal(retry.eccMode, "plugin");
});

test("failed setup preserves concurrent rule edits and restores only the files it removed", async t => {
  const target = await fixture(t);
  const dir = path.join(target, ".claude/rules");
  const commands = path.join(target, ".claude/commands");
  await fs.mkdir(dir, {recursive:true});
  await fs.mkdir(commands);
  await fs.writeFile(path.join(commands, "legacy.md"), "original command");
  await fs.writeFile(path.join(dir,"team.md"), "before");
  await fs.writeFile(path.join(dir,"legacy.md"), "restore");
  let recovery;
  await assert.rejects(provisionProject({sourceRoot, target, setupPipeline:"none", migrate:true, interactiveSetup:true,
    testHooks:{writeClaudeSettings: async () => {
      await fs.mkdir(commands);
      await fs.writeFile(path.join(commands, "new.md"), "new command");
      await fs.mkdir(dir, {recursive:true});
      await fs.writeFile(path.join(dir,"team.md"), "edited");
      await fs.writeFile(path.join(dir,"new.md"), "new");
      throw new Error("later setup failure");
    }}
  }), error => {
    recovery = /Recovery snapshot: ([^\n]+)/.exec(error.message)?.[1];
    return !!recovery && error.message.includes("User edit retained") && error.message.includes("later setup failure");
  });
  t.after(() => fs.rm(recovery, {recursive:true, force:true}));
  assert.equal(await fs.readFile(path.join(dir,"team.md"),"utf8"), "edited");
  assert.equal(await fs.readFile(path.join(dir,"new.md"),"utf8"), "new");
  assert.equal(await fs.readFile(path.join(dir,"legacy.md"),"utf8"), "restore");
  assert.equal(await fs.readFile(path.join(commands, "legacy.md"), "utf8"), "original command");
  assert.equal(await fs.readFile(path.join(commands, "new.md"), "utf8"), "new command");
});

test("a failed refresh keeps user rules and newly created commands", async t => {
  const target = await fixture(t);
  await provisionProject({sourceRoot, target, setupPipeline:"none", interactiveSetup:true});
  const dir = path.join(target, ".claude/rules");
  const commands = path.join(target, ".claude/commands");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "team.md"), "before");
  await assert.rejects(provisionProject({sourceRoot, target, setupPipeline:"none", interactiveSetup:true,
    testHooks:{writeClaudeSettings: async () => {
      await fs.mkdir(commands);
      await fs.writeFile(path.join(commands, "team.md"), "new command");
      await fs.writeFile(path.join(dir, "team.md"), "edited");
      await fs.writeFile(path.join(dir, "new.md"), "new");
      throw new Error("stop before installing rules");
    }}
  }), /Rollback: completed/);
  assert.equal(await fs.readFile(path.join(dir, "team.md"), "utf8"), "edited");
  assert.equal(await fs.readFile(path.join(dir, "new.md"), "utf8"), "new");
  assert.equal(await fs.readFile(path.join(commands, "team.md"), "utf8"), "new command");
});
