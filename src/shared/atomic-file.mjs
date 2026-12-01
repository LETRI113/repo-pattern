import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export async function assertNoSymlink(file, copying = false) {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await statIfPresent(current);
    if (!stat) break;
    if (!stat.isSymbolicLink()) continue;
    if (process.platform === "darwin" && ["/var", "/tmp", "/etc"].includes(current) &&
        await fs.realpath(current) === "/private" + current) continue;
    throw new Error(copying ? `copy destination must not be a symlink: ${current}` : `${current} must not be a symlink.`);
  }
}

export async function openRegular(file) {
  await assertNoSymlink(file);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await handle.stat();
    const listed = await fs.lstat(file);
    if (!listed.isFile() || !opened.isFile() || opened.ino !== listed.ino || opened.dev !== listed.dev) {
      throw new Error(`Expected a stable regular file: ${file}`);
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

// Same-filesystem promotion avoids partial writes and preserves the old file on failure.
export async function atomicFile(file, write, { mode, exclusive = false } = {}) {
  await assertNoSymlink(file);
  const stat = await statIfPresent(file);
  if (stat && !stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
  if (exclusive && stat) return false;
  const parent = path.dirname(file);
  await fs.mkdir(parent, { recursive: true });
  const temporary = await fs.mkdtemp(path.join(parent, ".repo-pattern-write-"));
  const staged = path.join(temporary, "new");
  try {
    const handle = await fs.open(staged, "wx", 0o600);
    try {
      if (typeof write === "function") await write(handle);
      else await handle.writeFile(write);
      await handle.chmod(mode ?? (stat ? stat.mode & 0o777 : 0o666 & ~process.umask()));
      await handle.sync();
    } finally { await handle.close(); }
    await assertNoSymlink(file);
    if (exclusive) {
      try { await fs.link(staged, file); }
      catch (error) { if (error.code === "EEXIST") return false; throw error; }
    } else await fs.rename(staged, file);
    return true;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
