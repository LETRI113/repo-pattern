import fs from "node:fs/promises";
import path from "node:path";
import { backupPaths, ensureDir, exists, repoConfigPath, repoLockPath, writePrivateJson } from "../shared/fs-utils.mjs";
import { buildAgentManifest, inspectRegularTree, planAgentChanges } from "./ecc-agent-manifest.mjs";
import { ECC_REPO_URL, validateEccAgentSource } from "./ecc-source.mjs";
import { selectEccWorkflowBundle, collectStandaloneCommandSources, collectStandaloneSkillSources, copyCommandSources, copySkillSources, selectCuratedEntries, transformStandaloneAgentsRule } from "./ecc-workflows.mjs";

import { assertDirectory, assertRegularFile, assertWorkspaceParents, withWorkspaceTransaction } from "./ecc-workspace-transaction.mjs";
import { withVerifiedEccTree } from "./ecc-verified-tree.mjs";
import { planWorkflowChanges } from "./ecc-workflow-ownership.mjs";

async function validateRuleSource(sourceRulesRoot, selectedRules) {
  const sources = [];
  for (const rule of selectedRules) {
    const source = path.join(sourceRulesRoot, rule);
    let stat;
    try {
      stat = await fs.lstat(source);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`ECC rule pack not found in cache: ${rule}`);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`ECC rule pack must be a directory: ${rule}`);
    await inspectRegularTree(source, { label: `ECC rule pack ${rule}` });
    sources.push({ rule, source });
  }
  return sources;
}

async function copyAgentTree(source, stage, operations, onProgress = null, { requireNonEmpty = false, allowedRelativePaths = null } = {}) {
  const allFiles = await inspectRegularTree(source, { requireNonEmpty });
  const sourceFiles = allowedRelativePaths
    ? allFiles.filter((file) => allowedRelativePaths.has(path.relative(source, file).split(path.sep).join("/")))
    : allFiles;
  await ensureDir(stage);
  let completed = 0;
  for (const file of sourceFiles) {
    const destination = path.join(stage, path.relative(source, file));
    await ensureDir(path.dirname(destination));
    await (operations.copyFile || fs.copyFile)(file, destination);
    onProgress?.(++completed, sourceFiles.length);
  }
  return sourceFiles.length;
}

export async function syncEccRulesAndAgents(options) {
  await assertWorkspaceParents(options.target);
  if (options.dryRun && !exists(options.eccCache)) return stageVerifiedResources(options);
  const { revision } = await validateEccAgentSource(options.eccCache, options.eccRevision);
  return withVerifiedEccTree(options.eccCache, revision, (eccCache) =>
    stageVerifiedResources({ ...options, eccCache, revision }));
}

