import { applyFixtureRules as applyEccRules, provisionFixture as provisionProject } from "../fixtures/ecc-runtime.mjs";
import "../fixtures/offline-guard.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { auditProject } from "../../src/audit.mjs";
import { doctorProject } from "../../src/doctor.mjs";
import { printAudit } from "../../src/ui/reports.mjs";
import { selectEccWorkflowBundle } from "../../src/ecc/ecc-workflows.mjs";



const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

function initGitCache(cacheDir) {
  for (const args of [
    ["init"],
    ["add", "."],
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "fixture"],
    ["remote", "add", "origin", "https://github.com/affaan-m/ECC.git"]
  ]) {
    assert.equal(spawnSync("git", args, { cwd: cacheDir, stdio: "ignore" }).status, 0);
  }
}

async function seedMultiStackEccCache(eccCache) {
  await fs.rm(eccCache, { recursive: true, force: true });
  for (const pack of ["common", "typescript", "react", "web", "python", "golang", "rust"]) {
    await fs.mkdir(path.join(eccCache, "rules", pack), { recursive: true });
    await fs.writeFile(path.join(eccCache, "rules", pack, "coding-style.md"), `# ${pack}\n`);
  }
  await fs.writeFile(
    path.join(eccCache, "rules", "common", "agents.md"),
    [
      "# Agent Orchestration",
      "ECC agents come either from the `ecc@ecc` plugin (plugin-scoped names, `ecc:<name>`) or from a manual install into `~/.claude/agents/` (bare names, `<name>`).",
      "They are invoked through the Agent tool with that `subagent_type`:",
      'Agent(subagent_type: "ecc:planner", prompt: "...")',
      "| ecc:planner | Implementation planning | Complex features |",
      "| ecc:rust-reviewer | Rust code review | Rust projects |",
      "For the full roster of 69 agents, see `/ecc:ecc-guide`."
    ].join("\n")
  );
  await fs.mkdir(path.join(eccCache, "agents"), { recursive: true });
  for (const agent of [
    "planner.md", "code-reviewer.md", "typescript-reviewer.md", "react-reviewer.md",
    "python-reviewer.md", "fastapi-reviewer.md", "rag-pipeline-reviewer.md",
    "go-reviewer.md", "rust-reviewer.md"
  ]) {
    await fs.writeFile(path.join(eccCache, "agents", agent), `# ${agent}\n`);
  }
  await fs.mkdir(path.join(eccCache, "commands"), { recursive: true });
  for (const cmd of [
    "plan.md", "react-review.md", "python-review.md", "fastapi-review.md", "go-review.md", "rust-build.md"
  ]) {
    await fs.writeFile(path.join(eccCache, "commands", cmd), `# ${cmd}\n`);
  }
  await fs.writeFile(
    path.join(eccCache, "commands", "prp-implement.md"),
    "| On main, dirty working tree | **STOP** |\n| In a git worktree for this feature | Use the worktree |\n"
  );
  await fs.mkdir(path.join(eccCache, ".claude", "commands"), { recursive: true });
  await fs.writeFile(path.join(eccCache, ".claude", "commands", "database-migration.md"), "# DB Migration\n");
  await fs.mkdir(path.join(eccCache, "skills"), { recursive: true });
  for (const skill of [
    "orch-pipeline", "react-patterns", "python-patterns", "fastapi-patterns",
    "pytorch-patterns", "golang-patterns", "unrelated-skill"
  ]) {
    await fs.mkdir(path.join(eccCache, "skills", skill), { recursive: true });
    await fs.writeFile(path.join(eccCache, "skills", skill, "SKILL.md"), `# ${skill}\n`);
  }
  initGitCache(eccCache);
}

