import fs from "node:fs/promises";
import path from "node:path";
import { exists, isTracked, readJson, readRepoConfig, readRepoLock } from "./shared/fs-utils.mjs";
import { validateProjectGstack } from "./gstack/gstack.mjs";
import { expectedOptionalSkillDirs } from "./skills.mjs";
import { hasManagedCommandInventory } from "./ecc/ecc-workflow-ownership.mjs";

const HARDCODED_PATH_RE = /"\/home\/|"\/Users\/|"[A-Za-z]:\\\\/;
const GENERATED_ATTRIBUTION_HOOK_SOURCE = "generated-attribution-removal";
const AGENT_INPUT_HOOK_SOURCE = "agent-input-sanitization";
const MANAGED_SAFETY_HOOK_SOURCES = new Set([GENERATED_ATTRIBUTION_HOOK_SOURCE, AGENT_INPUT_HOOK_SOURCE]);

function hasManagedGeneratedAttributionHook(settings) {
  return Object.values(settings.hooks || {}).flat().some((entry) => entry?._repo_pattern_source === GENERATED_ATTRIBUTION_HOOK_SOURCE);
}

function hasOnlyGeneratedAttributionHooks(settings) {
  return Object.values(settings.hooks || {}).flat().every((entry) => MANAGED_SAFETY_HOOK_SOURCES.has(entry?._repo_pattern_source));
}

async function hasOnlyGeneratedAttributionHookFile(target, settings) {
  const hooksDir = path.join(target, ".claude", "hooks");
  const required = new Set();
  for (const entry of Object.values(settings.hooks || {}).flat()) {
    if (entry?._repo_pattern_source === GENERATED_ATTRIBUTION_HOOK_SOURCE) required.add("remove-generated-attribution.mjs");
    if (entry?._repo_pattern_source === AGENT_INPUT_HOOK_SOURCE) required.add("sanitize-agent-input.mjs");
    for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
      const match = /\.claude\/hooks\/([^"'/\s]+)/.exec(hook?.command || "");
      if (match) required.add(match[1]);
    }
  }
  if (!exists(hooksDir)) return required.size === 0;
  try {
    if (!(await fs.lstat(hooksDir)).isDirectory()) return false;
    const entries = await fs.readdir(hooksDir, { withFileTypes: true });
    const config = await readRepoConfig(target, {});
    const hasHerdr = expectedOptionalSkillDirs(config.optionalSkills || []).includes("herdr");
    const allowed = ["remove-generated-attribution.mjs", "sanitize-agent-input.mjs", ...(hasHerdr ? ["herdr-agent-state.sh"] : [])];
    const present = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    return entries.length > 0 && entries.every((entry) => entry.isFile() && allowed.includes(entry.name)) && [...required].every((name) => present.has(name));
  } catch {
    return false;
  }
}

async function fileContains(file, regex) {
  if (!exists(file)) return false;
  const text = await fs.readFile(file, "utf8");
  return regex.test(text);
}

async function isOnlyEccRulesDir(target, allowWorkflowRule = false) {
  const rulesDir = path.join(target, ".claude", "rules");
  if (!exists(rulesDir)) return false;
  try {
    const entries = await fs.readdir(rulesDir, { withFileTypes: true });
    const hasEcc = entries.some((entry) => entry.name === "ecc" && entry.isDirectory());
    const onlyAllowed = entries.every((entry) =>
      (entry.name === "ecc" && entry.isDirectory()) ||
      (allowWorkflowRule && entry.name === "workflow.md" && entry.isFile())
    );
    return hasEcc && onlyAllowed;
  } catch {
    return false;
  }
}

function hasNonEmptyObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
}

