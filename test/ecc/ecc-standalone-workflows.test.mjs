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
import { selectEccWorkflowBundle, transformStandaloneSkillFile } from "../../src/ecc/ecc-workflows.mjs";
import { ensureEccCache } from "../../src/ecc/ecc-source.mjs";
import { applyEccRules } from "../../src/ecc/rules.mjs";
import { provisionProject } from "../../src/setup/provision.mjs";
import { setupProject } from "../../src/setup/setup.mjs";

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
  for (const pack of ["common", "typescript", "react", "python", "golang", "rust"]) {
    await fs.mkdir(path.join(eccCache, "rules", pack), { recursive: true });
    await fs.writeFile(path.join(eccCache, "rules", pack, "coding-style.md"), `# ${pack}\n`);
  }
  await fs.mkdir(path.join(eccCache, "rules", "web"), { recursive: true });
  await fs.writeFile(
    path.join(eccCache, "rules", "web", "coding-style.md"),
    [
      "---",
      "paths:",
      '  - "**/*.css"',
      '  - "**/*.html"',
      '  - "**/*.tsx"',
      '  - "**/*.jsx"',
      '  - "**/*.vue"',
      "---",
      "# Web Coding Style"
    ].join("\n")
  );
  await fs.writeFile(
    path.join(eccCache, "rules", "common", "agents.md"),
    [
      "# Agent Orchestration",
      "ECC agents come either from the `ecc@ecc` plugin (plugin-scoped names, `ecc:<name>`) or from a manual install into `~/.claude/agents/` (bare names, `<name>`).",
      "They are invoked through the Agent tool with that `subagent_type`:",
      'Agent(subagent_type: "ecc:planner", prompt: "...")',
      "| ecc:planner | Implementation planning | Complex features |",
      "| ecc:rust-reviewer | Rust code review | Rust projects |",
      "For the full roster of 69 agents, see `/ecc:ecc-guide`.",
      "",
      "## Immediate Agent Usage",
      "1. Complex feature requests - Use **ecc:planner** agent"
    ].join("\n")
  );
  await fs.writeFile(
    path.join(eccCache, "rules", "common", "development-workflow.md"),
    "# Development Workflow\n\n## Feature Implementation Workflow\n1. Plan First\n"
  );
  await fs.mkdir(path.join(eccCache, "agents"), { recursive: true });
  for (const agent of [
    "planner.md", "code-reviewer.md", "database-reviewer.md", "gan-generator.md",
    "typescript-reviewer.md", "react-reviewer.md",
    "python-reviewer.md", "fastapi-reviewer.md", "rag-pipeline-reviewer.md",
    "go-reviewer.md", "rust-reviewer.md"
  ]) {
    await fs.writeFile(path.join(eccCache, "agents", agent), `# ${agent}\n`);
  }
  await fs.mkdir(path.join(eccCache, "commands"), { recursive: true });
  await fs.writeFile(
    path.join(eccCache, "commands", "plan.md"),
    "Use for a single-model inline plan; for a dual-model (Codex/Antigravity) plan use /multi-plan, and for visual annotate-and-approve review of the resulting plan use /plan-canvas.\n"
  );
  await fs.writeFile(
    path.join(eccCache, "commands", "code-review.md"),
    "Use for a checklist review, and for the adversarially-verified Workflow pass use /orch-review.\n"
  );
  await fs.writeFile(
    path.join(eccCache, "commands", "review-pr.md"),
    "Run agents:\n- `code-reviewer`\n- `comment-analyzer`\n- `pr-test-analyzer`\n- `code-simplifier`\n"
  );
  for (const cmd of [
    "react-review.md", "python-review.md", "fastapi-review.md", "go-review.md", "rust-build.md", "gan-build.md"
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
    "tdd-workflow", "verification-loop", "docker-patterns", "database-migrations", "api-design",
    "react-patterns", "python-patterns", "fastapi-patterns", "pytorch-patterns", "golang-patterns", "unrelated-skill"
  ]) {
    await fs.mkdir(path.join(eccCache, "skills", skill), { recursive: true });
    await fs.writeFile(path.join(eccCache, "skills", skill, "SKILL.md"), `# ${skill}\n`);
  }
  await fs.mkdir(path.join(eccCache, "skills", "orch-pipeline"), { recursive: true });
  await fs.writeFile(path.join(eccCache, "skills", "orch-pipeline", "SKILL.md"), "per `rules/common/development-workflow.md`\n");
  initGitCache(eccCache);
}

