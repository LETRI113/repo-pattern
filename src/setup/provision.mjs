import { snapshotProvisionState, restoreProvisionState, removeProvisionSnapshot } from "./provision-snapshot.mjs";
import path from "node:path";
import { auditProject } from "../audit.mjs";
import { cleanupProject } from "../cleanup.mjs";
import { generateMcp } from "../mcp.mjs";
import { DEFAULT_ECC_MODE } from "../ecc/defaults.mjs";
import { setupEcc } from "../ecc/ecc.mjs";
import { GSTACK_UPSTREAM_COMMIT, gstackCheckoutPath, gstackStatePath, setupGstack } from "../gstack/gstack.mjs";
import { doctorProject } from "../doctor.mjs";
import { applyEccRules, clearEccRules } from "../ecc/rules.mjs";
import { appendGitignoreLine, backupPaths, copyRecursive, ensureDir, ensureRepoPatternGitignore, isTracked, readJson, readPrivateJson, readRepoConfig, repoConfigPath, repoLockPath, writeIfMissing, writePrivateJson } from "../shared/fs-utils.mjs";
import { copyAgentInputHook, copyGeneratedAttributionHook, rejectClaudeSymlink, writeClaudeSettings, writeLocalSettings } from "./settings.mjs";
import { installCommitMsgHook } from "./commit-msg-hook.mjs";
import { applyOptionalSkills, OPTIONAL_SKILLS } from "../skills.mjs";
import { installHerdrIntegration } from "../herdr.mjs";

const TARGET_CLAUDE_MD = "";
const BASIC_GITIGNORE_LINES = [".mcp.json", ".repo-pattern-runtime/"];

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

const SETUP_PIPELINES = ["ecc", "gstack", "both", "none"];
function usesEcc(setupPipeline) {
  return setupPipeline === "ecc" || setupPipeline === "both";
}

function usesGstack(setupPipeline) {
  return setupPipeline === "gstack" || setupPipeline === "both";
}

export function setupPipelineScope(setupPipeline) {
  return {
    ecc: "project-scoped ECC",
    gstack: "project-local gstack at .claude/skills/gstack",
    both: "project-scoped ECC + project-local gstack at .claude/skills/gstack",
    none: "writes only base project metadata"
  }[setupPipeline];
}

function workflowName(setupPipeline) {
  return {
    ecc: "ecc-native",
    gstack: "gstack",
    both: "ecc-gstack",
    none: "none"
  }[setupPipeline];
}

async function repoPatternConfig(sourceRoot, setupPipeline, eccMode = DEFAULT_ECC_MODE, shouldApplyRules = false) {
  const template = await readJson(path.join(sourceRoot, ".repo-pattern.example.json"), {});
  const { ecc, runtime = {}, mcp: templateMcp = {}, ...base } = template;
  const { profile: _profile, ...mcp } = templateMcp;
  const isStandaloneEcc = shouldApplyRules && eccMode === "standalone";
  return {
    ...base,
    runtime: {
      ...runtime,
      ...(isStandaloneEcc ? { localCommands: true, localRules: true, localSkills: true } : {})
    },
    workflow: workflowName(setupPipeline),
    ...(usesEcc(setupPipeline) ? {
      ecc: {
        ...ecc,
        installMode: eccMode,
        rulesEnabled: shouldApplyRules,
        hooks: eccMode === "standalone" ? "workspace-managed" : "plugin-managed",
        copyRuntimeSurfaces: eccMode === "standalone"
      }
    } : {}),
    mode: "target",
    mcp: {
      ...mcp,
      generated: true
    }
  };
}

