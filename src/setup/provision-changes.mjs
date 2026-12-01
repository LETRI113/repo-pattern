import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { assertNoSymlink, openRegular, statIfPresent } from "../shared/atomic-file.mjs";

const copyOptions = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true };

async function fingerprint(file) {
  const stat = await statIfPresent(file);
  if (!stat) return null;
  const hash = createHash("sha256").update(String(stat.mode) + "\0");
  const children = new Map();
  if (stat.isDirectory()) {
    for (const name of (await fs.readdir(file)).sort()) {
      const child = await fingerprint(path.join(file, name));
      children.set(name, child);
      hash.update(JSON.stringify([name, child.digest]));
    }
  } else if (stat.isSymbolicLink()) {
    hash.update(await fs.readlink(file));
  } else if (stat.isFile()) {
    const handle = await openRegular(file);
    try { hash.update(await handle.readFile()); }
    finally { await handle.close(); }
  } else throw new Error("Unexpected setup file type: " + file);
  return { digest: hash.digest("hex"), mode: stat.mode & 0o777, children: stat.isDirectory() ? children : null };
}

async function restoreEntry(file, backup, before, after, current, errors) {
  if (before?.digest === after?.digest || current?.digest === before?.digest) return;
  await assertNoSymlink(path.dirname(file));
  if (current?.children && (!before || before.children) && (!after || after.children)) {
    const names = new Set([...(before?.children.keys() ?? []), ...(after?.children.keys() ?? [])]);
    for (const name of names) {
      try {
        await restoreEntry(path.join(file, name), path.join(backup, name),
          before?.children.get(name), after?.children.get(name), current.children.get(name), errors);
      } catch (error) { errors.push(error.message); }
    }
    if (!before) {
      try { await fs.rmdir(file); }
      catch (error) { if (!["ENOTEMPTY","EEXIST"].includes(error.code)) throw error; }
    } else if (after && before.mode !== after.mode && current.mode === after.mode) {
      await fs.chmod(file, before.mode);
    }
    return;
  }
  if (current?.digest !== after?.digest) throw new Error("User edit retained at " + file);
  if (current) await fs.rm(file, {recursive:true});
  if (before) {
    await fs.mkdir(path.dirname(file), {recursive:true});
    await fs.cp(backup, file, {...copyOptions, force:false, errorOnExist:true});
  }
}

// Cleanup and ECC both mutate these trees. Keep the preimage and the staged
// postimage so rollback can preserve concurrent edits to individual files.
export function provisionChanges(target, root) {
  const entries = [];
  const missingParents = new Set();
  let sequence = 0;
  async function beforeReplace(file, stage) {
    const relative = path.relative(target, file).split(path.sep).join("/");
    if (!/^\.claude\/(?:agents|commands|rules)(?:\/|$)/.test(relative)) return;
    await assertNoSymlink(path.dirname(file));
    const exists = await statIfPresent(file);
    if (!exists && !stage) return;
    const parents = [];
    for (let parent = path.dirname(file); !await statIfPresent(parent); parent = path.dirname(parent)) {
      parents.push(parent);
    }
    const backup = path.join(root, "change-" + ++sequence, relative);
    if (exists) {
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.cp(file, backup, copyOptions);
    }
    const before = exists ? await fingerprint(backup) : null;
    const after = stage ? await fingerprint(stage) : null;
    return () => {
      entries.push({file, backup, before, after});
      for (const parent of parents) missingParents.add(parent);
    };
  }
  async function restore() {
    const errors = [];
    for (const {file, backup, before, after} of entries.slice().reverse()) {
      try {
        await assertNoSymlink(path.dirname(file));
        await restoreEntry(file, backup, before, after, await fingerprint(file), errors);
      } catch (error) { errors.push(error.message); }
    }
    for (const dir of [...missingParents].sort((a, b) => b.length - a.length)) {
      try { await assertNoSymlink(dir); await fs.rmdir(dir); }
      catch (error) { if (!["ENOTEMPTY","ENOENT","EEXIST"].includes(error.code)) errors.push(error.message); }
    }
    if (errors.length) throw new Error(errors.join(", "));
  }
  return {beforeReplace, restore};
}
