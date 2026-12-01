#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };
import { auditProject } from "./audit.mjs";
import { printAudit, printDoctor } from "./ui/reports.mjs";
import { cleanupProject } from "./cleanup.mjs";
import { generateMcp, listAvailableMcpServers, readGeneratedMcpValues } from "./mcp.mjs";
import { doctorProject } from "./doctor.mjs";
import { GSTACK_UPSTREAM_COMMIT, setupGstack, validateProjectGstack } from "./gstack/gstack.mjs";
import { invalidEccRules } from "./ecc/ecc-rule-registry.mjs";
import { DEFAULT_ECC_MODE } from "./ecc/defaults.mjs";
import { readJson, readRepoConfig, readRepoLock } from "./shared/fs-utils.mjs";
import { applyEccRules } from "./ecc/rules.mjs";
import { printSummary } from "./ui/prompt.mjs";
import { setupProject } from "./setup/setup.mjs";
import { invalidOptionalSkills, OPTIONAL_SKILLS } from "./skills.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(__dirname, "..");
const optionalSkillNames = OPTIONAL_SKILLS.map((skill) => skill.value).join(", ");
const setupPipelineNames = ["ecc", "gstack", "both", "none"];
const eccModes = ["standalone", "plugin"];
const DEFAULT_MCP_SERVERS = ["context7", "tavily", "gitnexus"];

