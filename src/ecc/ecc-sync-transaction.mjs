import fs from "node:fs/promises";
import path from "node:path";
import { backupPaths, copyRecursive, ensureDir, ensureRepoPatternGitignore, exists, repoConfigPath, repoLockPath, writeJson } from "../shared/fs-utils.mjs";
import { buildFileManifest, inspectRegularTree } from "./ecc-agent-manifest.mjs";
import { ECC_REPO_URL, assertEccSourceMatchesHead, validateEccAgentSource } from "./ecc-source.mjs";
import { assertSafeSkillDestinations, selectEccWorkflowBundle, collectStandaloneCommandSources, collectStandaloneSkillSources, copyCommandSources, copySkillSources, promoteManagedSkills, rollbackManagedSkills, selectCuratedEntries, transformStandaloneRule } from "./ecc-workflows.mjs";

async function snapshotFile(file) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Transaction metadata must be a regular file: ${file}`);
    return { exists: true, content: await fs.readFile(file) };
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, content: null };
    throw error;
  }
}

async function restoreFile(file, snapshot) {
  if (snapshot.exists) {
    await ensureDir(path.dirname(file));
    await fs.writeFile(file, snapshot.content);
  } else {
    await fs.rm(file, { force: true });
  }
}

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
    const files = await inspectRegularTree(source, { label: `ECC rule pack ${rule}`, requireNonEmpty: true });
    sources.push({ rule, source, files });
  }
  return sources;
}

async function assertSafeDirectory(directory, label) {
  try {
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink()) throw new Error(`${label} must not be a symlink.`);
    if (!stat.isDirectory()) throw new Error(`${label} must be a directory.`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function assertDestinationDirectory(destination, label) {
  await assertSafeDirectory(destination, label);
}

async function assertSafeTransactionParents(target, claudeDir, rulesDir) {
  await assertSafeDirectory(target, "Target");
  await assertSafeDirectory(claudeDir, ".claude");
  await assertSafeDirectory(rulesDir, ".claude/rules");
  await assertSafeDirectory(path.join(target, ".repo-pattern"), ".repo-pattern");
  await assertSafeDirectory(path.join(target, ".repo-pattern", "backups"), ".repo-pattern/backups");
}

async function copyFiles(source, sourceFiles, stage, operations, onProgress) {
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

export async function syncEccRulesAndAgents({ target, eccCache, selectedRules, domains = null, repoConfig, lock, claudeMd, nextClaudeMd, eccMode = "plugin", allAgents = false, sourceRoot = null, dryRun = false, operations = {}, progress = null, silent = false }) {
  const claudeDir = path.join(target, ".claude");
  const rulesDir = path.join(claudeDir, "rules");
  const rulesDestination = path.join(rulesDir, "ecc");
  const agentsDestination = path.join(claudeDir, "agents");
  const commandsDestination = path.join(claudeDir, "commands");
  const skillsDestination = path.join(claudeDir, "skills");
  const workflowRuleDestination = path.join(rulesDir, "workflow.md");
  const isStandalone = eccMode === "standalone";
  const previouslyManaged = lock.ecc?.workflowsSyncedBy === "repo-pattern-auto-cache";
  const previousCommands = new Set(previouslyManaged ? lock.ecc.appliedCommands || [] : []);
  const previousAppliedSkills = previouslyManaged ? lock.ecc.appliedSkills || [] : [];
  if (dryRun) {
    const operation = progress?.beginOperation?.({ id: "ecc-sync", label: isStandalone ? "Staging ECC rules, workflows, skills, and agents" : "Staging ECC rules and agents", totalUnits: 1, unitLabel: "items", weight: 3 });
    if (!silent) console.log(`[dry-run] stage and atomically replace ${rulesDestination}${isStandalone ? `, ${agentsDestination}, ${commandsDestination}, and ${skillsDestination}` : ` and ${agentsDestination}`} from ${eccCache}`);
    if (!silent && !isStandalone && previouslyManaged) {
      console.log(`[dry-run] retire ${previousCommands.size} standalone commands and ${previousAppliedSkills.length} skills listed in the ECC lock`);
    }
    operation?.complete({ detail: "preview" });
    await backupPaths(target, [".claude/rules/ecc", ...(isStandalone || previouslyManaged ? [".claude/commands"] : []), ...(isStandalone ? [".claude/rules/workflow.md"] : [])], {
      dryRun,
      progress,
      progressId: "ecc-backup",
      progressLabel: "Backing up ECC rules",
      progressWeight: 1,
      silent
    });
    return { manifest: [], revision: "dry-run", appliedCommands: [], appliedSkills: [] };
  }
  const { agentsRoot, revision, agentFiles: rawAgentFiles } = await validateEccAgentSource(eccCache);
  const ruleSources = await validateRuleSource(path.join(eccCache, "rules"), selectedRules);
  const stackBundle = isStandalone ? selectEccWorkflowBundle(selectedRules, { domains }) : null;
  const rawAgentRelatives = rawAgentFiles.map((file) => path.relative(agentsRoot, file).split(path.sep).join("/"));
  const selectedAgentRelatives = isStandalone && !allAgents ? selectCuratedEntries(rawAgentRelatives, stackBundle.agents) : rawAgentRelatives;
  const selectedAgentSet = new Set(selectedAgentRelatives);
  const agentFiles = rawAgentFiles.filter((file) => selectedAgentSet.has(path.relative(agentsRoot, file).split(path.sep).join("/")));
  const commandSources = isStandalone ? await collectStandaloneCommandSources(eccCache, stackBundle.commands) : [];
  const skillSources = isStandalone ? await collectStandaloneSkillSources(eccCache, stackBundle.skills) : [];
  const totalFiles = ruleSources.reduce((total, pack) => total + pack.files.length, agentFiles.length + commandSources.length);
  const operation = progress?.beginOperation?.({ id: "ecc-sync", label: isStandalone ? "Staging ECC rules, workflows, skills, and agents" : "Staging ECC rules and agents", totalUnits: totalFiles + 4, unitLabel: "files", weight: 3 });
  let completed = 0;
  assertEccSourceMatchesHead(eccCache);
  await assertSafeTransactionParents(target, claudeDir, rulesDir);
  await ensureDir(claudeDir);
  await ensureDir(rulesDir);
  await assertSafeTransactionParents(target, claudeDir, rulesDir);
  await assertDestinationDirectory(rulesDestination, ".claude/rules/ecc");
  await assertDestinationDirectory(agentsDestination, ".claude/agents");
  if (isStandalone || previouslyManaged) {
    await assertDestinationDirectory(commandsDestination, ".claude/commands");
    await assertDestinationDirectory(skillsDestination, ".claude/skills");
    await assertSafeSkillDestinations(skillsDestination, previousAppliedSkills, skillSources.map(({ name }) => name));
  }
  const rulesBackup = path.join(rulesDir, `.ecc-backup-${process.pid}-${Date.now()}`);
  const agentsBackup = path.join(claudeDir, `.agents-backup-${process.pid}-${Date.now()}`);
  const commandsBackup = path.join(claudeDir, `.commands-backup-${process.pid}-${Date.now()}`);
  const configPath = repoConfigPath(target);
  const lockPath = repoLockPath(target);
  const gitignorePath = path.join(target, ".repo-pattern", ".gitignore");
  const claudeMdPath = path.join(claudeDir, "CLAUDE.md");
  const snapshots = await Promise.all([snapshotFile(configPath), snapshotFile(lockPath), snapshotFile(gitignorePath), snapshotFile(claudeMdPath), snapshotFile(workflowRuleDestination)]);
  let rulesStage = null;
  let agentsStage = null;
  let commandsStage = null;
  let skillsStage = null;
  let skillsBackup = null;
  let movedRules = false;
  let movedAgents = false;
  let movedCommands = false;
  let promotedRules = false;
  let promotedAgents = false;
  let promotedCommands = false;
  const skillTx = { movedSkills: [], promotedSkills: [] };
  let copiedCommands = [];
  let copiedSkills = [];
  let hasStagedCommands = false;
  try {
    await ensureRepoPatternGitignore(target, { dryRun, silent });
    rulesStage = await fs.mkdtemp(path.join(rulesDir, ".ecc-stage-"));
    agentsStage = await fs.mkdtemp(path.join(claudeDir, ".agents-stage-"));
    for (const { rule, source, files } of ruleSources) {
      if (operations.copyRules) {
        await operations.copyRules(source, path.join(rulesStage, rule));
        completed += files.length;
        operation?.update({ completedUnits: completed, totalUnits: totalFiles + 4, detail: `${completed}/${totalFiles} files` });
      } else {
        await copyFiles(source, files, path.join(rulesStage, rule), operations, (count, total) => {
          operation?.update({ completedUnits: completed + count, totalUnits: totalFiles + 4, detail: `${completed + count}/${totalFiles} files` });
          if (count === total) completed += total;
        });
      }
    }
    if (isStandalone) {
      // All other packs retain their exact upstream contents and path scopes.
      if (selectedRules.includes("common")) {
        for (const name of ["agents.md", "development-workflow.md"]) {
          const file = path.join(rulesStage, "common", name);
          if (!exists(file)) continue;
          const raw = await fs.readFile(file, "utf8");
          const transformed = transformStandaloneRule("common", name, raw);
          if (transformed !== raw) await fs.writeFile(file, transformed, "utf8");
        }
      }
      const workflowSrc = sourceRoot ? path.join(sourceRoot, ".claude.example", "rules", "workflow.md") : null;
      if (!exists(workflowRuleDestination) && workflowSrc && exists(workflowSrc)) {
        await copyRecursive(workflowSrc, workflowRuleDestination, { dryRun, silent: true });
      }
    }
    if (commandSources.length || previousCommands.size) {
      commandsStage = await fs.mkdtemp(path.join(claudeDir, ".commands-stage-"));
      const incoming = new Set(commandSources.map(({ name }) => name));
      if (exists(commandsDestination)) {
        for (const file of await inspectRegularTree(commandsDestination, { label: ".claude/commands" })) {
          const name = path.relative(commandsDestination, file).split(path.sep).join("/");
          if (previousCommands.has(name)) continue;
          if (incoming.has(name)) throw new Error(`ECC command conflicts with project command: ${name}`);
          const destination = path.join(commandsStage, name);
          await ensureDir(path.dirname(destination));
          await fs.copyFile(file, destination);
          hasStagedCommands = true;
        }
      }
      copiedCommands = await copyCommandSources(commandSources, commandsStage, { agents: selectedAgentRelatives });
      hasStagedCommands ||= copiedCommands.length > 0;
      completed += copiedCommands.length;
    }
    if (skillSources.length || previousAppliedSkills.length) {
      skillsStage = await fs.mkdtemp(path.join(claudeDir, ".skills-stage-"));
      skillsBackup = await fs.mkdtemp(path.join(claudeDir, ".skills-backup-"));
      copiedSkills = await copySkillSources(skillSources, skillsStage, operations);
    }
    await copyFiles(agentsRoot, agentFiles, agentsStage, operations, (count, total) => {
      operation?.update({ completedUnits: completed + count, totalUnits: totalFiles + 4, detail: `${completed + count}/${totalFiles} files` });
      if (count === total) completed += total;
    });
    const [manifest, ruleManifest] = await Promise.all([buildFileManifest(agentsStage), buildFileManifest(rulesStage)]);
    await backupPaths(target, [
      ".claude/rules/ecc",
      ...(commandsStage && exists(commandsDestination) ? [".claude/commands"] : []),
      ...previousAppliedSkills.filter((skill) => exists(path.join(skillsDestination, skill))).map((skill) => `.claude/skills/${skill}`)
    ], {
      dryRun,
      progress,
      progressId: "ecc-backup",
      progressLabel: "Backing up ECC rules",
      progressWeight: 1,
      silent
    });
    if (exists(rulesDestination)) {
      await (operations.rename || fs.rename)(rulesDestination, rulesBackup);
      movedRules = true;
    }
    if (exists(agentsDestination)) {
      await (operations.rename || fs.rename)(agentsDestination, agentsBackup);
      movedAgents = true;
    }
    if (commandsStage && exists(commandsDestination)) {
      await (operations.rename || fs.rename)(commandsDestination, commandsBackup);
      movedCommands = true;
    }
    await (operations.rename || fs.rename)(rulesStage, rulesDestination);
    promotedRules = true;
    operation?.update({ completedUnits: ++completed, totalUnits: totalFiles + 4, detail: "Promoting ECC rules" });
    await (operations.rename || fs.rename)(agentsStage, agentsDestination);
    promotedAgents = true;
    operation?.update({ completedUnits: ++completed, totalUnits: totalFiles + 4, detail: "Promoting ECC agents" });
    if (hasStagedCommands) {
      await (operations.rename || fs.rename)(commandsStage, commandsDestination);
      promotedCommands = true;
    }
    if (skillsStage && skillsBackup) {
      await promoteManagedSkills({
        ...skillTx,
        skillsDestination,
        skillsStage,
        skillsBackup,
        previousSkills: previousAppliedSkills,
        newSkills: copiedSkills,
        rename: operations.rename || fs.rename
      });
    }
    const { workflowsSyncedBy, appliedCommands, appliedSkills, ...priorEcc } = lock.ecc || {};
    const nextLock = {
      ...lock,
      ecc: {
        ...priorEcc,
        installMode: eccMode,
        agentsSyncedBy: "repo-pattern-auto-cache",
        agentsSource: ECC_REPO_URL,
        agentsRevision: revision,
        appliedAgents: manifest,
        ruleManifest,
        agentsAppliedAt: new Date().toISOString(),
        ...(isStandalone ? { workflowsSyncedBy: "repo-pattern-auto-cache", appliedCommands: copiedCommands, appliedSkills: copiedSkills } : {})
      }
    };
    if (nextClaudeMd !== claudeMd) await (operations.writeClaudeMd || fs.writeFile)(claudeMdPath, nextClaudeMd, "utf8");
    await (operations.writeConfig || writeJson)(configPath, repoConfig, { dryRun, silent });
    await (operations.writeLock || writeJson)(lockPath, nextLock, { dryRun, silent });
    operation?.update({ completedUnits: ++completed, totalUnits: totalFiles + 4, detail: "Writing ECC metadata" });
    operation?.complete({ detail: "completed" });
    try {
      await Promise.all([movedRules ? (operations.removeBackup || fs.rm)(rulesBackup, { recursive: true, force: true }) : undefined, movedAgents ? (operations.removeBackup || fs.rm)(agentsBackup, { recursive: true, force: true }) : undefined, movedCommands ? (operations.removeBackup || fs.rm)(commandsBackup, { recursive: true, force: true }) : undefined, skillsBackup ? (operations.removeBackup || fs.rm)(skillsBackup, { recursive: true, force: true }) : undefined]);
    } catch (cleanupError) {
      if (!silent) console.warn(`WARN: ECC synchronization backup cleanup failed after commit: ${cleanupError.message}`);
    }
    return { manifest, revision, lock: nextLock, appliedCommands: copiedCommands, appliedSkills: copiedSkills };
  } catch (error) {
    operation?.fail({ detail: "failed" });
    try {
      if (skillsBackup) await rollbackManagedSkills({ skillsDestination, skillsBackup, ...skillTx });
      if (promotedCommands) await fs.rm(commandsDestination, { recursive: true, force: true });
      if (promotedAgents) await fs.rm(agentsDestination, { recursive: true, force: true });
      if (promotedRules) await fs.rm(rulesDestination, { recursive: true, force: true });
      if (movedCommands && exists(commandsBackup)) await fs.rename(commandsBackup, commandsDestination);
      if (movedAgents && exists(agentsBackup)) await fs.rename(agentsBackup, agentsDestination);
      if (movedRules && exists(rulesBackup)) await fs.rename(rulesBackup, rulesDestination);
      await Promise.all([restoreFile(configPath, snapshots[0]), restoreFile(lockPath, snapshots[1]), restoreFile(gitignorePath, snapshots[2]), restoreFile(claudeMdPath, snapshots[3]), restoreFile(workflowRuleDestination, snapshots[4])]);
    } catch (rollbackError) {
      if (!silent) console.warn(`WARN: ECC synchronization rollback failed: ${rollbackError.message}`);
    }
    throw error;
  } finally {
    await Promise.all([rulesStage ? fs.rm(rulesStage, { recursive: true, force: true }) : undefined, agentsStage ? fs.rm(agentsStage, { recursive: true, force: true }) : undefined, commandsStage ? fs.rm(commandsStage, { recursive: true, force: true }) : undefined, skillsStage ? fs.rm(skillsStage, { recursive: true, force: true }) : undefined, skillsBackup ? fs.rm(skillsBackup, { recursive: true, force: true }) : undefined, !movedRules ? fs.rm(rulesBackup, { recursive: true, force: true }) : undefined, !movedAgents ? fs.rm(agentsBackup, { recursive: true, force: true }) : undefined, !movedCommands ? fs.rm(commandsBackup, { recursive: true, force: true }) : undefined]);
  }
}