async function stageVerifiedResources({ target, eccCache, revision, selectedRules, repoConfig, lock, previousEcc = lock.ecc || {}, claudeMd, nextClaudeMd, eccMode = "plugin", allAgents = false, sourceRoot = null, dryRun = false, operations = {}, progress = null, silent = false }) {
  const claudeDir = path.join(target, ".claude");
  const rulesDir = path.join(claudeDir, "rules");
  const rulesDestination = path.join(rulesDir, "ecc");
  const agentsDestination = path.join(claudeDir, "agents");
  const isStandalone = eccMode === "standalone";
  await assertWorkspaceParents(target);
  if (dryRun && !revision) {
    const operation = progress?.beginOperation?.({ id: "ecc-sync", label: isStandalone ? "Staging ECC rules, workflows, skills, and agents" : "Staging ECC rules and agents", totalUnits: 1, unitLabel: "items", weight: 3 });
    if (!silent) console.log(`[dry-run] stage ECC resources in ${claudeDir} from ${eccCache}`);
    operation?.complete({ detail: "preview" });
    await backupPaths(target, [".claude/rules/ecc", ...(isStandalone ? [".claude/commands", ".claude/rules/workflow.md"] : [])], {
      dryRun,
      progress,
      progressId: "ecc-backup",
      progressLabel: "Backing up ECC rules",
      progressWeight: 1,
      silent
    });
    return { manifest: [], revision: "dry-run", appliedCommands: [], appliedSkills: [] };
  }
  const agentsRoot = path.join(eccCache, "agents");
  const ruleSources = await validateRuleSource(path.join(eccCache, "rules"), selectedRules);
  const stackBundle = isStandalone ? selectEccWorkflowBundle(selectedRules) : null;
  const rawAgentFiles = await inspectRegularTree(agentsRoot, { requireNonEmpty: true });
  const rawAgentRelatives = rawAgentFiles.map((file) => path.relative(agentsRoot, file).split(path.sep).join("/"));
  const selectedAgentRelatives = isStandalone && !allAgents ? selectCuratedEntries(rawAgentRelatives, stackBundle.agents) : rawAgentRelatives;
  const agentFiles = rawAgentFiles.filter((file) => selectedAgentRelatives.includes(path.relative(agentsRoot, file).split(path.sep).join("/")));
  const commandSources = isStandalone ? await collectStandaloneCommandSources(eccCache, stackBundle.commands) : [];
  const skillSources = isStandalone ? await collectStandaloneSkillSources(eccCache, stackBundle.skills) : [];
  const ruleFiles = (await Promise.all(ruleSources.map(async ({ source }) => inspectRegularTree(source)))).flat();
  const totalFiles = agentFiles.length + ruleFiles.length + commandSources.length;
  const operation = progress?.beginOperation?.({ id: "ecc-sync", label: isStandalone ? "Staging ECC rules, workflows, skills, and agents" : "Staging ECC rules and agents", totalUnits: totalFiles + 4, unitLabel: "files", weight: 3 });
  await assertDirectory(rulesDestination);
  await assertDirectory(agentsDestination);
  const appliedCommands = commandSources.map(({ name }) => name);
  const appliedSkills = skillSources.map(({ name }) => name);
  const warnings = [];
  if (isStandalone && !agentFiles.length) warnings.push("No ECC agents in the pinned source matched the selected stack.");
  if (isStandalone && !appliedCommands.length) warnings.push("No ECC commands in the pinned source matched the selected stack.");
  if (isStandalone && !appliedSkills.length) warnings.push("No ECC skills in the pinned source matched the selected stack.");
  const changes = await planWorkflowChanges({
    target, previous: previousEcc, commands: appliedCommands, skills: appliedSkills, standalone: isStandalone, sourceRoot
  });
  const manifest = await buildAgentManifest(agentsRoot, agentFiles);
  const agentChanges = await planAgentChanges(agentsDestination, previousEcc, manifest, ECC_REPO_URL);
  if (dryRun) {
    await backupPaths(target, [".claude/rules/ecc", ...changes.backups], {
      dryRun, progress, progressId: "ecc-backup", progressLabel: "Backing up ECC rules", silent
    });
    operation?.complete({ detail: "preview" });
    return {manifest, revision, appliedCommands, appliedSkills, warnings};
  }
  const configPath = repoConfigPath(target);
  const lockPath = repoLockPath(target);
  const gitignorePath = path.join(target, ".repo-pattern", ".gitignore");
  const claudeMdPath = path.join(claudeDir, "CLAUDE.md");
  for (const file of [configPath, lockPath, gitignorePath, claudeMdPath]) await assertRegularFile(file);
  try {
    return await withWorkspaceTransaction(target, operations, silent, async ({ directory, replace }) => {
      const rulesStage = await fs.mkdtemp(path.join(directory, ".ecc-stage-"));
      const agentsStage = await fs.mkdtemp(path.join(directory, ".agents-stage-"));
      const commandsStage = path.join(directory, "commands");
      const skillsStage = path.join(directory, "skills");
      let completed = 0;
      const advance = (detail) => operation?.update({ completedUnits: ++completed, totalUnits: totalFiles + 4, detail });
      for (const { rule, source } of ruleSources) {
        if (operations.copyRules) await operations.copyRules(source, path.join(rulesStage, rule));
        else await copyAgentTree(source, path.join(rulesStage, rule), operations, () => advance("Staging ECC rules"));
      }
      if (isStandalone) {
        const agentsRule = path.join(rulesStage, "common", "agents.md");
        if (exists(agentsRule)) await fs.writeFile(agentsRule, transformStandaloneAgentsRule(await fs.readFile(agentsRule, "utf8")));
        await copyCommandSources(commandSources, commandsStage, operations);
        await copySkillSources(skillSources, skillsStage, operations);
      }
      await copyAgentTree(agentsRoot, agentsStage, operations, () => advance("Staging ECC agents"), {
        requireNonEmpty: true, allowedRelativePaths: new Set(selectedAgentRelatives)
      });
      await backupPaths(target, [".claude/rules/ecc", ...changes.backups], {
        progress, progressId: "ecc-backup", progressLabel: "Backing up ECC rules", progressWeight: 1, silent
      });
      await replace(rulesDestination, rulesStage);
      advance("Promoting ECC rules");
      for (const {relative, install, validate} of agentChanges) {
        await replace(path.join(agentsDestination, relative), install ? path.join(agentsStage, relative) : null, validate);
      }
      advance("Promoting ECC agents");
      if (changes.changeCommands) await replace(changes.commandsDir, appliedCommands.length ? commandsStage : null);
      for (const name of new Set([...changes.previousSkills, ...appliedSkills])) {
        await replace(path.join(changes.skillsDir, name), appliedSkills.includes(name) ? path.join(skillsStage, name) : null);
      }
      if (changes.changeWorkflow) {
        const stage = path.join(directory, "workflow.md");
        if (changes.workflow) await fs.writeFile(stage, changes.workflow);
        await replace(changes.workflowPath, changes.workflow ? stage : null);
      }
      const { workflowsSyncedBy, appliedCommands: oldCommands, appliedSkills: oldSkills, workflowSha256, retainedAgentInventory, ...ecc } = lock.ecc || {};
      const nextLock = { ...lock, ecc: {
        ...ecc,
        installMode: eccMode,
        allAgents,
        agentsSyncedBy: manifest.length ? "repo-pattern-auto-cache" : null,
        agentsSource: ECC_REPO_URL,
        agentsRevision: revision,
        appliedAgents: manifest,
        agentsAppliedAt: new Date().toISOString(),
        ...(isStandalone ? { workflowsSyncedBy: "repo-pattern-auto-cache", appliedCommands, appliedSkills, workflowSha256: changes.workflowSha256 } : {})
      } };
      if (!exists(gitignorePath)) {
        const stage = path.join(directory, "gitignore");
        await fs.writeFile(stage, "*\n");
        await replace(gitignorePath, stage);
      }
      if (nextClaudeMd !== claudeMd) {
        const stage = path.join(directory, "claude.md");
        await (operations.writeClaudeMd || fs.writeFile)(stage, nextClaudeMd, "utf8");
        await replace(claudeMdPath, stage);
      }
      const configStage = path.join(directory, "config.json");
      const lockStage = path.join(directory, "lock.json");
      await (operations.writeConfig || writePrivateJson)(configStage, repoConfig, { silent });
      await replace(configPath, configStage);
      await (operations.writeLock || writePrivateJson)(lockStage, nextLock, { silent });
      await replace(lockPath, lockStage);
      advance("Writing ECC metadata");
      operation?.complete({ detail: "completed" });
      return { manifest, revision, lock: nextLock, appliedCommands, appliedSkills, warnings };
    });
  } catch (error) {
    operation?.fail({ detail: "failed" });
    throw error;
  }
}
