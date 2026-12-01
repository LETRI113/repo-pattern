import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { writeIgnoredClaudeSettings, backupPaths, copyRecursiveWithProgress, ensureDir, ensureRepoPatternGitignore, exists, isTracked, readRepoConfig, readRepoLock, removePath, repoConfigPath, repoLockPath, scanCopyTree, writeJson } from "./shared/fs-utils.mjs";
import { runGitWithProgress } from "./shared/git-progress.mjs";
export { OPTIONAL_SKILLS } from "./optional-skill-registry.mjs";
import { OPTIONAL_SKILLS } from "./optional-skill-registry.mjs";
import { printSummary } from "./ui/prompt.mjs";


export const OPTIONAL_SKILL_GROUPS = [
  ["Design and frontend", ["taste", "ui-ux-pro-max", "impeccable", "huashu-design"]],
  ["Project patterns", ["nextjs-pattern", "fastapi-pattern"]],
  ["Documentation", ["document-specialist"]],
  ["Terminal workflow", ["herdr"]]
];

export function groupedOptionalSkillOptions(skills) {
  const byValue = new Map(skills.map((skill) => [skill.value, skill]));
  return OPTIONAL_SKILL_GROUPS.flatMap(([label, values]) => [
    { group: true, label },
    ...values.map((value) => byValue.get(value))
  ]);
}

function knownSkill(value) {
  return OPTIONAL_SKILLS.find((skill) => skill.value === value);
}

export function normalizeOptionalSkills(skills = []) {
  return [...new Set((skills || []).filter(Boolean))];
}

export function invalidOptionalSkills(skills = []) {
  return normalizeOptionalSkills(skills).filter((skill) => !knownSkill(skill));
}

export function expectedOptionalSkillDirs(optionalSkills = []) {
  return [...new Set(optionalSkills.flatMap((entry) => {
    const skill = knownSkill(entry?.name);
    if (!skill || skill.source !== entry?.source || skill.revision !== entry?.revision || skill.plugin) return [];
    return skill.installedDirs;
  }))].sort();
}

function pluginId(skill) {
  return `${skill.plugin.name}@${skill.plugin.marketplace}`;
}

export function selectedPluginSkills(skills = []) {
  return normalizeOptionalSkills(skills).map(knownSkill).filter((skill) => skill?.plugin);
}

export function reconcilePluginSkillSettings(settings = {}, skills = []) {
  const enabledPlugins = { ...(settings.enabledPlugins || {}) };
  const extraKnownMarketplaces = { ...(settings.extraKnownMarketplaces || {}) };
  for (const skill of OPTIONAL_SKILLS.filter((entry) => entry.plugin)) {
    delete enabledPlugins[pluginId(skill)];
    delete extraKnownMarketplaces[skill.plugin.marketplace];
  }
  return applyPluginSkillSettings({ ...settings, enabledPlugins, extraKnownMarketplaces }, selectedPluginSkills(skills));
}

export function applyPluginSkillSettings(settings = {}, skills = []) {
  const next = {
    ...settings,
    enabledPlugins: { ...(settings.enabledPlugins || {}) },
    extraKnownMarketplaces: { ...(settings.extraKnownMarketplaces || {}) }
  };
  for (const skill of skills) {
    next.enabledPlugins[pluginId(skill)] = true;
    next.extraKnownMarketplaces[skill.plugin.marketplace] = {
      source: {
        source: "git",
        url: skill.source
      }
    };
  }
  return next;
}

async function writePluginSkillSettings({ target, skills, dryRun, silent = false }) {
  if (skills.length === 0) return;
  if (isTracked(target, ".claude/settings.local.json")) throw new Error(".claude/settings.local.json is tracked. Untrack it before writing local plugin settings.");
  const file = path.join(target, ".claude", "settings.local.json");
  await writeIgnoredClaudeSettings(target, file, (settings) => applyPluginSkillSettings(settings, skills), {
    dryRun,
    label: ".claude/settings.local.json",
    parentLabel: ".claude",
    silent
  });
}

function gitOutput(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function verifyRevision(cacheDir, skill) {
  const actual = gitOutput(["rev-parse", "HEAD"], cacheDir);
  if (actual !== skill.revision) throw new Error(`${skill.value} cache revision mismatch: expected ${skill.revision}, got ${actual}`);
}

async function rejectSymlinks(root) {
  const stat = await fs.lstat(root);
  if (stat.isSymbolicLink()) throw new Error(`Optional skill source contains symlink: ${root}`);
  if (!stat.isDirectory()) return;

  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    await rejectSymlinks(path.join(root, entry.name));
  }
}