test("selectEccWorkflowBundle resolves multi-stack workflows, skills, and agents per project rules", () => {
  const py = selectEccWorkflowBundle(["common", "python"]);
  assert.ok(py.commands.includes("python-review.md"));
  assert.ok(py.commands.includes("fastapi-review.md"));
  assert.ok(!py.commands.includes("react-review.md"));
  assert.ok(py.agents.includes("rag-pipeline-reviewer.md"));
  assert.ok(py.skills.includes("fastapi-patterns"));

  const polyglot = selectEccWorkflowBundle(["common", "python", "typescript", "react", "golang"]);
  for (const cmd of ["python-review.md", "fastapi-review.md", "react-review.md", "go-review.md"]) {
    assert.ok(polyglot.commands.includes(cmd), `missing ${cmd}`);
  }
});

test("standalone ECC mode installs curated JS/React rules, commands, skills, agents, and non-worktree guardrails", async () => {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-standalone-"));
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await fs.writeFile(path.join(target, "package.json"), JSON.stringify({ name: "demo", dependencies: { react: "^19.0.0" } }));
    await seedMultiStackEccCache(path.join(target, ".repo-pattern", "cache", "ECC"));

    await provisionProject({
      sourceRoot: repoRoot,
      target,
      setupPipeline: "ecc",
      eccMode: "standalone",
      mcpServers: ["context7"]
    });

    const settings = JSON.parse(await fs.readFile(path.join(target, ".claude", "settings.json"), "utf8"));
    const localSettings = JSON.parse(await fs.readFile(path.join(target, ".claude", "settings.local.json"), "utf8"));
    const lock = JSON.parse(await fs.readFile(path.join(target, ".repo-pattern", ".repo-pattern.lock.json"), "utf8"));
    assert.ok(settings.permissions.deny.includes("EnterWorktree"));
    assert.ok(settings.permissions.deny.includes("ExitWorktree"));
    assert.equal(localSettings.enabledPlugins["ecc@ecc"], undefined);
    assert.equal(lock.ecc.installMode, "standalone");

    await fs.access(path.join(target, ".claude", "rules", "workflow.md"));
    await fs.access(path.join(target, ".claude", "commands", "plan.md"));
    await fs.access(path.join(target, ".claude", "commands", "react-review.md"));
    await fs.access(path.join(target, ".claude", "commands", "database-migration.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "rust-build.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "python-review.md")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "skills", "orch-pipeline", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "unrelated-skill")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "agents", "planner.md"));
    await fs.access(path.join(target, ".claude", "agents", "react-reviewer.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "agents", "rust-reviewer.md")), { code: "ENOENT" });

    const agentsRule = await fs.readFile(path.join(target, ".claude", "rules", "ecc", "common", "agents.md"), "utf8");
    assert.doesNotMatch(agentsRule, /ecc:planner|ecc:rust-reviewer/);
    assert.match(agentsRule, /\| planner \|/);

    const prpImplement = await fs.readFile(path.join(target, ".claude", "commands", "prp-implement.md"), "utf8");
    assert.doesNotMatch(prpImplement, /Use the worktree/);

    const standaloneAudit = await auditProject(target, { silent: true });
    assert.equal(standaloneAudit.state, "ECC_NATIVE_MINIMAL");
    const auditLines = [];
    console.log = (...args) => auditLines.push(args.join(" "));
    printAudit(standaloneAudit);
    console.log = () => {};
    assert.doesNotMatch(auditLines.join("\n"), /⚠/);
    await doctorProject(target, { silent: true });

    // Deleting a locked workflow command must be caught by doctor
    await fs.rm(path.join(target, ".claude", "commands", "plan.md"));
    await assert.rejects(() => doctorProject(target, { silent: true }), /Doctor failed/);
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await fs.rm(target, { recursive: true, force: true });
  }
});

