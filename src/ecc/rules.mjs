import fs from "node:fs/promises";
import path from "node:path";
import { backupPaths, exists, readRepoConfig, readRepoLock, removePath, repoConfigPath, repoLockPath, writeJson } from "../shared/fs-utils.mjs";
import { detectProject } from "../project-detect.mjs";
import { invalidEccRules, normalizeEccRules, selectEccRules } from "./ecc-rules.mjs";
import { buildAgentManifest, isValidEccAgentProvenance as validAgentProvenance, validateAgentManifest, verifyAgentInventory } from "./ecc-agent-manifest.mjs";
import { ECC_REPO_URL, ensureEccCache, formatEccCloneError, hasGitUpstream, validateEccAgentSource } from "./ecc-source.mjs";
import { syncEccRulesAndAgents } from "./ecc-sync-transaction.mjs";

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
  const { agentsSyncedBy, agentsSource, agentsRevision, appliedAgents, agentsAppliedAt, ...rest } = ecc;
  return rest;
}

export { ECC_REPO_URL, hasGitUpstream, formatEccCloneError, validateAgentManifest, buildAgentManifest, verifyAgentInventory, validateEccAgentSource };

export function isValidEccAgentProvenance(ecc) {
  return validAgentProvenance(ecc, ECC_REPO_URL);
}

