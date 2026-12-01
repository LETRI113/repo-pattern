import { prepareDirectory, promoteDirectory, confirmDirectory, undoDirectory, type DirectoryBuilder } from "./directories.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { contained, durableFile, makeParents, readFileState, statIfPresent, syncDirectory, workspaceRoot, type CreatedDirectory } from "../fs/index.ts";
import { claimWorkspace, idPattern, pendingTransactions, pruneDirectories, transactionDirectory } from "./lock.ts";
import { append, distinctPaths, finishDirectory, loadJournal, preparationDirectories, prepareEntry, TransactionConflict, validHash, validMode } from "./journal.ts";
import type { Entry, Plan, TransactionOptions, Write } from "./journal.ts";

export { pendingTransactions, TransactionConflict };
export { foreignClaims, releaseForeignClaim } from "./lock.ts";

export class TransactionRecoveryError extends AggregateError {
  constructor(operation: unknown, recovery: unknown) {
    const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
    super([operation, recovery], `Transaction failed: ${message(operation)}. ${message(recovery)}`, {cause: operation});
  }
}
export type { TransactionOptions, Write };

async function identicalFiles(a: string, b: string): Promise<boolean> {
  const [one, two] = await Promise.all([statIfPresent(a), statIfPresent(b)]);
  return Boolean(one?.isFile() && two?.isFile() && one.dev === two.dev && one.ino === two.ino);
}

async function mutate(root: string, dir: string, e: Entry, i: number, opts: TransactionOptions) {
  await makeParents(root, e.path, async directory => {
    await opts.onStep?.("parent-created", i);
    await append(dir, { event: "parent", index: i, directory });
  });
  await opts.onStep?.("parents", i);
  if (e.tree) return promoteDirectory(root,dir,e,i,opts);
  const file = await contained(root, e.path);
  const current = await readFileState(root, e.path);
  if ((current?.hash ?? null) !== e.before || (current?.mode ?? null) !== e.oldMode) {
    throw new TransactionConflict(`File changed before promotion: ${e.path}`);
  }
  const parent = path.dirname(file);
  if (e.before !== null) {
    await contained(root, e.path);
    await fs.rename(file, path.join(dir, "taken-" + i));
    await syncDirectory(parent);
    await syncDirectory(dir);
    await opts.onStep?.("captured", i);
    const taken = await readFileState(dir, "taken-" + i);
    if (taken?.hash !== e.before || taken.mode !== e.oldMode) throw new TransactionConflict(`File changed while promoting: ${e.path}`);
  }
  if (e.after !== null) {
    await contained(root, e.path);
    // Exclusive promotion protects an independently-created destination. The stage
    // inode remains available so recovery can distinguish a user file with equal bytes.
    await fs.link(path.join(dir, "after-" + i), file);
    await syncDirectory(parent);
  }
  await opts.onStep?.("promoted", i);
}

async function undo(root: string, dir: string, e: Entry, i: number, done: boolean, opts: TransactionOptions) {
  if (e.tree) return undoDirectory(root,dir,e,i,opts);
  const file = await contained(root, e.path);
  const parent = path.dirname(file);
  const stage = path.join(dir, "after-" + i);
  const taken = path.join(dir, "taken-" + i);
  const captured = await statIfPresent(taken);
  if (captured && !captured.isFile()) throw new TransactionConflict(`Unexpected captured file type: ${e.path}`);
  if (e.before !== null && !captured) return; // original rename never happened
  if (captured && await identicalFiles(taken, file)) return; // already restored
  let current = await readFileState(root, e.path);
  if (current && await identicalFiles(stage, file)) {
    if (current.hash !== e.after || (process.platform !== "win32" && current.mode !== e.mode)) throw new TransactionConflict(`User edit during recovery: ${e.path}`);
    const moved = path.join(dir, "undo-" + i);
    if (await statIfPresent(moved)) throw new TransactionConflict(`Unexpected second promotion: ${e.path}`);
    await fs.rename(file, moved);
    await syncDirectory(parent);
    await syncDirectory(dir);
    await opts.onStep?.("undo", i);
    current = await readFileState(root, e.path);
  }
  const moved = await readFileState(dir, "undo-" + i);
  if (moved && (!(await identicalFiles(stage, path.join(dir, "undo-" + i))) || moved.hash !== e.after)) {
    if (!current) await fs.link(path.join(dir, "undo-" + i), file);
    throw new TransactionConflict(`User edit during rollback of ${e.path}`);
  }
  if (!current && done && e.after !== null && !moved) {
    throw new TransactionConflict(`User removed a promoted file: ${e.path}`);
  }
  if (current) throw new TransactionConflict(`User file retained during recovery: ${e.path}`);
  if (captured) {
    // Restore the exact captured inode, including any edit made before capture.
    await fs.link(taken, file);
    await syncDirectory(parent);
  }
  await opts.onStep?.("restored", i);
}