test("selectEccWorkflowBundle trims duplicate commands and scopes Python/DB/Docker domains", () => {
  const leanPy = selectEccWorkflowBundle(["common", "python"], { domains: { hasBackend: true, hasDatabase: false, hasDocker: false, pythonFrameworks: [] } });
  assert.ok(leanPy.commands.includes("python-review.md"));
  assert.ok(!leanPy.commands.includes("fastapi-review.md"));
  assert.ok(!leanPy.commands.includes("database-migration.md"));
  assert.ok(!leanPy.commands.includes("prp-implement.md"));
  assert.ok(!leanPy.commands.includes("gan-build.md"));
  assert.ok(leanPy.skills.includes("api-design"));
  assert.ok(!leanPy.skills.includes("docker-patterns"));

  const fullPy = selectEccWorkflowBundle(["common", "python"], { domains: { hasBackend: true, hasDatabase: true, hasDocker: true, pythonFrameworks: ["fastapi", "ai", "pytorch"] } });
  assert.ok(fullPy.commands.includes("fastapi-review.md"));
  assert.ok(fullPy.commands.includes("database-migration.md"));
  assert.ok(fullPy.agents.includes("rag-pipeline-reviewer.md"));
  assert.ok(fullPy.skills.includes("fastapi-patterns"));
  assert.ok(fullPy.skills.includes("docker-patterns"));
  assert.ok(fullPy.skills.includes("database-migrations"));

  const optFull = selectEccWorkflowBundle(["common", "python"], { allWorkflows: true });
  assert.ok(optFull.commands.includes("prp-implement.md"));
  assert.ok(optFull.commands.includes("gan-build.md"));
  assert.equal(
    transformStandaloneSkillFile("SKILL.md", "see `rules/common/development-workflow.md`"),
    "see `.claude/rules/ecc/common/development-workflow.md`"
  );
});