function requiredOptionValue(rest, index, arg) {
  const value = rest[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Missing value for ${arg}`);
    process.exit(2);
  }
  return value;
}

async function parseArgs(argv) {
  let [command, ...rest] = argv;
  if (command === "-h" || command === "--help") {
    command = "help";
    rest = [];
  } else if (command === "-V" || command === "--version") {
    command = "version";
    rest = [];
  }
  const options = {
    command: command || "help",
    target: ".",
    mcpServers: [],
    setupPipeline: "ecc",
    eccMode: null,
    allAgents: false,
    rules: [],
    planTuneHooks: false,
    dryRun: false,
    force: false,
    migrate: false,
    applyRules: false,
    optionalSkills: [],
    yes: false,
    verbose: false
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--target") options.target = requiredOptionValue(rest, i++, arg);
    else if (arg === "--mcp") options.mcpServers.push(requiredOptionValue(rest, i++, arg));
    else if (arg === "--setup-pipeline") options.setupPipeline = requiredOptionValue(rest, i++, arg);
    else if (arg === "--ecc-mode") options.eccMode = requiredOptionValue(rest, i++, arg);
    else if (arg === "--all-agents") options.allAgents = true;
    else if (arg === "--rules") {
      const names = requiredOptionValue(rest, i++, arg).split(",").map(value => value.trim());
      if (names.includes("")) {
        console.error("--rules requires a non-empty pack name in each comma-separated position.");
        process.exit(2);
      }
      options.rules.push(...names);
    }
    else if (arg === "--with-commit-msg-hook") options.withCommitMsgHook = true;
    else if (arg === "--with-plan-tune-hooks") options.planTuneHooks = true;
    else if (arg === "--offline") options.offline = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--migrate") options.migrate = true;
    else if (arg === "--with-rules") options.applyRules = true;
    else if (arg === "--with-skill") options.optionalSkills.push(requiredOptionValue(rest, i++, arg));
    else if (arg === "--with-skills") options.optionalSkills.push(...requiredOptionValue(rest, i++, arg).split(",").map((value) => value.trim()).filter(Boolean));
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "-h" || arg === "--help") options.command = "help";
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  if (options.withCommitMsgHook && options.command !== "setup") {
    console.error("--with-commit-msg-hook requires setup.");
    process.exit(2);
  }
  if (options.offline && !["setup", "rules"].includes(options.command)) {
    console.error("--offline is supported by setup and rules.");
    process.exit(2);
  }

  if (options.verbose && options.command !== "doctor") {
    console.error("--verbose is only supported by doctor.");
    process.exit(2);
  }

  if (options.force && options.migrate) {
    console.error("Use either --force or --migrate, not both.");
    process.exit(2);
  }

  if (!setupPipelineNames.includes(options.setupPipeline)) {
    console.error(`Unknown setup pipeline: ${options.setupPipeline}. Available: ${setupPipelineNames.join(", ")}`);
    process.exit(2);
  }

  if (options.eccMode && !eccModes.includes(options.eccMode)) {
    console.error(`Unknown ECC mode: ${options.eccMode}. Available: ${eccModes.join(", ")}`);
    process.exit(2);
  }

  const invalidRules = invalidEccRules(options.rules);
  if (invalidRules.length) {
    console.error(`Unknown ECC rule pack(s): ${invalidRules.join(", ")}`);
    process.exit(2);
  }
  options.mcpServers = [...new Set(options.mcpServers)];

  const invalidSkills = invalidOptionalSkills(options.optionalSkills);
  if (invalidSkills.length > 0) {
    console.error(`Unknown optional skill(s): ${invalidSkills.join(", ")}. Available: ${optionalSkillNames}`);
    process.exit(2);
  }

  if (options.planTuneHooks && !["gstack", "both"].includes(options.setupPipeline)) {
    console.error("--with-plan-tune-hooks requires --setup-pipeline gstack or both.");
    process.exit(2);
  }

  const availableMcpServers = await listAvailableMcpServers(sourceRoot);
  const invalidMcpServers = options.mcpServers.filter((name) => !availableMcpServers.includes(name));
  if (invalidMcpServers.length > 0) {
    console.error(`Unknown MCP server(s): ${invalidMcpServers.join(", ")}. Available: ${availableMcpServers.join(", ")}`);
    process.exit(2);
  }

  options.target = path.resolve(process.cwd(), options.target);
  return options;
}

function help() {
  console.log(`repo-pattern — minimal Claude Code setup

Manifest commands:
  repo-pattern install-git-hook | remove-git-hook [--dry-run]
  repo-pattern setup --host claude,codex [--dry-run] [--yes]
  repo-pattern doctor --probe-hosts [--json]  # detect local CLI versions in a manifest workspace
  repo-pattern init [--host claude,codex] [--target <dir>] [--yes]
  repo-pattern plan | apply | doctor | update [pack] | recover | migrate | uninstall
  prepare-gstack               Build the selected gstack runtime before applying
  --json --offline --dry-run --on-conflict=fail|ask|backup
  apply prompts per conflict in a terminal. Select keep, replace with backup, or inspect the changed line range.

Usage:
  repo-pattern help
  repo-pattern version  # also: -V, --version
  repo-pattern setup
  repo-pattern setup --mcp context7 --mcp tavily --mcp gitnexus --setup-pipeline ecc --yes
  repo-pattern setup --mcp context7 --mcp tavily --setup-pipeline gstack --yes
  repo-pattern setup --mcp context7 --mcp tavily --setup-pipeline gstack --with-plan-tune-hooks --yes
  repo-pattern setup --mcp context7 --mcp tavily --setup-pipeline both --yes
  repo-pattern setup --mcp context7 --mcp tavily --setup-pipeline none --yes
  repo-pattern setup --mcp context7 --mcp tavily --migrate --yes
  repo-pattern setup --with-skill taste --yes
  repo-pattern setup --with-skill ui-ux-pro-max --yes  # requires Python 3.x
  repo-pattern setup --with-skill nextjs-pattern --yes
  repo-pattern setup --with-skills nextjs-pattern,fastapi-pattern --yes

Advanced:
  repo-pattern mcp --mcp context7 --mcp tavily
  repo-pattern rules
  repo-pattern audit
  repo-pattern doctor [--target <path>] [--verbose]
  repo-pattern upgrade-gstack
  repo-pattern cleanup

Options:
  --target <path>                  Target project path. Default: .
  --mcp <name>                     Enable an MCP server. Repeat for multiple servers.
                                  Defaults to context7, tavily, gitnexus with --yes.
  --setup-pipeline <ecc|gstack|both|none>
                                  Setup pipeline. Default: ecc
                                  ecc: project-scoped ECC
                                  gstack: project-local at .claude/skills/gstack
                                  both: project-scoped ECC + project-local gstack
                                  none: base project metadata only
  --ecc-mode <standalone|plugin>  ECC mode. Default: standalone (stack-matched rules, commands, skills, agents; no ecc@ecc plugin bloat)
  --rules <a,b>                   Manually select ECC rule packs (also selects matching commands, skills, agents)
  --all-agents                    Sync all upstream ECC agents instead of stack-matched roster
  --with-commit-msg-hook          Install the optional Git commit-message attribution hook
  --with-plan-tune-hooks          Add gstack PreToolUse/PostToolUse hooks to .claude/settings.json
                                  Requires --setup-pipeline gstack or both. Default: not installed

Setup UI:
  setup uses ↑/↓ to move, Space to toggle MCP/rules choices, Enter to confirm, Esc/Ctrl+C to cancel
  --verbose                     Show successful doctor checks
  --offline      Use a verified local ECC cache (setup, rules)
  --dry-run      Print actions without writing
  --migrate      Take over legacy/local Claude runtime surfaces
  --force        Reapply setup over repo-pattern-managed state
  --with-rules               Install auto-detected project-local ECC rules on any pipeline
                             ECC/both install rules by default; gstack/none opt in with this flag
  --with-skill <name>        Opt in to external skills/plugins (${optionalSkillNames})
  --with-skills <a,b>        Comma-separated optional skills
  --yes                      Run setup non-interactively`);
}

async function main() {
  const options = await parseArgs(process.argv.slice(2));

  try {
    switch (options.command) {
      case "help":
        help();
        break;
      case "version":
        console.log(`repo-pattern ${packageJson.version}`);
        break;
      case "audit": {
        const audit = await auditProject(options.target, { silent: true });
        printAudit(audit);
        break;
      }
      case "setup":
        await setupProject({ sourceRoot, ...options, eccMode: options.eccMode || DEFAULT_ECC_MODE });
        break;
      case "upgrade-gstack": {
        const current = await validateProjectGstack(options.target);
        if (!current.checkoutValid || !current.stateValid) throw new Error("A repo-pattern-managed gstack installation is required before upgrading.");
        const settings = await readJson(path.join(options.target, ".claude", "settings.json"), {});
        const planTuneHooks = Object.values(settings.hooks || {}).some((entries) => Array.isArray(entries) && entries.some((entry) => entry?._gstack_source === "repo-pattern-plan-tune"));
        const result = await setupGstack({ target: options.target, upgrade: true, dryRun: options.dryRun, planTuneHooks, expectedCommit: GSTACK_UPSTREAM_COMMIT });
        if (result.status === "failed") throw new Error([result.error, ...(result.rollbackErrors || []), ...(result.recoverySnapshot ? [`Recovery snapshot retained at: ${result.recoverySnapshot}`] : [])].join("\n"));
        break;
      }
      case "cleanup":
        await cleanupProject({ sourceRoot, ...options });
        break;
      case "mcp":
        await generateMcp({ sourceRoot, target: options.target, mcpServers: options.mcpServers.length > 0 ? options.mcpServers : DEFAULT_MCP_SERVERS, mcpValues: await readGeneratedMcpValues(options.target), yes: options.yes, dryRun: options.dryRun, output: { summary: printSummary, warn: console.warn } });
        break;
      case "rules": {
        const existingConfig = await readRepoConfig(options.target, {});
        const existingLock = await readRepoLock(options.target, {});
        const currentMode = existingConfig.ecc?.installMode ?? existingLock.ecc?.installMode;
        if (options.eccMode && options.eccMode !== (currentMode || DEFAULT_ECC_MODE)) {
          throw new Error("Change ECC mode with repo-pattern setup --ecc-mode so plugin settings and files are updated together.");
        }
        const eccMode = currentMode || DEFAULT_ECC_MODE;
        const ruleMode = options.rules.length > 0 ? "manual" : "auto";
        const rules = options.rules.length > 0 ? [...new Set(["common", ...options.rules])] : null;
        await applyEccRules({ target: options.target, offline: options.offline, ruleMode, rules, eccMode, allAgents: options.allAgents, sourceRoot, dryRun: options.dryRun, output: { summary: printSummary } });
        break;
      }
      case "doctor":
        await doctorProject(options.target, { verbose: options.verbose, output: { doctor: printDoctor } });
        break;
      default:
        console.error(`Unknown command: ${options.command}`);
        process.exit(2);
    }
  } catch (error) {
    console.error(`\nERROR: ${error.message}`);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  }
}

await main();
