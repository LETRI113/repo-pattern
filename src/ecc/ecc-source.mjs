import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { exists, ensureDir } from "../shared/fs-utils.mjs";
import { inspectRegularTree } from "./ecc-agent-manifest.mjs";
import { runGitWithProgress } from "../shared/git-progress.mjs";

export const ECC_REPO_URL = "https://github.com/affaan-m/ECC.git";
const REVISION_RE = /^[a-f0-9]{40}$/;

function gitOutput(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export function sharedEccCacheDir() {
  return process.env.REPO_PATTERN_ECC_CACHE_DIR || path.join(os.homedir(), ".cache", "repo-pattern", "ECC");
}

export function hasGitUpstream(cwd) {
  try {
    gitOutput(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], cwd);
    return true;
  } catch {
    return false;
  }
}

function errorText(error) {
  return [error?.stderr, error?.stdout, error?.message].filter(Boolean).join("\n").trim();
}

export function formatEccCloneError(error) {
  const detail = errorText(error) || "git clone failed";
  return `Could not sync ECC rules from ${ECC_REPO_URL}. GitHub HTTPS access on github.com:443 may be blocked by your proxy, firewall, or VPN. Check with: git ls-remote ${ECC_REPO_URL}\nOriginal error: ${detail}`;
}

async function resolveExistingCache(cacheDir, { dryRun = false, progress = null, silent = false } = {}) {
  if (dryRun) {
    const operation = progress?.beginOperation?.({ id: "ecc-cache", label: "Syncing ECC cache", totalUnits: 1, weight: 2 });
    operation?.complete({ detail: "preview" });
  } else if (exists(path.join(cacheDir, ".git")) && hasGitUpstream(cacheDir)) {
    const operation = progress?.beginOperation?.({ id: "ecc-cache", label: "Syncing ECC cache", totalUnits: 100, weight: 2 });
    try {
      await runGitWithProgress(["pull", "--progress", "--ff-only"], {
        cwd: cacheDir,
        onProgress: ({ percent, detail }) => operation?.update({ completedUnits: percent, totalUnits: 100, detail })
      });
      operation?.complete({ detail: "completed" });
    } catch {
      if (!silent) console.warn("WARN: ECC cache exists but git pull failed. Using existing cache.");
      operation?.complete({ detail: "using existing cache" });
      return { cache: cacheDir, warning: "ECC cache update failed; using existing cache." };
    }
  } else progress?.skipOperation?.("ecc-cache");
  return cacheDir;
}

export async function ensureEccCache(target, { dryRun = false, progress = null, silent = false } = {}) {
  const projectCache = path.join(target, ".repo-pattern", "cache", "ECC");
  if (exists(path.join(projectCache, "rules")) || exists(path.join(projectCache, "agents"))) {
    return resolveExistingCache(projectCache, { dryRun, progress, silent });
  }
  const globalCache = sharedEccCacheDir();
  if (exists(path.join(globalCache, "rules")) || exists(path.join(globalCache, "agents"))) {
    return resolveExistingCache(globalCache, { dryRun, progress, silent });
  }
  if (dryRun) {
    const operation = progress?.beginOperation?.({ id: "ecc-cache", label: "Syncing ECC cache", totalUnits: 1, weight: 3 });
    if (!silent) console.log(`[dry-run] git clone --depth 1 ${ECC_REPO_URL} ${globalCache}`);
    operation?.complete({ detail: "preview" });
    return globalCache;
  }
  await ensureDir(path.dirname(globalCache), { silent });
  const operation = progress?.beginOperation?.({ id: "ecc-cache", label: "Syncing ECC rules and agents", totalUnits: 100, weight: 3 });
  try {
    await runGitWithProgress(["clone", "--progress", "--depth", "1", ECC_REPO_URL, globalCache], {
      cwd: target,
      onProgress: ({ percent, detail }) => operation?.update({ completedUnits: percent, totalUnits: 100, detail })
    });
    operation?.complete({ detail: "completed" });
  } catch (error) {
    operation?.fail({ detail: "failed" });
    throw new Error(formatEccCloneError(error));
  }
  return globalCache;
}

export async function validateEccAgentSource(eccCache) {
  const gitDir = path.join(eccCache, ".git");
  if (!exists(gitDir)) throw new Error("ECC cache is not a Git repository.");
  let revision;
  let source;
  try {
    revision = gitOutput(["rev-parse", "--verify", "HEAD^{commit}"], eccCache);
    source = gitOutput(["remote", "get-url", "origin"], eccCache);
  } catch {
    throw new Error("ECC cache must have an origin remote and a HEAD resolved to a commit.");
  }
  if (source !== ECC_REPO_URL) throw new Error(`ECC cache origin must be ${ECC_REPO_URL}.`);
  if (!REVISION_RE.test(revision)) throw new Error("ECC cache HEAD is not a full Git commit revision.");
  const agentsRoot = path.join(eccCache, "agents");
  const agentFiles = await inspectRegularTree(agentsRoot, { requireNonEmpty: true });
  return { agentsRoot, revision, agentFiles };
}

export function assertEccSourceMatchesHead(eccCache) {
  if (gitOutput(["status", "--porcelain", "--untracked-files=all", "--", "rules", "agents"], eccCache)) {
    throw new Error("ECC cache rules and agents must match Git HEAD.");
  }
}
