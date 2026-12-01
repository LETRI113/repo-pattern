import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { provisionChanges } from "./provision-changes.mjs";
import { constants } from "node:fs";

const files = [
  "CLAUDE.md", ".gitignore", ".mcp.json", ".claude/CLAUDE.md",
  ".claude/settings.json", ".claude/settings.local.json", ".repo-pattern/.gitignore",
  ".repo-pattern/.repo-pattern.json", ".repo-pattern/.repo-pattern.lock.json"
];
const directories = [
  ".claude/hooks", ".claude/scripts",
  ".claude/skills", ".repo-pattern/cache", ".repo-pattern/gstack", ".repo-pattern-runtime"
];
const parents = [".claude", ".repo-pattern"];

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function rejectLink(stat, file) {
  if (stat?.isSymbolicLink()) throw new Error(`${file} must not be a symlink (provision snapshot source)`);
}

async function snapshotFile(file, backup, stat) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await fs.writeFile(backup, await handle.readFile(), { flag: "wx", mode: 0o600 });
    await fs.chmod(backup, stat.mode & 0o777);
  } finally { await handle.close(); }
}

export async function snapshotProvisionState(target, { dryRun = false } = {}) {
  if (dryRun) return null;
  const missingParents = [];
  for (const rel of parents) {
    const file = path.join(target, rel);
    const stat = await statIfPresent(file);
    rejectLink(stat, file);
    if (!stat) missingParents.push(file);
  }
  for (const rel of [".claude/agents", ".claude/commands", ".claude/rules"]) {
    const file = path.join(target, rel);
    const stat = await statIfPresent(file);
    rejectLink(stat, file);
    if (stat && !stat.isDirectory()) throw new Error(`Unexpected provision path type: ${file}`);
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-provision-"));
  const entries = [];
  try {
    for (const rel of [...files, ...directories]) {
      const file = path.join(target, rel);
      const stat = await statIfPresent(file);
      rejectLink(stat, file);
      const backup = path.join(root, rel);
      if (stat) {
        await fs.mkdir(path.dirname(backup), { recursive: true });
        if (files.includes(rel) && stat.isFile()) await snapshotFile(file, backup, stat);
        else if (directories.includes(rel) && stat.isDirectory()) {
          await fs.cp(file, backup, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        } else throw new Error(`Unexpected provision path type: ${file}`);
      }
      entries.push({ file, backup: stat ? backup : null });
    }
    return { root, target, entries, missingParents, changes: provisionChanges(target, root) };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreProvisionState(snapshot) {
  if (!snapshot) return;
  for (const rel of parents) {
    const dir = path.join(snapshot.target, rel);
    rejectLink(await statIfPresent(dir), dir);
  }
  for (const { file, backup } of snapshot.entries) {
    await fs.rm(file, { recursive: true, force: true });
    if (!backup) continue;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.cp(backup, file, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  }
  await snapshot.changes.restore();
  for (const dir of snapshot.missingParents) {
    try { await fs.rmdir(dir); }
    catch (error) { if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error; }
  }
}

export async function removeProvisionSnapshot(snapshot) {
  if (snapshot) await fs.rm(snapshot.root, { recursive: true, force: true });
}