test("standalone ECC mode auto-adapts commands, skills, and agents for Python and polyglot projects", async () => {
  const pythonTarget = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-python-stack-"));
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await fs.writeFile(path.join(pythonTarget, "pyproject.toml"), "[project]\nname = \"rag-api\"\n");
    await seedMultiStackEccCache(path.join(pythonTarget, ".repo-pattern", "cache", "ECC"));

    await provisionProject({
      sourceRoot: repoRoot,
      target: pythonTarget,
      setupPipeline: "ecc",
      eccMode: "standalone",
      mcpServers: ["context7"]
    });

    await fs.access(path.join(pythonTarget, ".claude", "commands", "python-review.md"));
    await fs.access(path.join(pythonTarget, ".claude", "commands", "fastapi-review.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "commands", "react-review.md")), { code: "ENOENT" });
    await fs.access(path.join(pythonTarget, ".claude", "skills", "python-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "fastapi-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "pytorch-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "skills", "golang-patterns")), { code: "ENOENT" });
    await fs.access(path.join(pythonTarget, ".claude", "agents", "python-reviewer.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "fastapi-reviewer.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "rag-pipeline-reviewer.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "agents", "go-reviewer.md")), { code: "ENOENT" });

    assert.equal((await auditProject(pythonTarget, { silent: true })).state, "ECC_NATIVE_MINIMAL");
    await doctorProject(pythonTarget, { silent: true });

    // Re-sync manually adding golang alongside python
    await seedMultiStackEccCache(path.join(pythonTarget, ".repo-pattern", "cache", "ECC"));
    await applyEccRules({
      target: pythonTarget,
      ruleMode: "manual",
      rules: ["common", "python", "golang"],
      eccMode: "standalone",
      sourceRoot: repoRoot
    });
    await fs.access(path.join(pythonTarget, ".claude", "commands", "go-review.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "golang-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "go-reviewer.md"));
    await doctorProject(pythonTarget, { silent: true });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await fs.rm(pythonTarget, { recursive: true, force: true });
  }
});

test("standalone ECC mode cleans stale stack skills, rolls back on lock write failure, and clears cleanly on downgrade", async () => {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-tx-"));
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await seedMultiStackEccCache(path.join(target, ".repo-pattern", "cache", "ECC"));
    await provisionProject({
      sourceRoot: repoRoot,
      target,
      setupPipeline: "ecc",
      eccMode: "standalone",
      ruleMode: "manual",
      rules: ["common", "python"],
      mcpServers: ["context7"]
    });
    // Seed an unrelated non-ECC skill directory to confirm standalone sync/rollback never deletes it
    await fs.mkdir(path.join(target, ".claude", "skills", "custom-keep"), { recursive: true });
    await fs.writeFile(path.join(target, ".claude", "skills", "custom-keep", "SKILL.md"), "keep me\n");

    // 1. Injected lock write failure when switching to golang must roll back skills, rules, commands, and agents
    await seedMultiStackEccCache(path.join(target, ".repo-pattern", "cache", "ECC"));
    await assert.rejects(
      () => applyEccRules({
        target,
        ruleMode: "manual",
        rules: ["common", "golang"],
        eccMode: "standalone",
        sourceRoot: repoRoot,
        operations: {
          writeLock: async () => {
            throw new Error("Simulated lock write failure");
          }
        }
      }),
      /Simulated lock write failure/
    );
    await fs.access(path.join(target, ".claude", "skills", "python-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "golang-patterns")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "skills", "custom-keep", "SKILL.md"));
    await fs.access(path.join(target, ".claude", "commands", "python-review.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "go-review.md")), { code: "ENOENT" });

    // 2. Successful switch from python to golang removes stale python-patterns skill cleanly
    await fs.rm(path.join(target, ".claude", "skills", "custom-keep"), { recursive: true, force: true });
    await applyEccRules({
      target,
      ruleMode: "manual",
      rules: ["common", "golang"],
      eccMode: "standalone",
      sourceRoot: repoRoot
    });
    await fs.access(path.join(target, ".claude", "skills", "golang-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "python-patterns")), { code: "ENOENT" });
    await doctorProject(target, { silent: true });

    // 3. Downgrading pipeline from standalone ecc to none clears commands, workflow.md, and ECC skills cleanly
    await provisionProject({
      sourceRoot: repoRoot,
      target,
      setupPipeline: "none",
      mcpServers: ["context7"]
    });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "rules", "workflow.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "golang-patterns")), { code: "ENOENT" });
    assert.equal((await auditProject(target, { silent: true })).state, "NO_PIPELINE_MINIMAL");
    await doctorProject(target, { silent: true });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await fs.rm(target, { recursive: true, force: true });
  }
});