export async function clearEccRules({ target, dryRun = false, silent = false }) {
  const destRoot = path.join(target, ".claude", "rules", "ecc");
  const lock = await readRepoLock(target, {});
  const repoConfig = await readRepoConfig(target, {});
  const clearWorkflows = lock.ecc?.workflowsSyncedBy === "repo-pattern-auto-cache";
  const clearSkills = Array.isArray(lock.ecc?.appliedSkills) ? lock.ecc.appliedSkills : [];
  const clearWorkflowRule = lock.ecc?.installMode === "standalone" || repoConfig.ecc?.installMode === "standalone";
  await backupPaths(target, [
    ".claude/rules/ecc",
    ...(clearWorkflows ? [".claude/commands"] : []),
    ...(clearWorkflowRule ? [".claude/rules/workflow.md"] : []),
    ...clearSkills.map((skill) => `.claude/skills/${skill}`)
  ], { dryRun, silent });
  await removePath(destRoot, { dryRun, silent });
  if (clearWorkflows) await removePath(path.join(target, ".claude", "commands"), { dryRun, silent });
  if (clearWorkflowRule) await removePath(path.join(target, ".claude", "rules", "workflow.md"), { dryRun, silent });
  for (const skill of clearSkills) {
    await removePath(path.join(target, ".claude", "skills", skill), { dryRun, silent });
  }
  if (!dryRun) {
    for (const dir of [path.join(target, ".claude", "rules"), path.join(target, ".claude", "skills")]) {
      try {
        await fs.rmdir(dir);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    }
  }
  if (repoConfig.ecc || repoConfig.runtime) {
    if (repoConfig.ecc) {
      const { rulesSync, rulesProfile, rulesScope, copyRuntimeSurfaces, installMode, hooks, ...ecc } = repoConfig.ecc;
      repoConfig.ecc = ecc;
    }
    if (repoConfig.runtime) {
      repoConfig.runtime = {
        ...repoConfig.runtime,
        localCommands: false,
        localRules: false,
        localSkills: Array.isArray(repoConfig.optionalSkills) && repoConfig.optionalSkills.length > 0
      };
    }
    await writeJson(repoConfigPath(target), repoConfig, { dryRun, silent });
  }
  if (lock.ecc) {
    const { rulesSyncedBy, rulesProfile, rulesScope, recommendedRules, appliedRules, detectedStack, rulesSource, rulesCache, rulesAppliedAt, workflowsSyncedBy, appliedCommands, appliedSkills, installMode, hooks, ...ecc } = clearAgentMetadata(lock.ecc);
    lock.ecc = { ...ecc, rulesSyncedBy: null, rulesScope: "project", recommendedRules: [], appliedRules: [] };
    await writeJson(repoLockPath(target), lock, { dryRun, silent });
  }
}

export async function applyEccRules({ target, dryRun = false, ruleMode = "auto", rules = null, eccMode = null, allAgents = false, sourceRoot = null, operations = {}, progress = null, silent = false, output = null }) {
  const summary = output?.summary || (() => {});
  const detection = await detectProject(target);
  const invalidRules = ruleMode === "manual" ? invalidEccRules(rules) : [];
  if (invalidRules.length > 0) throw new Error(`Unknown ECC rule pack(s): ${invalidRules.join(", ")}`);
  const selectedRules = ruleMode === "manual" ? normalizeEccRules(rules) : selectEccRules(detection);
  const repoConfig = await readRepoConfig(target, {});
  const resolvedEccMode = eccMode || repoConfig.ecc?.installMode || "plugin";
  const isStandalone = resolvedEccMode === "standalone";
  if (!silent) {
    summary("Detected stack", [["Repo type", detection.repoType], ["Languages", list(detection.languages)], ["Frameworks", list(detection.frameworks)], ["Tools", list(detection.tools)], ["Package manager", detection.packageManager || "unknown"], ["Monorepo", detection.monorepo ? "yes" : "no"]], { progress });
    summary("Selected ECC rules", [["Rules", selectedRules.join(", ")], ["Mode", resolvedEccMode]], { progress });
  }
  const cacheRoot = path.join(target, ".repo-pattern", "cache");
  const eccCacheResult = await ensureEccCache(target, { dryRun, progress, silent });
  const eccCache = typeof eccCacheResult === "string" ? eccCacheResult : eccCacheResult.cache;
  const cacheWarning = typeof eccCacheResult === "string" ? null : eccCacheResult.warning;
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
    } : {}),
    ecc: {
      ...(repoConfig.ecc || {}),
      installMode: resolvedEccMode,
      rulesSync: "repo-pattern-auto-cache",
      rulesProfile: ruleMode,
      rulesScope: "project",
      copyRuntimeSurfaces: isStandalone
    }
  };
  const lock = await readRepoLock(target, {});
  const nextLock = {
    ...lock,
    ecc: { ...(lock.ecc || {}), installMode: resolvedEccMode, rulesSyncedBy: "repo-pattern-auto-cache", rulesProfile: ruleMode, rulesScope: "project", recommendedRules: selectedRules, appliedRules: selectedRules, detectedStack: detection, rulesSource: ECC_REPO_URL, rulesCache: null, rulesAppliedAt: new Date().toISOString() }
  };
  const agentResult = await syncEccRulesAndAgents({ target, eccCache, selectedRules, repoConfig: nextRepoConfig, lock: nextLock, claudeMd, nextClaudeMd, eccMode: resolvedEccMode, allAgents, sourceRoot, dryRun, operations, progress, silent });
  if (!dryRun) {
    try {
      await removePath(cacheRoot, { silent });
    } catch (error) {
      if (!silent) console.warn(`WARN: ECC cache cleanup failed after commit: ${error.message}`);
    }
  } else if (!silent) console.log(`[dry-run] rm -rf ${cacheRoot}`);
  if (!silent) {
    summary("Applied ECC rules and agents", [
      ["Rules", selectedRules.join(", ")],
      ["Agents", dryRun ? "staged preview" : `${agentResult.manifest.length} files`],
      ...(isStandalone ? [["Commands", dryRun ? "staged preview" : `${agentResult.appliedCommands.length} workflows`], ["Skills", dryRun ? "staged preview" : `${agentResult.appliedSkills.length} skills`]] : []),
      ["Internal dir", ".repo-pattern/cache/ removed after commit"]
    ], { progress });
  }
  return { detection, selectedRules, destRoot, rulesSource: ECC_REPO_URL, rulesCache: null, agentsRevision: agentResult.revision, appliedAgents: agentResult.manifest, appliedCommands: agentResult.appliedCommands || [], appliedSkills: agentResult.appliedSkills || [], ...(cacheWarning ? { warnings: [cacheWarning] } : {}) };
}
