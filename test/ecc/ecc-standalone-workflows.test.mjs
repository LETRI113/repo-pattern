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
import { applyEccRules } from "../../src/ecc/rules.mjs";
import { provisionProject } from "../../src/setup/provision.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

test("standalone ECC mode installs curated rules, commands, skills, agents, and non-worktree guardrails", async () => {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-standalone-"));
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await fs.writeFile(path.join(target, "package.json"), JSON.stringify({ name: "demo", dependencies: { react: "^19.0.0" } }));
    const eccCache = path.join(target, ".repo-pattern", "cache", "ECC");
    for (const pack of ["common", "typescript", "react", "web"]) {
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
    for (const agent of ["planner.md", "code-reviewer.md", "rust-reviewer.md"]) {
      await fs.writeFile(path.join(eccCache, "agents", agent), `# ${agent}\n`);
    }
    await fs.mkdir(path.join(eccCache, "commands"), { recursive: true });
    await fs.writeFile(path.join(eccCache, "commands", "plan.md"), "# Plan\n");
    await fs.writeFile(
      path.join(eccCache, "commands", "prp-implement.md"),
      "| On main, dirty working tree | **STOP** |\n| In a git worktree for this feature | Use the worktree |\n"
    );
    await fs.writeFile(path.join(eccCache, "commands", "rust-build.md"), "# Rust build\n");
    await fs.mkdir(path.join(eccCache, ".claude", "commands"), { recursive: true });
    await fs.writeFile(path.join(eccCache, ".claude", "commands", "database-migration.md"), "# DB Migration\n");
    await fs.mkdir(path.join(eccCache, "skills", "orch-pipeline"), { recursive: true });
    await fs.writeFile(path.join(eccCache, "skills", "orch-pipeline", "SKILL.md"), "# Orch Pipeline\n");
    await fs.mkdir(path.join(eccCache, "skills", "unrelated-skill"), { recursive: true });
    await fs.writeFile(path.join(eccCache, "skills", "unrelated-skill", "SKILL.md"), "# Unrelated\n");

    for (const args of [["init"], ["add", "."], ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "fixture"], ["remote", "add", "origin", "https://github.com/affaan-m/ECC.git"]]) {
      assert.equal(spawnSync("git", args, { cwd: eccCache, stdio: "ignore" }).status, 0);
    }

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
    await fs.access(path.join(target, ".claude", "commands", "database-migration.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "commands", "rust-build.md")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "skills", "orch-pipeline", "SKILL.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "skills", "unrelated-skill")), { code: "ENOENT" });
    await fs.access(path.join(target, ".claude", "agents", "planner.md"));
    await assert.rejects(() => fs.access(path.join(target, ".claude", "agents", "rust-reviewer.md")), { code: "ENOENT" });

    const agentsRule = await fs.readFile(path.join(target, ".claude", "rules", "ecc", "common", "agents.md"), "utf8");
    assert.doesNotMatch(agentsRule, /ecc:planner|ecc:rust-reviewer/);
    assert.match(agentsRule, /\| planner \|/);

    const prpImplement = await fs.readFile(path.join(target, ".claude", "commands", "prp-implement.md"), "utf8");
    assert.doesNotMatch(prpImplement, /Use the worktree/);

    const audit = await auditProject(target, { silent: true });
    assert.equal(audit.state, "ECC_NATIVE_MINIMAL");
    await doctorProject(target, { silent: true });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    await fs.rm(target, { recursive: true, force: true });
  }
});
