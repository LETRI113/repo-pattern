import fs from "node:fs/promises";
import path from "node:path";
import { backupPaths, exists, readRepoConfig, readRepoLock, repoConfigPath, repoLockPath, writePrivateJson } from "../shared/fs-utils.mjs";
import { detectProject } from "../project-detect.mjs";
import { invalidEccRules, normalizeEccRules, selectEccRules } from "./ecc-rules.mjs";
import { buildAgentManifest, isValidEccAgentProvenance as validAgentProvenance, validateAgentManifest, verifyAgentInventory } from "./ecc-agent-manifest.mjs";
import { ECC_REPO_URL, ensureEccCache, formatEccCloneError, hasGitUpstream, validateEccAgentSource } from "./ecc-source.mjs";
import { syncEccRulesAndAgents } from "./ecc-sync-transaction.mjs";

import { assertDirectory, assertRegularFile, assertWorkspaceParents, withWorkspaceTransaction } from "./ecc-workspace-transaction.mjs";
import { planWorkflowChanges } from "./ecc-workflow-ownership.mjs";

const USE_UV_RULES = `<!-- USE UV:Start -->
Python project uses \`uv\`. Do not run \`python\`, \`python3\`, \`pip\`, \`pytest\`, or manually activate \`.venv\` unless explicitly required. Use \`uv run\` so commands execute inside the project environment.

Command replacements:
- \`python script.py\` → \`uv run python script.py\`
- \`python3 script.py\` → \`uv run python script.py\`
- \`python -m module\` → \`uv run python -m module\`
- \`python3 -m module\` → \`uv run python -m module\`
- \`python - <<'PY' ... PY\` → \`uv run python - <<'PY' ... PY\`
- \`python3 - <<'PY' ... PY\` → \`uv run python - <<'PY' ... PY\`
- \`pytest\` → \`uv run pytest\`
- \`pytest tests/...\` → \`uv run pytest tests/...\`
- \`pip install <pkg>\` → \`uv add <pkg>\`
- \`pip install -e .\` → \`uv sync\`
- \`pip install -r requirements.txt\` → \`uv pip install -r requirements.txt\` only for legacy projects without \`pyproject.toml\`
- \`python -m pip ...\` → prefer \`uv add\` / \`uv remove\`; use \`uv pip ...\` only as escape hatch
- \`source .venv/bin/activate && <cmd>\` → \`uv run <cmd>\`

Dependency commands:
- Install/sync deps: \`uv sync\`
- Reproducible install: \`uv sync --locked\`
- Add runtime dep: \`uv add <package>\`
- Add dev dep: \`uv add --dev\`
- Remove dep: \`uv remove\`
- Update lockfile: \`uv lock\`
- Check lockfile: \`uv lock --check\`
- Inspect deps: \`uv tree\`
- Temporary tool: \`uvx <tool>\` or \`uv tool run <tool>\`

Rule: \`uv run\` owns \`.venv\`. Put uv options before the child command: \`uv run --python -- pytest -q\`.
<!-- USE UV:End -->`;

function list(values, fallback = "none detected") {
  return values.length ? values.join(", ") : fallback;
}

function clearAgentMetadata(ecc) {
  const { agentsSyncedBy, agentsSource, agentsRevision, appliedAgents, agentsAppliedAt, allAgents, ...rest } = ecc;
  // Clearing rules leaves the installed agents on disk. Retain the receipt so
  // the next refresh can verify these files without taking over an unowned one.
  if (isValidEccAgentProvenance(ecc)) rest.retainedAgentInventory = {agentsSyncedBy, agentsSource, agentsRevision, appliedAgents};
  return rest;
}

export { ECC_REPO_URL, hasGitUpstream, formatEccCloneError, validateAgentManifest, buildAgentManifest, verifyAgentInventory, validateEccAgentSource };

export function isValidEccAgentProvenance(ecc) {
  return validAgentProvenance(ecc, ECC_REPO_URL);
}