async function listDirNames(dir) {
  if (!exists(dir)) return [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

export async function auditProject(target, { output = null, silent = false } = {}) {
  let settings;
  try {
    settings = await readJson(path.join(target, ".claude", "settings.json"), {});
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    settings = {};
  }
  const repoPattern = await readRepoConfig(target, null);
  const lock = await readRepoLock(target, {});

  const workflow = repoPattern?.workflow;
  const usesGstack = workflow === "gstack" || workflow === "ecc-gstack";
  const gstack = usesGstack ? await validateProjectGstack(target) : null;
  const skillsRoot = path.join(target, ".claude", "skills");
  const actualSkillDirs = await listDirNames(skillsRoot);
  const managedEccSkills = Array.isArray(lock.ecc?.appliedSkills) ? lock.ecc.appliedSkills : [];
  const expectedSkillDirs = [
    ...expectedOptionalSkillDirs(repoPattern?.optionalSkills || []),
    ...managedEccSkills,
    ...(gstack?.wrappers || []).map((wrapper) => path.relative(skillsRoot, path.join(target, wrapper)).split(path.sep)[0]),
    ...(usesGstack ? ["gstack"] : [])
  ].sort();
  const hasOnlyManagedSkills = JSON.stringify(actualSkillDirs) === JSON.stringify([...new Set(expectedSkillDirs)].sort());
  const eccRulesDir = path.join(target, ".claude", "rules", "ecc");
  const hasClaudeEccRulesDir = exists(eccRulesDir);
  const eccRulePackDirs = await listDirNames(eccRulesDir);
  const agentsDir = path.join(target, ".claude", "agents");
  const hasClaudeAgentsDir = exists(agentsDir);
  const agentEntries = await listDirNames(agentsDir);
  const hasMcpJson = exists(path.join(target, ".mcp.json"));
  const hasHardcodedMcpPath = hasMcpJson
    ? await fileContains(path.join(target, ".mcp.json"), HARDCODED_PATH_RE)
    : false;

  const hasManagedEccWorkflows = await hasManagedCommandInventory(target, lock.ecc);
  const allowWorkflowRule = repoPattern?.ecc?.installMode === "standalone" || hasManagedEccWorkflows;
  const result = {
    target,
    hasClaudeDir: exists(path.join(target, ".claude")),
    hasMcpJson,
    hasHardcodedMcpPath,
    hasSettingsLocalTracked: isTracked(target, ".claude/settings.local.json"),
    hasSettingsHooks: hasNonEmptyObject(settings.hooks),
    hasManagedGeneratedAttributionHook: hasManagedGeneratedAttributionHook(settings),
    hasOnlyGeneratedAttributionHooks: hasOnlyGeneratedAttributionHooks(settings),
    hasClaudeSkillsDir: exists(path.join(target, ".claude", "skills")),
    actualSkillDirs,
    expectedSkillDirs,
    hasOnlyManagedSkills,
    hasClaudeCommandsDir: exists(path.join(target, ".claude", "commands")),
    hasManagedEccWorkflows,
    hasClaudeWorkflowRule: exists(path.join(target, ".claude", "rules", "workflow.md")),
    hasClaudeHooksDir: exists(path.join(target, ".claude", "hooks")),
    hasOnlyGeneratedAttributionHookFile: await hasOnlyGeneratedAttributionHookFile(target, settings),
    hasClaudeScriptsDir: exists(path.join(target, ".claude", "scripts")),
    hasClaudeRulesDir: exists(path.join(target, ".claude", "rules")),
    hasClaudeAgentsDir,
    agentEntries,
    hasManagedEccAgents: lock.ecc?.agentsSyncedBy === "repo-pattern-auto-cache" || (lock.ecc?.appliedAgents || []).length > 0,
    hasOnlyEccRulesDir: await isOnlyEccRulesDir(target, allowWorkflowRule),
    hasManagedEccRules: lock.ecc?.rulesSyncedBy === "repo-pattern-auto-cache" || (lock.ecc?.appliedRules || []).length > 0,
    hasClaudeEccRulesDir,
    eccRulePackDirs,
    hasRepoPatternJson: !!repoPattern,
    repoPattern,
    lock,
    gstack
  };

  const allowSourceSkills = repoPattern?.mode === "template";
  const usesEcc = workflow === "ecc-native" || workflow === "ecc-gstack";
  const legacy = (
    (result.hasSettingsHooks && !usesGstack && !result.hasOnlyGeneratedAttributionHooks && !result.hasRepoPatternJson) ||
    (result.hasClaudeSkillsDir && !repoPattern && !allowSourceSkills) ||
    (result.hasClaudeCommandsDir && !result.hasManagedEccWorkflows) ||
    !result.hasOnlyGeneratedAttributionHookFile ||
    result.hasClaudeScriptsDir ||
    (result.hasClaudeRulesDir && (repoPattern
      ? ((result.hasClaudeEccRulesDir && !result.hasManagedEccRules) || (allowWorkflowRule && !result.hasOnlyEccRulesDir && result.hasClaudeEccRulesDir))
      : !result.hasOnlyEccRulesDir))
  );

  const setupComplete = !usesGstack || (
    lock.gstack?.status === "installed" &&
    lock.gstack.installMode === "project-local" &&
    lock.gstack.path === ".claude/skills/gstack" &&
    lock.gstack.statePath === ".repo-pattern/gstack" &&
    gstack.checkoutValid &&
    gstack.stateValid &&
    gstack.wrappersValid &&
    gstack.assetsValid &&
    gstack.sidecarsValid
  );
  if (!result.hasClaudeDir && !result.hasMcpJson && !result.hasRepoPatternJson) {
    result.state = "EMPTY";
  } else if (
    result.hasRepoPatternJson &&
    ["ecc-native", "gstack", "ecc-gstack", "none"].includes(result.repoPattern?.workflow) &&
    setupComplete &&
    !legacy
  ) {
    result.state = {
      "ecc-native": "ECC_NATIVE_MINIMAL",
      gstack: "GSTACK_MINIMAL",
      "ecc-gstack": "ECC_GSTACK_MINIMAL",
      none: "NO_PIPELINE_MINIMAL"
    }[result.repoPattern.workflow];
  } else if (legacy) {
    result.state = "LEGACY_VENDOR";
  } else {
    result.state = "PARTIAL";
  }

  if (!silent) output?.audit?.(result);
  return result;
}
