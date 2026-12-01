import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return typeof error === "object" && error !== null && "code" in error && codes.includes(String(error.code));
}

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export interface FileState { bytes: Buffer; hash: string; mode: number }

export async function workspaceRoot(root: string): Promise<string> {
  if (!(await fs.lstat(root)).isDirectory()) throw new Error(`Expected workspace directory: ${root}`);
  return fs.realpath(root);
}

export function checkRelative(rel: string): void {
  if (typeof rel !== "string" || rel.normalize("NFC") !== rel) throw new Error("Invalid workspace path");
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === ".." || /[\\:\x00-\x1f<>|*?"\x7f]|[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) || /^(?:\.git|git~\d+)$/i.test(part)) {
      throw new Error(`Invalid workspace path: ${rel}`);
    }
  }
}

export async function statIfPresent(file: string) {
  try { return await fs.lstat(file); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; return null; }
}

// Assess every existing ancestor. The canonical root is the boundary even on macOS temp aliases.
export async function contained(root: string, rel: string): Promise<string> {
  checkRelative(rel);
  let current = root;
  for (const part of rel.split("/").slice(0, -1)) {
    current = path.join(current, part);
    const stat = await statIfPresent(current);
    if (!stat) break;
    if (!stat.isDirectory()) throw new Error(`Expected a real directory: ${current}`);
  }
  return path.join(root, rel);
}

export async function readFileState(root: string, rel: string): Promise<FileState | null> {
  const file = await contained(root, rel);
  const stat = await statIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${rel}`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(file, flags);
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino) throw new Error(`File changed during open: ${rel}`);
    const bytes = await handle.readFile();
    return { bytes, hash: sha256(bytes), mode: actual.mode & 0o777 };
  } finally { await handle.close(); }
}

export async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await fs.open(dir, constants.O_RDONLY);
    try { await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    // Windows does not expose directory FlushFileBuffers through Node.
    if (process.platform !== "win32" || !hasCode(error, "EPERM", "EINVAL", "EACCES", "EISDIR", "ENOTSUP")) throw error;
  }
}

export interface CreatedDirectory { path: string; dev: string; ino: string; birthtimeNs: string }

export async function directoryIdentity(file: string, relative: string): Promise<CreatedDirectory | null> {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    return stat.isDirectory() ? { path: relative, dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) } : null;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

export async function makeParents(root: string, rel: string, onCreate?: (directory: CreatedDirectory) => Promise<void>): Promise<CreatedDirectory[]> {
  checkRelative(rel);
  const made: CreatedDirectory[] = [];
  let prefix = "";
  for (const part of rel.split("/").slice(0, -1)) {
    prefix = prefix ? prefix + "/" + part : part;
    const dir = await contained(root, prefix);
    try { await fs.mkdir(dir, { mode: 0o700 }); }
    catch (error) {
      if (!hasCode(error, "EEXIST") || !(await fs.lstat(dir)).isDirectory()) throw error;
      continue;
    }
    const created = await directoryIdentity(dir, prefix);
    if (!created) throw new Error(`Parent changed during creation: ${prefix}`);
    await syncDirectory(path.dirname(dir));
    await onCreate?.(created);
    made.push(created);
  }
  return made;
}

export async function durableFile(file: string, bytes: Uint8Array, mode: number): Promise<void> {
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } finally { await handle.close(); }
}