async function syncSkillCache(target, skill, { dryRun = false, progress = null, silent = false, output = null } = {}) {
  const cacheRoot = path.join(target, ".repo-pattern", "cache", "skills");
  const cacheDir = path.join(cacheRoot, skill.value);
  const cloneArgs = ["clone", "--progress", ...(skill.partialClone ? ["--filter=blob:none"] : []), skill.source, cacheDir];
  const operation = progress?.beginOperation?.({ id: `skill-git-${skill.value}`, label: `Syncing ${skill.value}`, totalUnits: 100, weight: 2 });

  if (exists(path.join(cacheDir, ".git"))) {
    if (!dryRun) {
      try {
        await runGitWithProgress(["fetch", "--progress", "origin", skill.revision], {
          cwd: cacheDir,
          onProgress: ({ percent, detail }) => operation?.update({ completedUnits: percent, totalUnits: 100, detail })
        });
        await runGitWithProgress(["checkout", "--quiet", skill.revision], { cwd: cacheDir });
        verifyRevision(cacheDir, skill);
        operation?.complete({ detail: "completed" });
      } catch (error) {
        operation?.fail({ detail: "failed" });
        throw error;
      }
    } else operation?.complete({ detail: "preview" });
    return cacheDir;
  }

  if (dryRun) {
    if (!silent) {
      output?.log?.(`[dry-run] git ${cloneArgs.join(" ")}`);
      output?.log?.(`[dry-run] git -C ${cacheDir} checkout ${skill.revision}`);
    }
    operation?.complete({ detail: "preview" });
    return cacheDir;
  }

  await ensureDir(cacheRoot);
  try {
    await runGitWithProgress(cloneArgs, {
      cwd: target,
      onProgress: ({ percent, detail }) => operation?.update({ completedUnits: percent, totalUnits: 100, detail })
    });
    await runGitWithProgress(["checkout", "--quiet", skill.revision], { cwd: cacheDir });
    verifyRevision(cacheDir, skill);
    operation?.complete({ detail: "completed" });
  } catch (error) {
    operation?.fail({ detail: "failed" });
    throw error;
  }
  return cacheDir;
}

async function copySkill(skill, cacheDir, destRoot, { dryRun = false, progress = null, silent = false, output = null } = {}) {
  const resources = [];
  let installedDirs = [];
  let operation = dryRun
    ? progress?.beginOperation?.({ id: `skill-copy-${skill.value}`, label: `Copying ${skill.value}`, totalUnits: 1, unitLabel: "items", weight: 2 })
    : null;

  if (skill.includePaths) {
    const destination = path.join(destRoot, skill.destName);
    for (const relPath of skill.includePaths) {
      const source = path.join(cacheDir, relPath);
      if (!dryRun && !exists(source)) throw new Error(`${skill.value} source path not found: ${relPath}`);
      if (!dryRun) await rejectSymlinks(source);
      resources.push({ source, destination: path.join(destination, relPath) });
    }
    installedDirs = [skill.destName];
  } else if (skill.sourceSubdir) {
    const source = path.join(cacheDir, skill.sourceSubdir);
    if (!dryRun && !exists(source)) throw new Error(`${skill.value} source dir not found: ${skill.sourceSubdir}`);
    if (!dryRun) await rejectSymlinks(source);
    resources.push({ source, destination: path.join(destRoot, skill.destName) });
    installedDirs = [skill.destName];
  } else if (skill.sourceDir) {
    const sourceDir = path.join(cacheDir, skill.sourceDir);
    if (!dryRun && !exists(sourceDir)) throw new Error(`${skill.value} source dir not found: ${skill.sourceDir}`);
    if (dryRun) {
      output?.log?.(`[dry-run] copy ${sourceDir} -> ${destRoot}`);
      operation?.complete({ detail: "preview" });
      return [skill.sourceDir];
    }
    await rejectSymlinks(sourceDir);
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries.filter((item) => item.isDirectory())) {
      resources.push({ source: path.join(sourceDir, entry.name), destination: path.join(destRoot, entry.name) });
      installedDirs.push(entry.name);
    }
  } else {
    if (!dryRun) await rejectSymlinks(cacheDir);
    const destination = path.join(destRoot, skill.destName);
    if (dryRun) {
      if (!silent) {
        output?.log?.(`[dry-run] copy ${cacheDir} -> ${destination}`);
        output?.log?.(`[dry-run] rm -rf ${path.join(destination, ".git")}`);
      }
      operation?.complete({ detail: "preview" });
      return [skill.destName];
    }
    resources.push({ source: cacheDir, destination });
    installedDirs = [skill.destName];
  }

  const trees = dryRun ? [] : await Promise.all(resources.map(async (resource) => ({ ...resource, tree: await scanCopyTree(resource.source) })));
  const totalFiles = trees.reduce((total, resource) => total + resource.tree.files, 0);
  const totalBytes = trees.reduce((total, resource) => total + resource.tree.bytes, 0);
  operation = progress?.beginOperation?.({ id: `skill-copy-${skill.value}`, label: `Copying ${skill.value}`, totalUnits: totalFiles || resources.length, unitLabel: "files", weight: 2 });
  let completedFiles = 0;
  let completedBytes = 0;

  try {
    for (const resource of trees) {
      await copyRecursiveWithProgress(resource.source, resource.destination, {
        silent,
        onProgress: ({ completedFiles: files, completedBytes: bytes }) => {
          const nextFiles = completedFiles + files;
          const nextBytes = completedBytes + bytes;
          const detail = totalBytes > 0
            ? `${nextFiles}/${totalFiles} files · ${nextBytes}/${totalBytes} bytes`
            : `${nextFiles}/${totalFiles} files`;
          operation?.update({ completedUnits: nextFiles, totalUnits: totalFiles || resources.length, detail });
        }
      });
      completedFiles += resource.tree.files;
      completedBytes += resource.tree.bytes;
    }
    if (!skill.sourceDir) await removePath(path.join(destRoot, skill.destName, ".git"), { dryRun, silent });
    operation?.complete({ detail: dryRun ? "preview" : "completed" });
  } catch (error) {
    operation?.fail({ detail: "failed" });
    throw error;
  }
  return installedDirs;
}