export async function clearEccRules({ target, dryRun = false, silent = false, operations = {} }) {
  await assertWorkspaceParents(target);
  const configPath = repoConfigPath(target);
  const lockPath = repoLockPath(target);
  await assertRegularFile(configPath);
  await assertRegularFile(lockPath);
  const lock = await readRepoLock(target, {});
  const repoConfig = await readRepoConfig(target, {});
  const changes = await planWorkflowChanges({ target, previous: lock.ecc });
  const destRoot = path.join(target, ".claude", "rules", "ecc");
  await assertDirectory(destRoot);
  if (exists(destRoot) && lock.ecc?.rulesSyncedBy !== "repo-pattern-auto-cache") throw new Error("ECC ownership conflict: .claude/rules/ecc");
  const removals = [
    destRoot,
    ...(changes.changeCommands ? [changes.commandsDir] : []),
    ...(changes.changeWorkflow ? [changes.workflowPath] : []),
    ...changes.previousSkills.map((name) => path.join(changes.skillsDir, name))
  ];
  await backupPaths(target, removals.map((file) => path.relative(target, file)), { dryRun, silent });
  const writeConfig = Boolean(repoConfig.ecc || repoConfig.runtime);
  if (repoConfig.ecc) {
    const { rulesSync, rulesProfile, rulesScope, copyRuntimeSurfaces, installMode, hooks, ...ecc } = repoConfig.ecc;
    repoConfig.ecc = { ...ecc, rulesEnabled: false };
  }
  if (repoConfig.runtime) {
    repoConfig.runtime = { ...repoConfig.runtime, localCommands: false, localRules: false,
      localSkills: Array.isArray(repoConfig.optionalSkills) && repoConfig.optionalSkills.length > 0 };
  }
  if (lock.ecc) {
    const { rulesSyncedBy, rulesProfile, rulesScope, recommendedRules, appliedRules, detectedStack, rulesSource, rulesCache, rulesAppliedAt,
      workflowsSyncedBy, appliedCommands, appliedSkills, workflowSha256, installMode, hooks, ...ecc } = clearAgentMetadata(lock.ecc);
    lock.ecc = { ...ecc, rulesSyncedBy: null, rulesScope: "project", recommendedRules: [], appliedRules: [] };
  }
  if (dryRun || (!writeConfig && !lock.ecc && !removals.some(exists))) return;
  await withWorkspaceTransaction(target, operations, silent, async ({ directory, replace }) => {
    for (const file of removals) await replace(file);
    for (const parent of [path.dirname(destRoot), changes.skillsDir]) {
      await assertDirectory(parent);
      if (exists(parent) && !(await fs.readdir(parent)).length) await replace(parent);
    }
    if (writeConfig) {
      const stage = path.join(directory, "config.json");
      await (operations.writeConfig || writePrivateJson)(stage, repoConfig, { silent });
      await replace(configPath, stage);
    }
    if (lock.ecc) {
      const stage = path.join(directory, "lock.json");
      await (operations.writeLock || writePrivateJson)(stage, lock, { silent });
      await replace(lockPath, stage);
    }
  });
}