async function recoverOne(root: string, dir: string, options: TransactionOptions): Promise<CreatedDirectory[]> {
  let cleanup: CreatedDirectory[] = [];
  try {
    const journal = await loadJournal(dir);
    if (!journal) cleanup = await preparationDirectories(dir);
    if (journal && !journal.committed) {
      const errors: string[] = [];
      for (let i = journal.started - 1; i >= 0; i--) {
        try { await undo(root, dir, journal.plan.entries[i]!, i, i < journal.done, options); }
        catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
      }
      if (errors.length) throw new Error(errors.join("; "));
      await pruneDirectories(root, journal.created);
      cleanup = journal.plan.infrastructure;
    }
    await finishDirectory(dir);
    return cleanup;
  } catch (error) {
    throw new TransactionConflict(`Recovery incomplete; backups retained at ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateWrites(writes: ReadonlyArray<Write>, directories: readonly DirectoryBuilder[]) {
  distinctPaths([...writes,...directories].map(w => w.path));
  for (const w of writes) {
    if (!validHash(w.before) || (w.mode !== undefined && !validMode(w.mode)) || (w.bytes !== null && !(w.bytes instanceof Uint8Array))) throw new Error(`Invalid transaction write: ${w.path}`);
  }
}

async function cleanFinished(directory: string) {
  for (const name of await fs.readdir(directory)) {
    if (name.startsWith("finished-") && idPattern.test(name.slice(9))) {
      await fs.rm(path.join(directory, name), { recursive: true, force: true });
    }
  }
}

async function validateInputs(root: string, options: TransactionOptions, promoted = new Set<string>()) {
  for (const [rel, expected] of options.inputs ?? []) {
    if (promoted.has(rel)) continue;
    const current = await readFileState(root, rel);
    if (current?.hash !== expected?.hash || current?.mode !== expected?.mode) {
      throw new TransactionConflict(`Plan input changed: ${rel}`);
    }
  }
}

async function confirmFile(root: string, dir: string, entry: Entry, index: number) {
  if (entry.before !== null) {
    // An editor may still be writing through a handle to the captured original.
    const taken = await readFileState(dir, "taken-" + index);
    if (taken?.hash !== entry.before || taken.mode !== entry.oldMode) {
      throw new TransactionConflict(`Original file changed before commit: ${entry.path}`);
    }
  }
  const current = await readFileState(root, entry.path);
  const modeChanged = process.platform !== "win32" && (current?.mode ?? null) !== entry.mode;
  if ((current?.hash ?? null) !== entry.after || modeChanged ||
      (current && !await identicalFiles(path.join(dir, "after-" + index), await contained(root, entry.path)))) {
    throw new TransactionConflict(`File changed before commit: ${entry.path}`);
  }
}

async function promoteEntries(root: string, dir: string, writes: readonly Write[], directories: readonly DirectoryBuilder[],
  infrastructure: CreatedDirectory[], options: TransactionOptions) {
  const entries: Entry[] = [];
  for (const build of directories) entries.push(await prepareDirectory(root,dir,build,entries.length));
  for (const w of writes) entries.push(await prepareEntry(root,dir,w,entries.length,options.inputs?.get(w.path)?.mode));
  const plan: Plan = { version: 2, entries, infrastructure };
  await append(dir, plan);
  await syncDirectory(dir);
  await options.onStep?.("prepared", -1);
  for (const [i, e] of entries.entries()) {
    await append(dir, { event: "intent", index: i });
    await options.onStep?.("intent", i);
    await mutate(root, dir, e, i, options);
    await append(dir, { event: "done", index: i });
    await options.onStep?.("done", i);
  }
  await validateInputs(root, options, new Set(entries.map(e => e.path)));
  for (const [index, entry] of entries.entries()) {
    if (entry.tree) {
      await confirmDirectory(await contained(root, entry.path), entry);
      if (entry.originalTree) await confirmDirectory(path.join(dir, "prior-tree-" + index), entry, true);
    } else await confirmFile(root, dir, entry, index);
  }
}

export async function applyTransaction(target: string, writes: ReadonlyArray<Write>, options: TransactionOptions = {}): Promise<void> {
  const root = await workspaceRoot(target);
  const directories = options.directories ?? [];
  validateWrites(writes,directories);
  if (!writes.length && !directories.length && !(await transactionDirectory(root))) return;
  const lock = await claimWorkspace(root);
  let prune = lock.made;
  try {
    const pending = await pendingTransactions(root);
    if (pending.length) throw new Error(`Unfinished transaction ${pending[0]}; run recover first`);
    await cleanFinished(lock.directory);
    await validateInputs(root, options);
    if (!writes.length && !directories.length) return;
    const dir = path.join(lock.directory, randomUUID());
    await fs.mkdir(dir, { mode: 0o700 });
    try {
      await syncDirectory(lock.directory);
      await durableFile(path.join(dir,"infrastructure.json"),Buffer.from(JSON.stringify(lock.made)),0o600);
      await syncDirectory(dir);
      await promoteEntries(root,dir,writes,directories,lock.made,options);
      await append(dir, { event: "committed" });
      await options.onStep?.("committed", -1);
    } catch (error) {
      try {
        const recorded = await recoverOne(root, dir, options);
        if (recorded.length) prune = recorded;
      } catch (recovery) {
        throw new TransactionRecoveryError(error, recovery);
      }
      throw error;
    }
    await finishDirectory(dir);
    prune = [];
  } finally {
    await lock.release();
    await pruneDirectories(root, prune);
  }
}

export async function recoverTransaction(target: string, options: TransactionOptions = {}): Promise<string[]> {
  const root = await workspaceRoot(target);
  if (!await transactionDirectory(root)) return [];
  const lock = await claimWorkspace(root);
  const prune: CreatedDirectory[] = [];
  try {
    const pending = await pendingTransactions(root);
    for (const id of pending) {
      const dir = path.join(lock.directory, id);
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error(`Invalid transaction directory: ${id}`);
      prune.push(...await recoverOne(root, dir, options));
    }
    await cleanFinished(lock.directory);
    return pending;
  } finally {
    await lock.release();
    await pruneDirectories(root, prune);
  }
}
