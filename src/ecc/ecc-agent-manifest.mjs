import { createHash } from "node:crypto";
import { assertNoSymlink, openRegular, statIfPresent } from "../shared/atomic-file.mjs";
import fs from "node:fs/promises";
import path from "node:path";

const SHA256_RE = /^[a-f0-9]{64}$/;
const REVISION_RE = /^[a-f0-9]{40}$/;

function posixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function compareAgentPaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function inspectRegularTree(root, { requireNonEmpty = false, label = "ECC agents source" } = {}) {
  let rootStat;
  try {
    rootStat = await fs.lstat(root);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${label} not found: ${root}`);
    throw error;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`${label} must be a directory: ${root}`);
  const files = [];
  async function visit(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const current = path.join(directory, entry.name);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw new Error(`${label} must not contain symlinks: ${posixRelative(root, current)}`);
      if (stat.isDirectory()) await visit(current);
      else if (stat.isFile()) files.push(current);
      else throw new Error(`${label} contains unsupported entry: ${posixRelative(root, current)}`);
    }
  }
  await visit(root);
  if (requireNonEmpty && files.length === 0) throw new Error(`${label} is empty.`);
  return files.sort((left, right) => compareAgentPaths(posixRelative(root, left), posixRelative(root, right)));
}

async function sha256(file) {
  const handle = await openRegular(file);
  try { return createHash("sha256").update(await handle.readFile()).digest("hex"); }
  finally { await handle.close(); }
}

function portableName(relative) {
  return relative.split("/").every(part => part && !/[\x00-\x1f<>:"\\|?*]/.test(part) &&
    !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

export function validateAgentManifest(manifest) {
  if (!Array.isArray(manifest) || manifest.length === 0) return false;
  let previous = null;
  const names = new Set();
  for (const entry of manifest) {
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string" || typeof entry.sha256 !== "string") return false;
    const key = entry.path.normalize("NFC").toLowerCase();
    if (!portableName(entry.path) || names.has(key) || !SHA256_RE.test(entry.sha256)) return false;
    names.add(key);
    if (previous !== null && compareAgentPaths(previous, entry.path) >= 0) return false;
    previous = entry.path;
  }
  return true;
}

export async function buildAgentManifest(root, selectedFiles) {
  const files = selectedFiles ?? await inspectRegularTree(root, { requireNonEmpty: true });
  return await Promise.all(files.map(async (file) => ({ path: posixRelative(root, file), sha256: await sha256(file) })));
}

export async function verifyAgentInventory(root, manifest) {
  if (!validateAgentManifest(manifest)) return false;
  try {
    for (const entry of manifest) {
      if (await sha256(path.join(root, entry.path)) !== entry.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidEccAgentProvenance(ecc, eccRepoUrl) {
  return ecc?.agentsSyncedBy === "repo-pattern-auto-cache" &&
    ecc?.agentsSource === eccRepoUrl &&
    REVISION_RE.test(ecc?.agentsRevision || "") &&
    validateAgentManifest(ecc?.appliedAgents);
}

// Only paths recorded by the previous synchronization may be replaced or removed.
export async function planAgentChanges(root, previous, selected, source) {
  const inventory = previous.appliedAgents?.length ? previous : previous.retainedAgentInventory;
  if (inventory && !isValidEccAgentProvenance(inventory, source)) throw new Error("Invalid ECC agent ownership manifest.");
  if (selected.length && !validateAgentManifest(selected)) throw new Error("Invalid ECC agent paths in pinned source.");
  const owned = new Map((inventory?.appliedAgents ?? []).map(entry => [entry.path, entry.sha256]));
  const desired = new Map(selected.map(entry => [entry.path, entry.sha256]));
  const changes = [];
  for (const relative of new Set([...owned.keys(), ...desired.keys()])) {
    const file = path.join(root, relative);
    await assertNoSymlink(file);
    const stat = await statIfPresent(file);
    const expected = owned.get(relative);
    if (stat && (!stat.isFile() || !expected || await sha256(file) !== expected)) {
      throw new Error("ECC ownership conflict: .claude/agents/" + relative);
    }
    if (stat && expected === desired.get(relative)) continue;
    if (stat || desired.has(relative)) {
      const before = stat ? expected : null;
      changes.push({relative, install:desired.has(relative), async validate(file, promoted = false) {
        const digest = promoted ? desired.get(relative) : before;
        const current = await statIfPresent(file);
        if (current ? !current.isFile() || await sha256(file) !== digest : digest !== null) {
          throw new Error("ECC ownership conflict: .claude/agents/" + relative);
        }
      }});
    }
  }
  return changes;
}

export { inspectRegularTree };
