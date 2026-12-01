import "../fixtures/offline-guard.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auditProject } from "../../src/audit.mjs";
import { ECC_REPO_URL, applyEccRules, clearEccRules } from "../../src/ecc/rules.mjs";
import { selectCuratedEntries, selectEccWorkflowBundle } from "../../src/ecc/ecc-workflows.mjs";
import { provisionFixture } from "../fixtures/ecc-runtime.mjs";

async function fixture(t) {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "ecc-ownership-"));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  const cache = path.join(target, ".repo-pattern", "cache", "ECC");
  async function write(relative, content) {
    const file = path.join(target, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  for (const relative of ["rules/common/rule.md", "commands/plan.md", "agents/planner.md", "skills/tdd-workflow/SKILL.md", "skills/api-design/SKILL.md"]) {
    await write(path.relative(target, path.join(cache, relative)), relative);
  }
  const git = (...args) => execFileSync("git", args, { cwd: cache, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  git("init", "-q");
  git("remote", "add", "origin", ECC_REPO_URL);
  const save = () => {
    git("add", "-A");
    git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "fixture");
  };
  save();
  const sync = (options = {}) => applyEccRules({
    target, ruleMode: "manual", rules: ["common"], eccMode: "standalone", silent: true,
    offline: true, eccRevision: git("rev-parse", "HEAD"), ...options
  });
  const lockPath = ".repo-pattern/.repo-pattern.lock.json";
  const read = (relative) => fs.readFile(path.join(target, relative), "utf8");
  return { target, cache, write, read, sync, save, lockPath };
}

test("curated cache matches and web tools stay within their selected stacks", () => {
  const bundle = selectEccWorkflowBundle(["web", "vue"]);
  assert.equal(bundle.commands.some((name) => name.startsWith("react-")), false);
  assert.equal(bundle.agents.some((name) => name.startsWith("react-")), false);
  assert.deepEqual(selectCuratedEntries(["rust-reviewer.md"], bundle.agents), []);
});

test("standalone sync reports every unmatched workflow category and plugin sync skips those warnings", async t => {
  const f = await fixture(t);
  await fs.rename(path.join(f.cache, "agents/planner.md"), path.join(f.cache, "agents/rust-reviewer.md"));
  await fs.rename(path.join(f.cache, "commands/plan.md"), path.join(f.cache, "commands/rust-review.md"));
  await fs.rm(path.join(f.cache, "skills/api-design"), {recursive:true});
  await fs.rename(path.join(f.cache, "skills/tdd-workflow"), path.join(f.cache, "skills/rust-patterns"));
  f.save();
  const displayed = [];
  const empty = await f.sync({silent:false, output:{warn: message => displayed.push(message)}});
  assert.deepEqual([empty.appliedAgents, empty.appliedCommands, empty.appliedSkills], [[], [], []]);
  assert.deepEqual(empty.warnings, ["agents", "commands", "skills"].map(kind =>
    `No ECC ${kind} in the pinned source matched the selected stack.`));
  assert.deepEqual(displayed, empty.warnings);
  const plugin = await f.sync({eccMode:"plugin"});
  assert.equal(plugin.warnings, undefined);
});

test("first sync reports a pre-existing skill or workflow and preserves its bytes", async (t) => {
  const f = await fixture(t);
  for (const file of [".claude/skills/tdd-workflow/SKILL.md", ".claude/rules/workflow.md"]) {
    await f.write(file, "user content");
    await assert.rejects(f.sync(), /ownership conflict/);
    assert.equal(await f.read(file), "user content");
    await assert.rejects(f.read(f.lockPath), { code: "ENOENT" });
    await fs.rm(path.join(f.target, ".claude"), { recursive: true });
  }
});

test("audit, rules and clear detect an unmanaged command", async (t) => {
  const f = await fixture(t);
  await f.sync();
  const before = await f.read(f.lockPath);
  await f.write(".claude/commands/custom.md", "mine");
  assert.equal((await auditProject(f.target, { silent: true })).hasManagedEccWorkflows, false);
  await assert.rejects(f.sync(), /ownership conflict/);
  await assert.rejects(clearEccRules({ target: f.target, silent: true }), /ownership conflict/);
  assert.equal(await f.read(".claude/commands/custom.md"), "mine");
  assert.equal(await f.read(".claude/commands/plan.md"), "commands/plan.md");
  assert.equal(await f.read(f.lockPath), before);
});

test("empty source and plugin transition remove only managed standalone resources", async (t) => {
  const f = await fixture(t);
  await f.sync();
  await fs.rm(path.join(f.cache, "commands"), { recursive: true });
  f.save();
  await f.sync();
  await assert.rejects(fs.stat(path.join(f.target, ".claude/commands")), { code: "ENOENT" });
  await f.write(".claude/skills/local/SKILL.md", "mine");
  await f.sync({ eccMode: "plugin" });
  assert.equal(await f.read(".claude/skills/local/SKILL.md"), "mine");
  for (const file of [".claude/skills/tdd-workflow/SKILL.md", ".claude/rules/workflow.md"]) {
    await assert.rejects(f.read(file), { code: "ENOENT" });
  }
  const { ecc } = JSON.parse(await f.read(f.lockPath));
  assert.equal(ecc.installMode, "plugin");
  for (const field of ["workflowsSyncedBy", "appliedCommands", "appliedSkills", "workflowSha256"]) assert.equal(ecc[field], undefined);
});

test("setup rolls back a promoted ECC command and keeps a concurrently created sibling", async t => {
  const f = await fixture(t);
  const options = { sourceRoot: fileURLToPath(new URL("../../", import.meta.url)), target: f.target,
    eccMode: "standalone", ruleMode: "manual", rules: ["common"], offline: true, interactiveSetup: true };
  await f.sync();
  const command = ".claude/commands/plan.md";
  const original = await f.read(command);
  await fs.writeFile(path.join(f.cache, "commands/plan.md"), "updated command");
  f.save();
  const team = ".claude/commands/team.md";
  const progress = {
    fail() {},
    beginOperation({ id }) {
      if (id !== "ecc-sync") return;
      return {
        fail() {},
        update({ detail }) {
          if (detail !== "Writing ECC metadata") return;
          assert.equal(readFileSync(path.join(f.target, command), "utf8"), "updated command");
          writeFileSync(path.join(f.target, team), "new team command");
          throw new Error("stop after command promotion");
        }
      };
    }
  };
  await assert.rejects(provisionFixture({ ...options, progressAdapter: { create: () => progress } }),
    /stop after command promotion[\s\S]*Rollback: completed/);
  assert.equal(await f.read(command), original);
  assert.equal(await f.read(team), "new team command");
});

test("invalid skill names and symlinked skill parents block cleanup before backup", async (t) => {
  const f = await fixture(t);
  await f.sync();
  const lock = JSON.parse(await f.read(f.lockPath));
  const original = structuredClone(lock);
  lock.ecc.appliedSkills.push("bad name");
  await f.write(f.lockPath, JSON.stringify(lock));
  await assert.rejects(clearEccRules({ target: f.target, silent: true }), /Invalid ECC skill/);
  await assert.rejects(f.sync(), /Invalid ECC skill/);
  await assert.rejects(fs.stat(path.join(f.target, ".repo-pattern/backups")), { code: "ENOENT" });
  await f.write(f.lockPath, JSON.stringify(original));
  await fs.rename(path.join(f.target, ".claude/skills"), path.join(f.target, "saved-skills"));
  await fs.symlink(path.join(f.target, "saved-skills"), path.join(f.target, ".claude/skills"), "dir");
  await assert.rejects(clearEccRules({ target: f.target, silent: true }), /must not be a symlink/);
  assert.equal(await f.read("saved-skills/tdd-workflow/SKILL.md"), "skills/tdd-workflow/SKILL.md");
  assert.equal(await f.read(".claude/commands/plan.md"), "commands/plan.md");
});

test("skill promotions roll back each completed rename and retain failed restorations", async (t) => {
  const f = await fixture(t);
  await f.sync();
  const before = await f.read(f.lockPath);
  const first = path.join(f.target, ".claude/skills/api-design");
  const second = path.join(f.target, ".claude/skills/tdd-workflow");
  const rename = async (from, to) => {
    if (from === second) throw new Error("injected second skill failure");
    await fs.rename(from, to);
  };
  await assert.rejects(f.sync({ operations: { rename } }), /second skill failure/);
  assert.equal(await f.read(".claude/skills/api-design/SKILL.md"), "skills/api-design/SKILL.md");
  assert.equal(await f.read(f.lockPath), before);

  const rollbackRename = async (from, to) => {
    if (to === first) throw new Error("restore unavailable");
    await fs.rename(from, to);
  };
  await assert.rejects(f.sync({ operations: { rename, rollbackRename } }), (error) => {
    assert.match(error.message, /Recovery directory:/);
    return true;
  });
  const retained = (await fs.readdir(f.target)).find((dir) => dir.startsWith(".ecc-transaction-"));
  const backups = await fs.readdir(path.join(f.target, retained));
  const contents = await Promise.all(backups.map((name) => f.read(path.join(retained, name, "SKILL.md")).catch(() => null)));
  assert.ok(contents.includes("skills/api-design/SKILL.md"));
});

test("refresh and preview preserve project agents, detect collisions and honor previous hashes", async t => {
  const f = await fixture(t);
  await f.write(".claude/agents/team.md", "team");
  await f.write(".claude/agents/planner.md", "personal planner");
  for (const dryRun of [true, false]) await assert.rejects(f.sync({dryRun}), /ownership conflict.*planner/);
  await fs.rm(path.join(f.target, ".claude/agents/planner.md"));
  await f.write(".claude/skills/tdd-workflow/SKILL.md", "team skill");
  for (const dryRun of [true, false]) await assert.rejects(f.sync({dryRun}), /ownership conflict.*tdd-workflow/);
  await fs.rm(path.join(f.target, ".claude/skills/tdd-workflow"), {recursive:true});
  await f.write(".repo-pattern/.repo-pattern.json", JSON.stringify({ecc:{rulesEnabled:false}}));
  await f.sync({allAgents:true});
  assert.equal(JSON.parse(await f.read(".repo-pattern/.repo-pattern.json")).ecc.rulesEnabled, true);
  assert.equal(JSON.parse(await f.read(f.lockPath)).ecc.allAgents, true);
  await f.write(".claude/agents/planner.md", "my edited planner");
  await assert.rejects(f.sync(), /ownership conflict.*planner/);
  assert.equal(await f.read(".claude/agents/planner.md"), "my edited planner");
  await f.write(".claude/agents/planner.md", "agents/planner.md");
  await clearEccRules({target:f.target, silent:true});
  await f.sync();
  await fs.rename(path.join(f.cache,"agents/planner.md"), path.join(f.cache,"agents/rust-reviewer.md"));
  f.save();
  await f.sync();
  assert.equal(await f.read(".claude/agents/team.md"), "team");
  await assert.rejects(f.read(".claude/agents/planner.md"), {code:"ENOENT"});
});