function lockConfig(target, setupPipeline, lock = {}, pipelineStatus = {}, planTuneHooks = false, eccMode = DEFAULT_ECC_MODE) {
  const { profile: _profile, ...mcp } = lock.mcp || {};
  const status = typeof pipelineStatus === "string" ? { ecc: pipelineStatus, gstack: pipelineStatus } : pipelineStatus;
  const eccStatus = status.ecc || "not-run";
  const gstack = status.gstack || { status: "not-run" };
  const gstackStatus = typeof gstack === "string" ? gstack : gstack.status;
  const now = new Date().toISOString();
  return {
    ...lock,
    repoPattern: {
      ...(lock.repoPattern || {}),
      version: "2.0.0",
      lastProvisionRun: now,
      lastDoctorRun: null
    },
    setupPipeline,
    ...(usesEcc(setupPipeline) ? {
      ecc: {
        ...(lock.ecc || {}),
        installMode: eccMode,
        status: eccStatus,
        hooks: eccMode === "standalone" ? "workspace-managed" : "plugin-managed",
        syncedAt: ["installed", "standalone"].includes(eccStatus) ? now : null
      }
    } : {}),
    ...(usesGstack(setupPipeline) ? {
      gstack: {
        installMode: "project-local",
        source: "https://github.com/garrytan/gstack.git",
        path: path.relative(target, gstackCheckoutPath(target)),
        statePath: path.relative(target, gstackStatePath(target)),
        planTuneHooks: gstackStatus === "installed" ? planTuneHooks : false,
        status: gstackStatus,
        ...(gstackStatus === "installed" ? { syncedAt: now } : {}),
        ...(gstackStatus === "failed" ? { failedAt: now, error: gstack.error } : {})
      }
    } : {}),
    mcp: {
      ...mcp,
      generatedAt: null
    }
  };
}

