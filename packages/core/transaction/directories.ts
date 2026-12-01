import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { contained, durableFile, readFileState, statIfPresent, syncDirectory } from "../fs/index.ts";
import { TransactionConflict, type Entry, type TransactionOptions } from "./journal.ts";

export interface DirectoryBuilder {
  path: string;
  stage: (directory: string) => Promise<void>;
  canReplace?: (directory: string) => Promise<boolean>;
}
type Identity = { dev: string; ino: string };

async function identity(directory: string): Promise<Identity | undefined> {
  try {
    const stat = await fs.lstat(directory, {bigint: true});
    return stat.isDirectory() ? {dev:String(stat.dev), ino:String(stat.ino)} : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
const same = (a?: Identity, b?: Identity) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

async function fileDigest(file: string, durable: boolean) {
  const hash = createHash("sha256");
  // FlushFileBuffers requires write access on Windows. Only staging requests a flush.
  const access = durable && process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
  const handle = await fs.open(file, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Unexpected staged file type");
    for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
    if (durable) await handle.sync();
    return hash.digest("hex");
  } finally { await handle.close(); }
}

// The journal has one digest per installer output tree, including names, contents,
// link texts and access modes. Verification never traverses an internal symlink.
async function treeDigest(root: string, durable = false) {
  const digest = createHash("sha256");
  async function visit(relative: string) {
    const file = path.join(root, relative);
    const stat = await fs.lstat(file);
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      digest.update(JSON.stringify([relative,"dir",mode]));
      for (const name of (await fs.readdir(file)).sort()) await visit(path.posix.join(relative,name));
      if (durable) await syncDirectory(file);
    } else if (stat.isFile()) {
      digest.update(JSON.stringify([relative,"file",mode,await fileDigest(file,durable)]));
    } else if (stat.isSymbolicLink()) {
      digest.update(JSON.stringify([relative,"link",await fs.readlink(file)]));
    } else throw new Error("Unsupported file type in staged runtime");
  }
  await visit("");
  return digest.digest("hex");
}

export async function prepareDirectory(root: string, dir: string, builder: DirectoryBuilder, index: number): Promise<Entry> {
  const destination = await contained(root, builder.path);
  const stat = await statIfPresent(destination);
  let originalTree: Identity | undefined, before: string | null = null;
  if (stat) {
    originalTree = await identity(destination);
    if (!originalTree || !builder.canReplace) throw new TransactionConflict("Runtime already exists: " + builder.path);
    before = await treeDigest(destination);
    if (!await builder.canReplace(destination)) throw new TransactionConflict("Runtime changed since planning: " + builder.path);
  }
  const stage = path.join(dir,"tree-" + index);
  await fs.mkdir(stage,{mode:0o700});
  await builder.stage(stage);
  const tree = await identity(stage);
  if (!tree) throw new Error("Installer removed its staging directory");
  return {path:builder.path,before,originalTree,oldMode:stat ? stat.mode & 0o777 : null,mode:(await fs.lstat(stage)).mode & 0o777,
    after:await treeDigest(stage,true),tree};
}

export async function confirmDirectory(file: string, entry: Entry, original = false) {
  const expected = original ? entry.originalTree : entry.tree;
  const digest = original ? entry.before : entry.after;
  if (!same(await identity(file), expected) || await treeDigest(file) !== digest) {
    throw new TransactionConflict("Runtime directory was replaced or edited: " + entry.path);
  }
}

export async function promoteDirectory(root: string, dir: string, entry: Entry, i: number, opts: TransactionOptions) {
  const destination = await contained(root,entry.path);
  if (entry.originalTree) {
    await confirmDirectory(destination, entry, true);
    const captured = path.join(dir, "prior-tree-" + i);
    await fs.rename(destination, captured);
    await syncDirectory(path.dirname(destination));
    await syncDirectory(dir);
    await opts.onStep?.("captured", i);
    await confirmDirectory(captured, entry, true);
  }
  // mkdir is exclusive even when the other writer creates an empty directory.
  const attempt = path.join(dir,"reserving-" + i);
  await durableFile(attempt,Buffer.from("reserve\n"),0o600);
  await syncDirectory(dir);
  try { await fs.mkdir(destination, {mode:0o700}); }
  catch (error) {
    await fs.unlink(attempt);
    await syncDirectory(dir);
    throw error;
  }
  const reservation = await identity(destination);
  await durableFile(path.join(dir,"reservation-" + i),Buffer.from(JSON.stringify(reservation)),0o600);
  await syncDirectory(dir);
  await opts.onStep?.("reserved",i);
  if (!same(await identity(destination),reservation)) throw new TransactionConflict("Runtime destination changed: " + entry.path);
  // POSIX allows replacing our own empty reservation. Windows requires removing
  // it first and rejects directory rename when the destination already exists.
  if (process.platform === "win32") await fs.rmdir(destination);
  await fs.rename(path.join(dir,"tree-" + i), destination);
  await syncDirectory(path.dirname(destination));
  await syncDirectory(dir);
  await opts.onStep?.("promoted",i);
}

async function undoPublication(dest: string, dir: string, entry: Entry, i: number, opts: TransactionOptions) {
  const stage = path.join(dir,"tree-" + i);
  const moved = path.join(dir,"undo-tree-" + i);
  const current = await identity(dest);
  if (await statIfPresent(stage)) {
    const file = await readFileState(dir,"reservation-" + i);
    if (!file && current && await statIfPresent(path.join(dir,"reserving-" + i))) {
      throw new TransactionConflict("Interrupted directory reservation. Inspect the destination and move it aside before recovery: " + entry.path);
    }
    if (file && same(current,JSON.parse(file.bytes.toString()))) {
      await fs.rmdir(dest);
      await syncDirectory(path.dirname(dest));
    }
    // A concurrently created destination whose reservation failed belongs to its creator.
    return;
  }
  if (!await statIfPresent(moved)) {
    await confirmDirectory(dest,entry);
    await fs.rename(dest,moved);
    await syncDirectory(path.dirname(dest));
    await syncDirectory(dir);
    await opts.onStep?.("undo",i);
  }
  // Verify after capture as well so a late edit stays recoverable in the journal.
  await confirmDirectory(moved,entry);
}

// Reserve the old pathname before restoring its captured directory. A crash between
// mkdir and recording its identity is deliberately left for manual inspection.
async function restoreOriginal(dest: string, dir: string, captured: string, i: number) {
  const marker = path.join(dir, "restoring-" + i);
  const record = "restore-reservation-" + i;
  let reservation = await readFileState(dir, record);
  if (!reservation) {
    if (!await statIfPresent(marker)) await durableFile(marker, Buffer.from("restore\n"), 0o600);
    await syncDirectory(dir);
    await fs.mkdir(dest, {mode:0o700}).catch(error => {
      if (error.code !== "EEXIST") throw error;
      throw new TransactionConflict("Cannot restore over an existing directory. Inspect and move it aside: " + dest);
    });
    await durableFile(path.join(dir,record), Buffer.from(JSON.stringify(await identity(dest))), 0o600);
    await syncDirectory(dir);
    reservation = await readFileState(dir, record);
  }
  const current = await statIfPresent(dest);
  if (current && !same(await identity(dest), JSON.parse(reservation!.bytes.toString()))) {
    throw new TransactionConflict("Restore destination changed: " + dest);
  }
  if (current && process.platform === "win32") await fs.rmdir(dest);
  await fs.rename(captured, dest);
  await syncDirectory(path.dirname(dest));
  await syncDirectory(dir);
}

export async function undoDirectory(root: string, dir: string, entry: Entry, i: number, opts: TransactionOptions) {
  const dest = await contained(root,entry.path);
  const captured = path.join(dir, "prior-tree-" + i);
  // Capture never happened, or a previous recovery already returned the original.
  if (entry.originalTree && !await statIfPresent(captured)) return;
  if (!await statIfPresent(path.join(dir, "restoring-" + i))) await undoPublication(dest, dir, entry, i, opts);
  if (entry.originalTree) await restoreOriginal(dest, dir, captured, i);
  await opts.onStep?.("restored", i);
}