export async function applyOptionalSkills({
  target,
  skills = [],
  dryRun = false,
  reconcile = false,
  previousOptionalSkills = null,
  progress = null,
  silent = false,
  output = null,
  skillDefinitions = OPTIONAL_SKILLS
}) {
  const known = (value) => skillDefinitions.find((skill) => skill.value === value);
  const selected = normalizeOptionalSkills(skills);
  const invalid = selected.filter((skill) => !known(skill));
  if (invalid.length > 0) throw new Error(`Unknown optional skill(s): ${invalid.join(", ")}`);

  const chosen = selected.map(known);
  const repoConfig = await readRepoConfig(target, {});
  const previousSkills = previousOptionalSkills || repoConfig.optionalSkills || [];
  const desired = reconcile
    ? chosen
    : [...new Set([...previousSkills, ...chosen].map((entry) => entry.name || entry.value))]
      .map(known)
      .filter(Boolean);
  const pluginSkills = desired.filter((skill) => skill.plugin);
  const localSkills = desired.filter((skill) => !skill.plugin);
  const shouldSyncLocalSkills = reconcile || chosen.some((skill) => !skill.plugin);
  const destRoot = path.join(target, ".claude", "skills");
  if (!reconcile) await writePluginSkillSettings({ target, skills: pluginSkills, dryRun, silent });

  const appliedSkills = [];
  if (shouldSyncLocalSkills) {
    await backupPaths(target, [".claude/skills"], {
      dryRun,
      progress,
      progressId: "skills-backup",
      progressLabel: "Backing up local skills",
      progressWeight: 1,
      silent
    });
    const previousLocalSkills = previousSkills.filter((entry) => {
      const skill = knownSkill(entry.name);
      return skill && !skill.plugin;
    });
    for (const skill of previousLocalSkills) {
      for (const dir of skill.installedDirs || []) await removePath(path.join(destRoot, dir), { dryRun, silent });
    }
    if (localSkills.length > 0) {
      await ensureDir(destRoot, { dryRun, silent });
      await ensureRepoPatternGitignore(target, { dryRun, silent });
      for (const skill of localSkills) {
        const cacheDir = await syncSkillCache(target, skill, { dryRun, progress, silent, output });
        const installedDirs = await copySkill(skill, cacheDir, destRoot, { dryRun, progress, silent, output });
        appliedSkills.push({ name: skill.value, source: skill.source, revision: skill.revision, license: skill.license, installedDirs });
      }
    } else if (!dryRun) {
      try {
        await fs.rmdir(destRoot);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    }
    const repoPatternDir = path.join(target, ".repo-pattern");
    if (dryRun) {
      if (!silent) {
        output?.log?.(`[dry-run] rm -rf ${path.join(repoPatternDir, "cache")}`);
        output?.log?.(`[dry-run] rmdir ${repoPatternDir} if empty`);
      }
    } else {
      await removePath(path.join(repoPatternDir, "cache"), { silent });
      try {
        await fs.rmdir(repoPatternDir);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    }
  } else {
    appliedSkills.push(...(repoConfig.optionalSkills || []).filter((entry) => !knownSkill(entry.name)?.plugin));
  }

  appliedSkills.push(...pluginSkills.map((skill) => ({ name: skill.value, source: skill.source, revision: skill.revision, license: skill.license, installedDirs: [], plugin: skill.plugin })));

  repoConfig.runtime = { ...(repoConfig.runtime || {}), localSkills: localSkills.length > 0 };
  repoConfig.optionalSkills = appliedSkills.map(({ name, source, revision, license, installedDirs, plugin }) => ({ name, source, revision, license, installedDirs, ...(plugin ? { plugin } : {}) }));
  await writeJson(repoConfigPath(target), repoConfig, { dryRun, silent });

  await ensureRepoPatternGitignore(target, { dryRun, silent });
  const lockPath = repoLockPath(target);
  const lock = await readRepoLock(target, {});
  lock.optionalSkills = { appliedSkills, appliedAt: new Date().toISOString() };
  await writeJson(lockPath, lock, { dryRun, silent });

  if (!silent) (output?.summary || printSummary)("Applied optional skills", [
    ["Plugin settings", pluginSkills.length ? ".claude/settings.local.json" : "none"],
    ["Local skill path", localSkills.length ? path.relative(target, destRoot) : "none"],
    ["Skills", selected.join(", ") || "none"]
  ], { progress });

  return { selectedSkills: selected, appliedSkills };
}