test("standalone ECC mode deduplicates rules, trims dead command refs, and stays clean in audit/doctor", async () => {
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
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "database-migration.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "prp-implement.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "gan-build.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "rust-build.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "python-review.md")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "skills", "tdd-workflow", "SKILL.md"));
    await fs.access(path.join(target, ".claude", "skills", "react-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "unrelated-skill")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "agents", "planner.md"));
    await fs.access(path.join(target, ".claude", "agents", "react-reviewer.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "agents", "database-reviewer.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(target, ".claude", "agents", "rust-reviewer.md")), { code: "ENOENT" });

    // Web globs deduplicate *.tsx/*.jsx when React/TypeScript packs are active
    const webStyleRule = await fs.readFile(path.join(target, ".claude", "rules", "ecc", "web", "coding-style.md"), "utf8");
    assert.doesNotMatch(webStyleRule, /\*\*\/\*\.tsx|\*\*\/\*\.jsx/);
    assert.match(webStyleRule, /\*\*\/\*\.css/);

    // Common agents + dev-workflow align with Inline First
    const agentsRule = await fs.readFile(path.join(target, ".claude", "rules", "ecc", "common", "agents.md"), "utf8");
    assert.doesNotMatch(agentsRule, /ecc:planner|ecc:rust-reviewer/);
    assert.match(agentsRule, /\| planner \|/);
    assert.match(agentsRule, /Inline First/);
    const devWorkflowRule = await fs.readFile(path.join(target, ".claude", "rules", "ecc", "common", "development-workflow.md"), "utf8");
    assert.match(devWorkflowRule, /Inline First/);

    // Dead command & agent references are stripped in standalone mode
    const reviewPr = await fs.readFile(path.join(target, ".claude", "commands", "review-pr.md"), "utf8");
    assert.doesNotMatch(reviewPr, /comment-analyzer|code-simplifier/);
    const planCmd = await fs.readFile(path.join(target, ".claude", "commands", "plan.md"), "utf8");
    assert.doesNotMatch(planCmd, /\/multi-plan|\/plan-canvas/);
    const codeReviewCmd = await fs.readFile(path.join(target, ".claude", "commands", "code-review.md"), "utf8");
    assert.doesNotMatch(codeReviewCmd, /\/orch-review/);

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

test("standalone ECC mode adapts Python submodules by framework markers and handles polyglot sync", async () => {
  const pythonTarget = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-python-stack-"));
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    // 1. Plain Python project without FastAPI/AI deps stays lean
    await fs.writeFile(path.join(pythonTarget, "pyproject.toml"), "[project]\nname = \"plain-cli\"\n");
    await seedMultiStackEccCache(path.join(pythonTarget, ".repo-pattern", "cache", "ECC"));
    await provisionProject({
      sourceRoot: repoRoot,
      target: pythonTarget,
      setupPipeline: "ecc",
      eccMode: "standalone",
      mcpServers: ["context7"]
    });
    await fs.access(path.join(pythonTarget, ".claude", "commands", "python-review.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "commands", "fastapi-review.md")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "skills", "pytorch-patterns")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "agents", "rag-pipeline-reviewer.md")), { code: "ENOENT" });

    // 2. Python project with FastAPI + PyTorch + LangChain + SQLAlchemy + Docker enables exact domains
    await fs.writeFile(
      path.join(pythonTarget, "pyproject.toml"),
      '[project]\nname = "rag-api"\ndependencies = ["fastapi", "torch", "langchain", "sqlalchemy"]\n'
    );
    await fs.writeFile(path.join(pythonTarget, "Dockerfile"), "FROM python:3.12\n");
    await seedMultiStackEccCache(path.join(pythonTarget, ".repo-pattern", "cache", "ECC"));
    await applyEccRules({
      target: pythonTarget,
      ruleMode: "auto",
      eccMode: "standalone",
      sourceRoot: repoRoot
    });

    await fs.access(path.join(pythonTarget, ".claude", "commands", "fastapi-review.md"));
    await fs.access(path.join(pythonTarget, ".claude", "commands", "database-migration.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "commands", "react-review.md")), { code: "ENOENT" });
    await fs.access(path.join(pythonTarget, ".claude", "skills", "python-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "fastapi-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "pytorch-patterns", "SKILL.md"));
    await fs.access(path.join(pythonTarget, ".claude", "skills", "docker-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(pythonTarget, ".claude", "skills", "golang-patterns")), { code: "ENOENT" });
    await fs.access(path.join(pythonTarget, ".claude", "agents", "python-reviewer.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "fastapi-reviewer.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "rag-pipeline-reviewer.md"));
    await fs.access(path.join(pythonTarget, ".claude", "agents", "database-reviewer.md"));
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

test("standalone ECC mode preserves shared cache across repos, keeps workflow.md on downgrade, and omits placeholder provider URL in --yes", async () => {
  const targetA = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-shared-a-"));
  const targetB = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-shared-b-"));
  const sharedCache = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-shared-ecc-cache-"));
  const prevSharedEnv = process.env.REPO_PATTERN_ECC_CACHE_DIR;
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await seedMultiStackEccCache(sharedCache);
    process.env.REPO_PATTERN_ECC_CACHE_DIR = sharedCache;

    // 1. Two targets share the single ECC cache directory without per-project clone or deleting sharedCache
    assert.equal(await ensureEccCache(targetA, { silent: true }), sharedCache);
    assert.equal(await ensureEccCache(targetB, { silent: true }), sharedCache);
    await applyEccRules({ target: targetA, ruleMode: "manual", rules: ["common", "python"], eccMode: "standalone", sourceRoot: repoRoot });
    await applyEccRules({ target: targetB, ruleMode: "manual", rules: ["common", "golang"], eccMode: "standalone", sourceRoot: repoRoot });
    await fs.access(path.join(sharedCache, "rules", "common", "agents.md"));
    await fs.access(path.join(targetA, ".claude", "commands", "python-review.md"));
    await fs.access(path.join(targetB, ".claude", "commands", "go-review.md"));

    // 2. Downgrading from standalone ecc to none clears ECC commands/skills while keeping workflow.md aligned with worktree deny
    await provisionProject({
      sourceRoot: repoRoot,
      target: targetA,
      setupPipeline: "none",
      mcpServers: ["context7"]
    });
    await assert.rejects(() => fs.access(path.join(targetA, ".claude", "commands")), { code: "ENOENT" });
    await assert.rejects(() => fs.access(path.join(targetA, ".claude", "skills", "python-patterns")), { code: "ENOENT" });
    await fs.access(path.join(targetA, ".claude", "rules", "workflow.md"));
    assert.equal((await auditProject(targetA, { silent: true })).state, "NO_PIPELINE_MINIMAL");
    await doctorProject(targetA, { silent: true });

    // 3. Non-interactive setup --yes omits placeholder ANTHROPIC_BASE_URL from settings.local.json
    const yesTarget = path.join(targetB, "yes-clean");
    await fs.mkdir(yesTarget, { recursive: true });
    await setupProject({
      sourceRoot: repoRoot,
      target: yesTarget,
      setupPipeline: "none",
      mcpServers: [],
      yes: true,
      output: { summary() {}, audit() {}, doctor() {}, style: (s) => s, warn() {}, log() {} }
    });
    const localSettings = JSON.parse(await fs.readFile(path.join(yesTarget, ".claude", "settings.local.json"), "utf8"));
    assert.equal("ANTHROPIC_BASE_URL" in localSettings.env, false);
    assert.equal("ANTHROPIC_DEFAULT_OPUS_MODEL" in localSettings.env, false);
  } finally {
    if (prevSharedEnv === undefined) delete process.env.REPO_PATTERN_ECC_CACHE_DIR;
    else process.env.REPO_PATTERN_ECC_CACHE_DIR = prevSharedEnv;
    console.log = originalLog;
    console.warn = originalWarn;
    await Promise.all([
      fs.rm(targetA, { recursive: true, force: true }),
      fs.rm(targetB, { recursive: true, force: true }),
      fs.rm(sharedCache, { recursive: true, force: true })
    ]);
  }
});

test("standalone ECC rollback restores stale stack skills on lock write failure", async () => {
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
    await fs.mkdir(path.join(target, ".claude", "skills", "custom-keep"), { recursive: true });
    await fs.writeFile(path.join(target, ".claude", "skills", "custom-keep", "SKILL.md"), "keep me\n");

    await seedMultiStackEccCache(path.join(target, ".repo-pattern", "cache", "ECC"));
    await assert.rejects(
      () => applyEccRules({
        target,
        ruleMode: "manual",
        rules: ["common", "golang"],
        eccMode: "standalone",
        sourceRoot: repoRoot,
        operations: { writeLock: async () => { throw new Error("Simulated lock write failure"); } }
      }),
      /Simulated lock write failure/
    );
    await fs.access(path.join(target, ".claude", "skills", "python-patterns", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "golang-patterns")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "skills", "custom-keep", "SKILL.md"));
    await fs.access(path.join(target, ".claude", "commands", "python-review.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "go-review.md")), { code: "ENOENT" });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await fs.rm(target, { recursive: true, force: true });
  }
});