export async function provisionProject({ sourceRoot, target, offline = false, setupPipeline = "ecc", eccMode = DEFAULT_ECC_MODE, allAgents = false, withCommitMsgHook = false, planTuneHooks = false, mcpServers = [], mcpValues = {}, yes = false, dryRun = false, force = false, migrate = false, localSettingsEnv = null, effortLevel = "medium", attributionConfig = { mode: "off" }, permissionConfig = { bypass: "deny" }, ruleMode = "auto", rules = null, applyRules = null, optionalSkills = [], interactiveSetup = false, output = null, progressAdapter = null, renderProgress = null, onBeforeSuccessSummary = null, resolveGstackCheckout, testHooks = {} }) {
  if (offline && (usesGstack(setupPipeline) || optionalSkills.length)) throw new Error("--offline setup supports ECC or base setup without additional installers.");
  const presentation = output || {};
  const createProgress = progressAdapter?.create || (() => null);
  if (!SETUP_PIPELINES.includes(setupPipeline)) throw new Error(`Unknown setup pipeline: ${setupPipeline}. Available: ${SETUP_PIPELINES.join(", ")}`);
  const shouldApplyRules = applyRules ?? usesEcc(setupPipeline);
  if (planTuneHooks && !usesGstack(setupPipeline)) throw new Error("--with-plan-tune-hooks requires --setup-pipeline gstack or both.");
  if (!interactiveSetup) presentation.summary?.("Provisioning target", [["Target", target]]);
  await rejectClaudeSymlink(target, { dryRun });
  const audit = await auditProject(target, { silent: interactiveSetup });
  if (!interactiveSetup) presentation.audit?.(audit);

  if (audit.state === "LEGACY_VENDOR" && !migrate) {
    throw new Error("Target has legacy/local Claude runtime surfaces. Re-run setup with --migrate, not --force.");
  }
  if (isTracked(target, ".claude/settings.json")) throw new Error(".claude/settings.json is tracked. Untrack it before writing Claude Code settings.");
  if (isTracked(target, ".repo-pattern/.repo-pattern.lock.json") || isTracked(target, ".repo-pattern.lock.json")) throw new Error("repo-pattern lock is tracked. Untrack it before writing local setup state.");

  const localOptionalSkills = optionalSkills
    .map((value) => OPTIONAL_SKILLS.find((skill) => skill.value === value))
    .filter((skill) => skill && !skill.plugin);
  const hasPluginOnlySkills = optionalSkills.some((value) => OPTIONAL_SKILLS.find((skill) => skill.value === value)?.plugin) && localOptionalSkills.length === 0;
  const progressPlan = [
    { id: "backup", label: "Backing up workspace", weight: 1 },
    { id: "workspace", label: "Generating workspace", weight: 2 },
    { id: "mcp-generation", label: "Generating MCP workspace", weight: 1 },
    ...(shouldApplyRules ? [
      { id: "ecc-cache", label: "Syncing ECC cache", weight: 3 },
      { id: "ecc-sync", label: "Staging ECC rules and agents", weight: 3 },
      { id: "ecc-backup", label: "Backing up ECC rules", weight: 1 }
    ] : []),
    ...localOptionalSkills.flatMap((skill) => [
      { id: `skill-git-${skill.value}`, label: `Syncing ${skill.value}`, weight: 2 },
      { id: `skill-copy-${skill.value}`, label: `Copying ${skill.value}`, weight: 2 }
    ]),
    ...(localOptionalSkills.length > 0 ? [{ id: "skills-backup", label: "Backing up local skills", weight: 1 }] : []),
    ...(usesGstack(setupPipeline) ? [
      { id: "gstack-checkout", label: "Downloading gstack", weight: 3 },
      { id: "gstack-bootstrap", label: "Bootstrapping gstack", weight: 2 },
      { id: "gstack-hooks", label: "Writing gstack hooks", weight: 1 }
    ] : [])
  ];
  const progress = createProgress(progressPlan, {
    interactive: interactiveSetup,
    hasExtendedSkills: localOptionalSkills.length > 0 || hasPluginOnlySkills,
    renderProgress
  });
  const provisionSnapshot = await snapshotProvisionState(target, { dryRun });
  const beforeReplace = provisionSnapshot?.changes.beforeReplace;
  const ruleOperations = { beforeReplace };
  let backupRoot = null;
  const lockPath = repoLockPath(target);
  let retainSnapshot = false;
  let eccStatus = null;
  let gstackStatus = null;
  let mcpResult = null;
  let eccWarnings = [];
  let setupWarnings = [];
  try {
    const previousRepoConfig = await readRepoConfig(target, {});

    if (audit.state === "LEGACY_VENDOR") {
      backupRoot = await cleanupProject({
        sourceRoot,
        target,
        dryRun,
        preserveGstack: usesGstack(setupPipeline), beforeRemove: beforeReplace,
        progress,
        silent: interactiveSetup
      });

    } else {
      backupRoot = await backupPaths(target, ["CLAUDE.md", ".claude/CLAUDE.md", ".claude/settings.json", ".claude/rules", ".claude/agents", ".claude/skills", ".claude/commands", ".claude/hooks", ".claude/scripts", ".repo-pattern/.repo-pattern.json", ".repo-pattern/.repo-pattern.lock.json"], { dryRun, progress, silent: interactiveSetup });
    }

    const workspace = progress?.beginOperation?.({ id: "workspace", label: "Generating workspace", totalUnits: 5, unitLabel: "items", weight: 2 });
    let workspaceCompleted = 0;
    const advanceWorkspace = (detail) => workspace?.update({ completedUnits: ++workspaceCompleted, totalUnits: 5, detail });
    await ensureDir(path.join(target, ".claude"), { dryRun, silent: interactiveSetup });

    // Target CLAUDE.md is created empty when missing so project-specific instructions can be added later. Existing target CLAUDE.md is preserved.
    await writeIfMissing(path.join(target, "CLAUDE.md"), TARGET_CLAUDE_MD, { dryRun, silent: interactiveSetup });
    for (const line of BASIC_GITIGNORE_LINES) await appendGitignoreLine(target, line, { dryRun, silent: interactiveSetup });
    advanceWorkspace("Writing project instructions");

    await copyRecursive(
      path.join(sourceRoot, ".claude.example", "CLAUDE.md"),
      path.join(target, ".claude", "CLAUDE.md"),
      { dryRun, silent: interactiveSetup }
    );
    advanceWorkspace("Copying workspace template");

    await writeClaudeSettings({ sourceRoot, target, attributionConfig, permissionConfig, dryRun, silent: interactiveSetup, testHook: testHooks.writeClaudeSettings });
    await copyGeneratedAttributionHook(sourceRoot, target, { dryRun, silent: interactiveSetup });
    await copyAgentInputHook(sourceRoot, target, { dryRun, silent: interactiveSetup, testHook: testHooks.copyAgentInputHook });
    advanceWorkspace("Writing Claude settings");
    await writeLocalSettings({ sourceRoot, target, localSettingsEnv, effortLevel, setupPipeline, eccMode, optionalSkills, dryRun, silent: interactiveSetup });
    advanceWorkspace("Writing local settings");
    await ensureRepoPatternGitignore(target, { dryRun, silent: interactiveSetup });
    advanceWorkspace("Writing workspace state");
    mcpResult = await generateMcp({ sourceRoot, target, mcpServers, mcpValues, yes, dryRun, progress, silent: interactiveSetup, output: { ...presentation, summary: null } });
    if (mcpResult.warnings) setupWarnings.push(...mcpResult.warnings);
    workspace?.complete({ detail: dryRun ? "preview" : "completed" });
    eccStatus = usesEcc(setupPipeline) ? await setupEcc({ sourceRoot, target, eccMode, dryRun, configurePlugin: false, silent: interactiveSetup, output: presentation }) : null;
    const config = await repoPatternConfig(sourceRoot, setupPipeline, eccMode, shouldApplyRules);
    if (!shouldApplyRules) await clearEccRules({ target, dryRun, silent: interactiveSetup, operations: ruleOperations });
    await writePrivateJson(repoConfigPath(target), config, {
      dryRun,
      label: ".repo-pattern/.repo-pattern.json",
      parentLabel: ".repo-pattern",
      silent: interactiveSetup
    });
    const eccRulesResult = shouldApplyRules
      ? await applyEccRules({ target, dryRun, offline, operations: ruleOperations, eccRevision: testHooks.eccRevision, ruleMode, rules, eccMode, allAgents, sourceRoot, progress, silent: interactiveSetup, output: presentation })
      : null;
    if (eccRulesResult?.warnings) eccWarnings = eccRulesResult.warnings;
    if (hasPluginOnlySkills) progress?.beginGroup?.("skills");
    await applyOptionalSkills({
      target,
      skills: optionalSkills,
      dryRun,
      reconcile: true,
      previousOptionalSkills: previousRepoConfig.optionalSkills,
      progress,
      silent: interactiveSetup,
      output: { ...presentation, summary: null, log: null }
    });
    if (!audit.hasRepoPatternJson && audit.state !== "LEGACY_VENDOR" && optionalSkills.includes("herdr")) {
      await installHerdrIntegration({ target, dryRun, silent: interactiveSetup });
    }
    if (hasPluginOnlySkills) progress?.completeGroup?.("skills");
    if (usesGstack(setupPipeline)) gstackStatus = await setupGstack({ target, dryRun, planTuneHooks, progress, silent: interactiveSetup, ...(resolveGstackCheckout ? { resolveCheckout: resolveGstackCheckout } : { expectedCommit: GSTACK_UPSTREAM_COMMIT }) });
    const gstackFailed = gstackStatus?.status === "failed";
    if (gstackFailed) {
      progress?.failGroup?.("components", "gstack setup");
      progress?.fail({ detail: "gstack setup failed" });
      progress?.flush?.();
      const gstackError = `gstack setup failed: ${gstackStatus.error}`;
      const recovery = gstackStatus.error.includes("gstack clone failed")
        ? `Recovery: verify Git access and network connectivity, then rerun repo-pattern setup --target ${shellQuote(target)} --setup-pipeline ${setupPipeline} --yes`
        : gstackStatus.error.includes("Failed stage: Bun validation")
          ? `Recovery: install Bun v1.4.2+ or rerun repo-pattern setup --target ${shellQuote(target)} --setup-pipeline ${setupPipeline} --yes`
          : `Recovery: rerun repo-pattern setup --target ${shellQuote(target)} --setup-pipeline ${setupPipeline} --yes and review the safe gstack diagnostic above`;
      throw new Error([gstackError, recovery].join("\n"));
    }

    const currentLock = await readPrivateJson(lockPath, {}, {
      label: ".repo-pattern/.repo-pattern.lock.json",
      parentLabel: ".repo-pattern"
    });
    await writePrivateJson(lockPath, lockConfig(target, setupPipeline, currentLock, { ecc: eccStatus, gstack: gstackStatus }, planTuneHooks, eccMode), {
      dryRun,
      label: ".repo-pattern/.repo-pattern.lock.json",
      parentLabel: ".repo-pattern",
      silent: interactiveSetup
    });
    await ensureRepoPatternGitignore(target, { dryRun, silent: interactiveSetup });

    if (!dryRun) await doctorProject(target, { updateLock: true, dryRun, silent: interactiveSetup, output: presentation });
  } catch (error) {
    progress?.fail({ detail: "failed" });
    progress?.flush?.();
    let rollbackResult = "Rollback: completed.";
    try {
      await restoreProvisionState(provisionSnapshot);
    } catch (rollbackError) {
      retainSnapshot = true;
      rollbackResult = `Rollback: failed — ${rollbackError.message}. Recovery snapshot: ${provisionSnapshot.root}`;
      if (!interactiveSetup) presentation.warn?.(`WARN: Provision rollback failed: ${rollbackError.message}`);
    }
    if (interactiveSetup || retainSnapshot) {
      throw new Error([
        error.message,
        rollbackResult,
        ...(backupRoot ? [`Backup: ${backupRoot}`] : []),
        `Recovery: rerun repo-pattern setup --target ${shellQuote(target)} --setup-pipeline ${setupPipeline}`
      ].join("\n"));
    }
    throw error;
  } finally {
    try {
      if (!retainSnapshot) await removeProvisionSnapshot(provisionSnapshot);
    } catch (cleanupError) {
      if (!interactiveSetup) presentation.warn?.(`WARN: Provision rollback snapshot cleanup failed: ${cleanupError.message}`);
      else setupWarnings.push(`Provision rollback snapshot cleanup failed: ${cleanupError.message}`);
    }
  }

  let commitMsgHook;
  if (withCommitMsgHook) {
    try {
      commitMsgHook = await installCommitMsgHook({ target, sourceRoot, dryRun });
    } catch (error) {
      commitMsgHook = { status: "error", reason: error.message };
    }
    if (commitMsgHook.reason) setupWarnings.push(`Commit-msg attribution protection: ${commitMsgHook.reason}.`);
  }

  const warnings = [
    ...(eccStatus === "manual-plugin-install-required" ? ["ECC plugin pending: run /plugin install ecc@ecc in Claude Code"] : []),
    ...eccWarnings,
    ...setupWarnings
  ];
  const pending = [
    ...(eccStatus === "manual-plugin-install-required" ? ["ECC plugin"] : []),
    ...(mcpResult.missingValues.length > 0 ? ["MCP values"] : [])
  ];
  const next = dryRun
    ? "review output, then rerun without --dry-run"
    : warnings.length
      ? "resolve warnings, then run claude"
      : `cd ${shellQuote(target)} && claude`;
  const hookSummary = commitMsgHook?.hooksDir ? [["Git hooks", `${commitMsgHook.hooksDir} (${commitMsgHook.status})`]] : [];
  const compactSummary = [...hookSummary, ...(warnings.length > 0 ? [["Warnings", warnings.join("; ")]] : [])];
  const detailedSummary = [
    ["Status", dryRun ? `preview only; ${pending.length ? `${pending.join(", ")} pending` : presentation.style?.("success", "ready") || "ready"}` : pending.length ? `${pending.join(", ")} pending` : presentation.style?.("success", "ready") || "ready"],
    ["Target", target],
    ["Setup pipeline", setupPipeline],
    ["Pipeline scope", setupPipelineScope(setupPipeline)],
    ...hookSummary,
    ...(usesGstack(setupPipeline) ? [["gstack", "installed at .claude/skills/gstack"], ["Plan-tune hooks", planTuneHooks ? "installed in .claude/settings.json" : "not installed"]] : []),
    [dryRun ? "Would write" : "Written", `CLAUDE.md (if missing), .claude/, .mcp.json, .repo-pattern/.repo-pattern.json, .repo-pattern/.repo-pattern.lock.json${optionalSkills.length ? ", optional skill/plugin config" : ""}`],
    ["Doctor", dryRun ? "skipped (dry-run)" : presentation.style?.("success", "passed") || "passed"],
    ["Next", next]
  ];
  try {
    await onBeforeSuccessSummary?.();
  } catch (error) {
    progress?.fail({ detail: "failed" });
    progress?.flush?.();
    if (interactiveSetup) {
      throw new Error([
        error.message,
        "Rollback: not required; setup content was completed.",
        `Recovery: rerun repo-pattern setup --target ${shellQuote(target)} --setup-pipeline ${setupPipeline}`
      ].join("\n"));
    }
    throw error;
  }
  if (interactiveSetup) progress?.complete({ detail: dryRun ? "preview" : "completed", summary: compactSummary.length ? compactSummary : null });
  else {
    progress?.complete({ detail: dryRun ? "preview" : "completed" });
    presentation.summary?.("Setup complete", detailedSummary, { progress });
  }
}
