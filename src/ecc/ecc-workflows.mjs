import fs from "node:fs/promises";
import path from "node:path";
import { ensureDir, exists } from "../shared/fs-utils.mjs";
import { inspectRegularTree } from "./ecc-agent-manifest.mjs";

export const CURATED_ECC_COMMANDS = [
  "aside.md",
  "build-fix.md",
  "checkpoint.md",
  "code-review.md",
  "database-migration.md",
  "feature-dev.md",
  "feature-development.md",
  "gan-build.md",
  "gan-design.md",
  "learn-eval.md",
  "learn.md",
  "orch-add-feature.md",
  "orch-build-mvp.md",
  "orch-change-feature.md",
  "orch-fix-defect.md",
  "orch-refine-code.md",
  "plan-prd.md",
  "plan.md",
  "pr.md",
  "prp-commit.md",
  "prp-implement.md",
  "prp-plan.md",
  "prp-pr.md",
  "prp-prd.md",
  "react-build.md",
  "react-review.md",
  "react-test.md",
  "refactor-clean.md",
  "resume-session.md",
  "review-pr.md",
  "save-session.md",
  "test-coverage.md",
  "update-codemaps.md",
  "update-docs.md"
];

export const CURATED_ECC_SKILLS = [
  "accessibility",
  "api-design",
  "backend-patterns",
  "database-migrations",
  "e2e-testing",
  "frontend-a11y",
  "frontend-patterns",
  "orch-add-feature",
  "orch-build-mvp",
  "orch-change-feature",
  "orch-fix-defect",
  "orch-pipeline",
  "orch-refine-code",
  "postgres-patterns",
  "react-patterns",
  "react-testing",
  "security-review",
  "tdd-workflow",
  "typescript-patterns",
  "verification-loop"
];

export const CURATED_ECC_AGENTS = [
  "architect.md",
  "build-error-resolver.md",
  "code-architect.md",
  "code-explorer.md",
  "code-reviewer.md",
  "database-reviewer.md",
  "doc-updater.md",
  "e2e-runner.md",
  "gan-evaluator.md",
  "gan-generator.md",
  "gan-planner.md",
  "planner.md",
  "pr-test-analyzer.md",
  "react-build-resolver.md",
  "react-reviewer.md",
  "refactor-cleaner.md",
  "security-reviewer.md",
  "silent-failure-hunter.md",
  "tdd-guide.md",
  "type-design-analyzer.md",
  "typescript-reviewer.md"
];

export function selectCuratedEntries(availableRelativePaths, curatedNames) {
  const curatedSet = new Set(curatedNames);
  const matched = availableRelativePaths.filter((entry) => curatedSet.has(entry));
  return matched.length > 0 ? matched : availableRelativePaths;
}

export function transformStandaloneAgentsRule(content) {
  let updated = content.replace(
    /ECC agents come either from the `ecc@ecc` plugin[\s\S]*?They are invoked through the Agent tool with that `subagent_type`:/,
    "ECC agents are installed locally in `.claude/agents/` using bare names (`<name>`). Invoke them without the `ecc:` plugin prefix:"
  );
  updated = updated
    .replaceAll("`ecc:planner`", "`planner`")
    .replaceAll('"ecc:planner"', '"planner"')
    .replace(/\*\*ecc:([a-z0-9-]+)\*\*/g, "**$1**")
    .replace(/^\| ecc:(rust-reviewer|harmonyos-app-resolver) \|[^\n]*\n?/gm, "")
    .replace(/^\| ecc:([a-z0-9-]+) \|/gm, "| $1 |")
    .replace(/^For the full roster[^\n]*\n?/gm, "");
  return updated;
}

export function transformStandaloneCommand(fileName, content) {
  if (fileName === "prp-implement.md") {
    return content.replace(/^\| In a git worktree for this feature \| Use the worktree \|\r?\n?/gm, "");
  }
  return content;
}

export async function collectStandaloneCommandSources(eccCache) {
  const commandMap = new Map();
  const primaryCommandsDir = path.join(eccCache, "commands");
  if (exists(primaryCommandsDir)) {
    const files = await inspectRegularTree(primaryCommandsDir);
    for (const file of files) {
      const rel = path.relative(primaryCommandsDir, file).split(path.sep).join("/");
      commandMap.set(rel, file);
    }
  }
  const repoCommandsDir = path.join(eccCache, ".claude", "commands");
  if (exists(repoCommandsDir)) {
    const files = await inspectRegularTree(repoCommandsDir);
    for (const file of files) {
      const rel = path.relative(repoCommandsDir, file).split(path.sep).join("/");
      if (!commandMap.has(rel)) commandMap.set(rel, file);
    }
  }
  const available = [...commandMap.keys()].sort();
  const selected = selectCuratedEntries(available, CURATED_ECC_COMMANDS);
  return selected.map((name) => ({ name, source: commandMap.get(name) }));
}

export async function collectStandaloneSkillSources(eccCache) {
  const skillsDir = path.join(eccCache, "skills");
  if (!exists(skillsDir)) return [];
  const entries = await fs.readdir(skillsDir, { withFileTypes: true });
  const dirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const selected = CURATED_ECC_SKILLS.filter((name) => dirNames.includes(name));
  const sources = [];
  for (const name of selected) {
    const source = path.join(skillsDir, name);
    await inspectRegularTree(source, { label: `ECC skill ${name}` });
    sources.push({ name, source });
  }
  return sources;
}

export async function copyCommandSources(commandSources, destinationDir, operations = {}) {
  await ensureDir(destinationDir);
  const copied = [];
  for (const { name, source } of commandSources) {
    const target = path.join(destinationDir, name);
    await ensureDir(path.dirname(target));
    const raw = await fs.readFile(source, "utf8");
    const content = transformStandaloneCommand(name, raw);
    if (operations.writeFile) await operations.writeFile(target, content, "utf8");
    else await fs.writeFile(target, content, "utf8");
    copied.push(name);
  }
  return copied;
}

export async function copySkillSources(skillSources, destinationDir, operations = {}) {
  await ensureDir(destinationDir);
  const copied = [];
  for (const { name, source } of skillSources) {
    const skillDest = path.join(destinationDir, name);
    const files = await inspectRegularTree(source);
    for (const file of files) {
      const rel = path.relative(source, file);
      const target = path.join(skillDest, rel);
      await ensureDir(path.dirname(target));
      await (operations.copyFile || fs.copyFile)(file, target);
    }
    copied.push(name);
  }
  return copied;
}