export async function applyEccRules({ target, dryRun = false, ruleMode = "auto", rules = null, eccMode = null, allAgents = false, sourceRoot = null, operations = {}, offline = false, eccRevision = undefined, progress = null, silent = false, output = null }) {
  const summary = output?.summary || (() => {});
  await assertWorkspaceParents(target);
  for (const file of [repoConfigPath(target), repoLockPath(target), path.join(target, ".claude", "CLAUDE.md")]) await assertRegularFile(file);
  const detection = await detectProject(target);
  const invalidRules = ruleMode === "manual" ? invalidEccRules(rules) : [];
  if (invalidRules.length > 0) throw new Error(`Unknown ECC rule pack(s): ${invalidRules.join(", ")}`);
  const selectedRules = ruleMode === "manual" ? normalizeEccRules(rules) : selectEccRules(detection);
  const repoConfig = await readRepoConfig(target, {});
  const resolvedEccMode = eccMode || repoConfig.ecc?.installMode || "plugin";
  const isStandalone = resolvedEccMode === "standalone";
  const lock = await readRepoLock(target, {});
  await planWorkflowChanges({ target, previous: lock.ecc, standalone: isStandalone, sourceRoot });
  if (!silent) {
    summary("Detected stack", [["Repo type", detection.repoType], ["Languages", list(detection.languages)], ["Frameworks", list(detection.frameworks)], ["Tools", list(detection.tools)], ["Package manager", detection.packageManager || "unknown"], ["Monorepo", detection.monorepo ? "yes" : "no"]], { progress });
    summary("Selected ECC rules", [["Rules", selectedRules.join(", ")], ["Mode", resolvedEccMode]], { progress });
  }
  const eccCache = await ensureEccCache(target, { dryRun, progress, silent, offline, revision: eccRevision });
  const destRoot = path.join(target, ".claude", "rules", "ecc");
  const claudeMdPath = path.join(target, ".claude", "CLAUDE.md");
  const claudeMd = exists(claudeMdPath) ? await fs.readFile(claudeMdPath, "utf8") : "";
  const nextClaudeMd = selectedRules.includes("python") && !claudeMd.includes("<!-- USE UV:Start -->")
    ? `${claudeMd}${claudeMd ? (claudeMd.endsWith("\n") ? "\n" : "\n\n") : ""}${USE_UV_RULES}\n`
    : claudeMd;
  if (dryRun && nextClaudeMd !== claudeMd && !silent) console.log(`[dry-run] append uv rules to ${claudeMdPath}`);
  const nextRepoConfig = {
    ...repoConfig,
    ...(isStandalone ? {
      runtime: {
        ...(repoConfig.runtime || {}),
        localCommands: true,
        localRules: true,
        localSkills: true
      }
    } : repoConfig.ecc?.installMode === "standalone" ? {
      runtime: { ...repoConfig.runtime, localCommands: false, localRules: false, localSkills: Boolean(repoConfig.optionalSkills?.length) }
    } : {}),
    ecc: {
      ...(repoConfig.ecc || {}),
      installMode: resolvedEccMode,
      rulesEnabled: true,
      rulesSync: "repo-pattern-auto-cache",
      rulesProfile: ruleMode,
      rulesScope: "project",
      copyRuntimeSurfaces: isStandalone
    }
  };
  const nextLock = {
    ...lock,
    ecc: { ...(lock.ecc || {}), installMode: resolvedEccMode, rulesSyncedBy: "repo-pattern-auto-cache", rulesProfile: ruleMode, rulesScope: "project", recommendedRules: selectedRules, appliedRules: selectedRules, detectedStack: detection, rulesSource: ECC_REPO_URL, rulesCache: null, rulesAppliedAt: new Date().toISOString() }
  };
  const agentResult = await syncEccRulesAndAgents({ target, eccCache, eccRevision, selectedRules, repoConfig: nextRepoConfig, lock: nextLock, previousEcc: lock.ecc || {}, claudeMd, nextClaudeMd, eccMode: resolvedEccMode, allAgents, sourceRoot, dryRun, operations, progress, silent });
  if (!silent) {
    for (const warning of agentResult.warnings || []) (output?.warn || console.warn)(warning);
    summary("Applied ECC rules and agents", [
      ["Rules", selectedRules.join(", ")],
      ["Agents", dryRun ? "staged preview" : `${agentResult.manifest.length} files`],
      ...(isStandalone ? [["Commands", dryRun ? "staged preview" : `${agentResult.appliedCommands.length} workflows`], ["Skills", dryRun ? "staged preview" : `${agentResult.appliedSkills.length} skills`]] : []),
      ["Pinned cache", eccCache]
    ], { progress });
  }
  return { detection, selectedRules, destRoot, rulesSource: ECC_REPO_URL, rulesCache: null, agentsRevision: agentResult.revision, appliedAgents: agentResult.manifest, appliedCommands: agentResult.appliedCommands || [], appliedSkills: agentResult.appliedSkills || [], ...(agentResult.warnings?.length ? { warnings: agentResult.warnings } : {}) };
}
