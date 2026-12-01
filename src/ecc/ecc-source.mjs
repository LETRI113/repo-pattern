import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { devNull } from "node:os";
import { inspectRegularTree } from "./ecc-agent-manifest.mjs";
import { runGitWithProgress } from "../shared/git-progress.mjs";

export const ECC_REPO_URL = "https://github.com/affaan-m/ECC.git";
export const ECC_REVISION = "4adeee6732a12d1540f49a4d50a38ce8c97f9a53";
const REVISION_RE = /^[a-f0-9]{40}$/;

function gitOutput(args, cwd) {
  return execFileSync("git", ["--no-replace-objects", ...args], { cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export function hasGitUpstream(cwd) {
  try {
    gitOutput(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], cwd);
    return true;
  } catch {
    return false;
  }
}

export function formatEccCloneError(error) {
  const detail = [error?.stderr, error?.stdout, error?.message].filter(Boolean).join("\n").trim() || "git clone failed";
  return `Could not sync ECC rules from ${ECC_REPO_URL}. GitHub HTTPS access on github.com:443 may be blocked by your proxy, firewall, or VPN. Check with: git ls-remote ${ECC_REPO_URL}\nOriginal error: ${detail}`;
}

async function directoryExists(dir) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error(`ECC cache path must be a directory and must not be a symlink: ${dir}`);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function checkRevision(expected) {
  if (!REVISION_RE.test(expected)) throw new Error("ECC revision must be a full Git commit SHA.");
}

export async function validateEccAgentSource(eccCache, expected = ECC_REVISION) {
  checkRevision(expected);
  if (!await directoryExists(path.join(eccCache, ".git"))) throw new Error("ECC cache is not a Git repository.");
  let revision, source;
  try {
    revision = gitOutput(["rev-parse", "--verify", "HEAD^{commit}"], eccCache);
    source = gitOutput(["config", "--get", "remote.origin.url"], eccCache);
  } catch {
    throw new Error("ECC cache must have an origin remote and a HEAD resolved to a commit.");
  }
  if (source !== ECC_REPO_URL) throw new Error(`ECC cache origin must be ${ECC_REPO_URL}.`);
  if (revision !== expected) throw new Error(`ECC cache revision ${revision} differs from pinned revision ${expected}. Move the old cache aside before retrying online.`);
  const agentsRoot = path.join(eccCache, "agents");
  await inspectRegularTree(agentsRoot, { requireNonEmpty: true });
  return { agentsRoot, revision };
}

export async function ensureEccCache(target, { dryRun = false, progress = null, silent = false, offline = false, revision = ECC_REVISION } = {}) {
  checkRevision(revision);
  const metadata = path.join(target, ".repo-pattern");
  const cacheRoot = path.join(metadata, "cache");
  const cache = path.join(cacheRoot, "ECC");
  await directoryExists(metadata);
  await directoryExists(cacheRoot);
  if (await directoryExists(cache)) {
    await validateEccAgentSource(cache, revision);
    progress?.skipOperation?.("ecc-cache");
    return cache;
  }
  if (offline) throw new Error(`Offline ECC cache missing for pinned revision ${revision}.`);
  const operation = progress?.beginOperation?.({ id: "ecc-cache", label: "Fetching pinned ECC revision", totalUnits: 100, weight: 3 });
  if (dryRun) {
    if (!silent) console.log(`[dry-run] git fetch --depth 1 ${ECC_REPO_URL} ${revision}; checkout --detach ${revision}`);
    operation?.complete?.({ detail: "preview" });
    return cache;
  }
  await fs.mkdir(cacheRoot, { recursive: true });
  const stage = await fs.mkdtemp(path.join(cacheRoot, ".ecc-fetch-"));
  try {
    gitOutput(["init", "--quiet"], stage);
    gitOutput(["remote", "add", "origin", ECC_REPO_URL], stage);
    await runGitWithProgress(["-c", "fetch.fsckObjects=true", "fetch", "--no-tags", "--depth", "1", "--progress", ECC_REPO_URL, revision], {
      cwd: stage,
      onProgress: ({ percent, detail }) => operation?.update?.({ completedUnits: percent, totalUnits: 100, detail })
    });
    gitOutput(["-c", "core.autocrlf=false", "-c", `core.hooksPath=${devNull}`, "checkout", "--quiet", "--detach", revision], stage);
    await validateEccAgentSource(stage, revision);
    await fs.rename(stage, cache);
    operation?.complete?.({ detail: "completed" });
    return cache;
  } catch (error) {
    operation?.fail?.({ detail: "failed" });
    throw new Error(formatEccCloneError(error), { cause: error });
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
