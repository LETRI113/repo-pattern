#!/usr/bin/env node
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import metadata from "../package.json" with { type: "json" };

const legacyMutations = new Set(["mcp", "rules", "cleanup", "upgrade-gstack"]);

function manifestHelp(version, setupAlias) {
  console.log([
    "repo-pattern " + version + " — Claude Code and Codex project configuration",
    "  init | migrate                   Create a project manifest or import a v1 workspace",
    "  plan | apply | uninstall         Preview, install or remove managed files",
    "  doctor [--probe-hosts]           Check workspace state and selected hosts",
    "  update [pack] [--revision <sha>] Review and update source pins",
    "  recover [--release-claim <id>]   Recover a transaction or release a confirmed abandoned foreign claim",
    "  prepare-gstack                   Prepare the selected gstack runtime",
    "  install-git-hook | remove-git-hook",
    ...(setupAlias ? ["  setup                            Deprecated 2.0 alias for initialization and apply"] : []),
    "  --target <dir> --host claude,codex --offline --dry-run --json --yes --verbose",
    "  --on-conflict=ask|backup|fail"
  ].join("\n"));
}

async function isManifestCommand(args) {
  if (["install-git-hook", "remove-git-hook", "prepare-gstack", "init", "plan", "apply", "update", "recover", "migrate", "uninstall"].includes(args[0])) return true;
  if (args[0] === "setup" && args.some(arg => arg === "--host" || arg.startsWith("--host="))) return true;
  if (!["doctor", "setup"].includes(args[0]) && !legacyMutations.has(args[0])) return false;
  const index = args.findLastIndex(arg => arg === "--target" || arg.startsWith("--target="));
  const target = index < 0 ? "." : args[index] === "--target" ? args[index + 1] : args[index].slice(9);
  if (!target || target.startsWith("--")) return false;
  const transactions = ".repo-pattern/state/txn";
  for (const marker of [transactions, "repo-pattern.config.json", ".repo-pattern/lock.json", ".repo-pattern/state/ledger.json"]) {
    try {
      const file = path.resolve(target, marker);
      const stat = await lstat(file);
      // Recovery can leave the empty parent of a claim created before the first journal.
      if (marker === transactions && stat.isDirectory() && (await readdir(file)).length === 0) continue;
      return true;
    }
    catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  }
  return false;
}

function reportError(args, status, message) {
  if (args.includes("--json")) console.log(JSON.stringify({status, steps:[], findings:[message]}));
  else console.error(message);
  return status;
}

async function main(args) {
  const [major, minor] = metadata.version.split(".").map(Number);
  const [command] = args;
  if (major >= 2) {
    if (!command || ["help", "-h", "--help"].includes(command)) {
      manifestHelp(metadata.version, major === 2 && minor === 0);
      return 0;
    }
    if (["version", "-V", "--version"].includes(command)) {
      console.log("repo-pattern " + metadata.version);
      return 0;
    }
  }
  const releaseSetup = command === "setup" && major >= 2;
  if (releaseSetup) {
    const guidance = "For a new project use repo-pattern init then repo-pattern apply. For an existing v1 project use repo-pattern migrate first.";
    if (major > 2 || minor > 0) return reportError(args, 1, "The setup alias was removed in 2.1. " + guidance);
    if (args.includes("--help") || args.includes("-h")) {
      console.log("repo-pattern setup [--host claude,codex] [--target <dir>] [--dry-run] [--yes] [--json]");
      console.log(guidance);
      return 0;
    }
    console.error("repo-pattern setup is deprecated in 2.0. " + guidance);
  }
  if (major < 2 && !await isManifestCommand(args)) {
    await import("../src/cli.mjs");
    return process.exitCode ?? 0;
  }
  if (legacyMutations.has(command)) {
    if (major < 2 || await isManifestCommand(args)) return reportError(args, 2, "This project uses repo-pattern.config.json. Run recover after an interruption. Restore the manifest if missing, then use plan, apply or uninstall.");
    return reportError(args, 1, "These commands require the v1 CLI. For a legacy project, run migrate. For a v2 project, run recover after an interruption or restore a missing manifest. Edit repo-pattern.config.json and use plan, apply, update or uninstall.");
  }
  if (major >= 2 && command === "audit") {
    if (args.includes("--help") || args.includes("-h")) {
      console.log("Use repo-pattern doctor [--probe-hosts] [--json] to audit the workspace.");
      return 0;
    }
    args = ["doctor", ...args.slice(1)];
  }
  if (args.includes("--help") || args.includes("-h")) {
    manifestHelp(metadata.version, major === 2 && minor === 0);
    return 0;
  }
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  const { runCli } = await import("../dist/v2.mjs");
  return runCli(args, sourceRoot);
}

process.exitCode = await main(process.argv.slice(2));
