import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { contained, directoryIdentity, hasCode, makeParents, statIfPresent, syncDirectory, type CreatedDirectory } from "../fs/index.ts";

export const transactions = ".repo-pattern/state/txn";
const host = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16);
const claimPattern = /^claim-([a-f0-9]{16})-([1-9]\d*)-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;
export const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function transactionDirectory(root: string): Promise<string | null> {
  const directory = await contained(root, transactions);
  const stat = await statIfPresent(directory);
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error("Transaction state must be a directory");
  return directory;
}

function isForeignClaim(name: string): boolean {
  const match = claimPattern.exec(name);
  return !!match && match[1] !== host;
}

export async function foreignClaims(root: string): Promise<string[]> {
  const directory = await transactionDirectory(root);
  if (!directory) return [];
  return (await fs.readdir(directory, {withFileTypes: true}))
    .filter(entry => entry.isDirectory() && isForeignClaim(entry.name)).map(entry => entry.name).sort();
}

// The operator identifies one specific, abandoned claim. A later writer has its
// own UUID, and rmdir only removes an empty directory.
export async function releaseForeignClaim(root: string, name: string, dryRun: boolean): Promise<void> {
  if (!isForeignClaim(name)) throw new Error("Expected the exact name of a foreign writer claim from recover --dry-run.");
  const directory = await transactionDirectory(root);
  const claim = directory && path.join(directory, name);
  if (!claim || !(await statIfPresent(claim))?.isDirectory()) throw new Error("Foreign writer claim no longer present: " + name);
  if (!dryRun) {
    await fs.rmdir(claim);
    await syncDirectory(directory!);
  }
}

function isLiveClaim(name: string): boolean {
  const match = claimPattern.exec(name);
  if (!match || match[1] !== host) return true;
  try { process.kill(Number(match[2]), 0); return true; }
  catch (error) { return !hasCode(error, "ESRCH"); }
}

// Every contender publishes its own claim before inspecting all other claims. Two
// simultaneous contenders can both decline, but only one can enter the critical section.
export async function claimWorkspace(root: string) {
  const made = await makeParents(root, transactions + "/claim");
  const directory = (await transactionDirectory(root))!;
  const name = `claim-${host}-${process.pid}-${randomUUID()}`;
  const claim = path.join(directory, name);
  await fs.mkdir(claim, { mode: 0o700 });
  const release = async () => {
    await fs.rmdir(claim);
    await syncDirectory(directory);
  };
  try {
    const names = await fs.readdir(directory);
    const others = names.filter(n => n.startsWith("claim-") && n !== name);
    const blocker = others.find(isLiveClaim);
    if (blocker) {
      const guidance = isForeignClaim(blocker) ? ". Inspect the foreign claim with repo-pattern recover --dry-run" : "";
      throw new Error("Another writer is using the workspace" + guidance);
    }
    for (const stale of others) await fs.rmdir(path.join(directory, stale));
    await syncDirectory(directory);
    return { directory, release, made };
  } catch (error) {
    await release();
    await pruneDirectories(root, made);
    throw error;
  }
}

export async function pendingTransactions(root: string): Promise<string[]> {
  const directory = await transactionDirectory(root);
  if (!directory) return [];
  return (await fs.readdir(directory)).filter(name => idPattern.test(name)).sort();
}

export async function pruneDirectories(root: string, dirs: CreatedDirectory[]): Promise<void> {
  for (const record of [...dirs].sort((a, b) => b.path.length - a.path.length)) {
    const dir = await contained(root, record.path);
    const current = await directoryIdentity(dir, record.path);
    if (!current || current.dev !== record.dev || current.ino !== record.ino || current.birthtimeNs !== record.birthtimeNs) continue;
    try { await fs.rmdir(dir); await syncDirectory(path.dirname(dir)); }
    catch (error) { if (!hasCode(error, "ENOTEMPTY", "ENOENT", "EEXIST")) throw error; }
  }
}
