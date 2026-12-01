import { execFileSync } from "node:child_process";
import { assertNoSymlink, atomicFile, openRegular, statIfPresent } from "./atomic-file.mjs";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

export function exists(p) {
  return fsSync.existsSync(p);
}

export function isTracked(root, relPath) {
  let cwd = path.resolve(root);
  while (!fsSync.existsSync(cwd) && path.dirname(cwd) !== cwd) cwd = path.dirname(cwd);
  const relative = path.relative(cwd, path.resolve(root, relPath));
  try {
    return execFileSync("git", ["--literal-pathspecs", "ls-files", "-z", "--", relative], {
      cwd, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"]
    }).length > 0;
  } catch (error) {
    if (error.status === 128 && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE && /^fatal: not a git repository/.test(String(error.stderr))) {
      let directory = cwd;
      while (!fsSync.lstatSync(path.join(directory, ".git"), { throwIfNoEntry: false })) {
        const parent = path.dirname(directory);
        if (parent === directory) return false;
        directory = parent;
      }
    }
    throw new Error(`Cannot determine Git tracking for ${relPath}: ${String(error.stderr || error.message).trim()}`, { cause: error });
  }
}

export function repoConfigPath(target) {
  return path.join(target, ".repo-pattern", ".repo-pattern.json");
}

export function repoLockPath(target) {
  return path.join(target, ".repo-pattern", ".repo-pattern.lock.json");
}

export function legacyRepoConfigPath(target) {
  return path.join(target, ".repo-pattern.json");
}

export function legacyRepoLockPath(target) {
  return path.join(target, ".repo-pattern.lock.json");
}

export async function readRepoConfig(target, fallback = null) {
  return await readJson(repoConfigPath(target), null) ?? await readJson(legacyRepoConfigPath(target), fallback);
}

export async function readRepoLock(target, fallback = null) {
  return await readJson(repoLockPath(target), null) ?? await readJson(legacyRepoLockPath(target), fallback);
}

export async function ensureRepoPatternGitignore(target, { dryRun = false, silent = false } = {}) {
  await writeIfMissing(path.join(target, ".repo-pattern", ".gitignore"), "*\n", { dryRun, silent });
}

export async function ensureDir(dir, { dryRun = false, silent = false } = {}) {
  if (dryRun) {
    if (!silent) console.log(`[dry-run] mkdir -p ${dir}`);
    return;
  }
  await assertNoSymlink(dir);
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson(file, fallback = null) {
  return readPrivateJson(file, fallback);
}

export async function readPrivateJson(file, fallback = null) {
  let handle;
  try { handle = await openRegular(file); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
  try {
    const text = await handle.readFile("utf8");
    try { return JSON.parse(text); }
    catch { throw new SyntaxError(`Invalid JSON in ${file}`); }
  } finally { await handle.close(); }
}

export async function writeJson(file, data, { dryRun = false, silent = false } = {}) {
  if (dryRun) {
    if (!silent) console.log(`[dry-run] write JSON ${file}`);
    return;
  }
  await atomicFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

export async function writePrivateJson(file, data, { dryRun = false, silent = false } = {}) {
  if (dryRun) {
    if (!silent) console.log(`[dry-run] write JSON ${file}`);
    return;
  }
  const current = typeof data === "function" ? await readPrivateJson(file, {}) : null;
  const value = typeof data === "function" ? data(current) : data;
  await atomicFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export async function copyRecursive(src, dest, { dryRun = false, silent = false } = {}) {
  if (!exists(src)) return;
  if (dryRun) {
    if (!silent) console.log(`[dry-run] copy ${src} -> ${dest}`);
    return;
  }
  await copyRecursiveWithProgress(src, dest, { silent });
}

export async function scanCopyTree(source) {
  const entries = [];
  let files = 0;
  let bytes = 0;

  async function scan(current) {
    const stat = await fs.lstat(current);
    entries.push({ path: current, stat });
    if (stat.isFile()) {
      files++;
      bytes += stat.size;
      return;
    }
    if (!stat.isDirectory()) return;
    const children = await fs.readdir(current);
    for (const child of children) await scan(path.join(current, child));
  }

  if (exists(source)) await scan(source);
  return { entries, files, bytes };
}

async function copyFileWithoutFollowingDestination(source, destination, mode) {
  const input = await openRegular(source);
  try { await atomicFile(destination, handle => handle.writeFile(input.createReadStream({ autoClose: false })), { mode: mode & 0o777 }); }
  finally { await input.close(); }
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export async function copyRecursiveWithProgress(source, destination, { dryRun = false, onProgress = null, silent = false, sourceRoot = source, destRoot = destination } = {}) {
  const sourceStat = await statIfPresent(source);
  if (!sourceStat) return { files: 0, bytes: 0 };
  if (dryRun) {
    if (!silent) console.log(`[dry-run] copy ${source} -> ${destination}`);
    return { files: 0, bytes: 0 };
  }
  await assertNoSymlink(path.dirname(source));
  if (sourceStat.isSymbolicLink() && path.resolve(source) === path.resolve(sourceRoot)) {
    throw new Error(`Copy source root must not be a symlink: ${source}`);
  }
  await assertNoSymlink(destination, true);
  if (sourceStat.isDirectory() && inside(path.resolve(source), path.resolve(destination))) {
    throw new Error(`Copy destination is inside its source: ${destination}`);
  }
  const tree = await scanCopyTree(source);
  const realRoot = await fs.realpath(sourceRoot);
  const links = new Map();
  for (const entry of tree.entries) {
    if (entry.stat.isDirectory() || entry.stat.isFile()) continue;
    if (!entry.stat.isSymbolicLink()) throw new Error(`Unsupported copy entry: ${entry.path}`);
    const resolved = await fs.realpath(entry.path);
    if (!inside(realRoot, resolved)) throw new Error(`Copy symlink escapes source: ${entry.path}`);
    const target = path.join(destination, path.relative(source, entry.path));
    const mapped = path.join(destRoot, path.relative(realRoot, resolved));
    links.set(entry.path, path.relative(path.dirname(target), mapped) || ".");
  }
  let copiedFiles = 0;
  let copiedBytes = 0;
  onProgress?.({ completedFiles: 0, totalFiles: tree.files, completedBytes: 0, totalBytes: tree.bytes });
  for (const entry of tree.entries) {
    const relative = path.relative(source, entry.path);
    const target = relative ? path.join(destination, relative) : destination;
    await assertNoSymlink(target, true);
    if (entry.stat.isDirectory()) {
      await ensureDir(target);
      continue;
    }
    await ensureDir(path.dirname(target));
    if (entry.stat.isFile()) {
      await copyFileWithoutFollowingDestination(entry.path, target, entry.stat.mode);
      copiedFiles++;
      copiedBytes += entry.stat.size;
      onProgress?.({ completedFiles: copiedFiles, totalFiles: tree.files, completedBytes: copiedBytes, totalBytes: tree.bytes });
      continue;
    }
    if (entry.stat.isSymbolicLink()) await fs.symlink(links.get(entry.path), target);
  }
  return { files: tree.files, bytes: tree.bytes };
}

export async function removePath(p, { dryRun = false, silent = false } = {}) {
  await assertNoSymlink(path.dirname(p));
  if (!await statIfPresent(p)) return;
  if (dryRun) {
    if (!silent) console.log(`[dry-run] rm -rf ${p}`);
    return;
  }
  await fs.rm(p, { recursive: true, force: true });
}

export async function writeIfMissing(file, content, { dryRun = false, silent = false } = {}) {
  await assertNoSymlink(file);
  if (exists(file)) return false;
  if (dryRun) {
    if (!silent) console.log(`[dry-run] write if missing ${file}`);
    return true;
  }
  return atomicFile(file, content, { exclusive: true });
}

export async function replaceFile(file, content, { dryRun = false } = {}) {
  if (dryRun) {
    console.log(`[dry-run] replace ${file}`);
    return;
  }
  await atomicFile(file, content);
}

export async function appendGitignoreLine(target, line, { dryRun = false, silent = false } = {}) {
  const file = path.join(target, ".gitignore");
  let content = "";
  try {
    const handle = await openRegular(file);
    try { content = await handle.readFile("utf8"); } finally { await handle.close(); }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (content.split(/\r?\n/).includes(line)) return;
  const next = `${content}${content && !content.endsWith("\n") ? "\n" : ""}${line}\n`;
  if (dryRun) {
    if (!silent) console.log(`[dry-run] append ${line} to ${file}`);
    return;
  }
  await atomicFile(file, next);
}

// Standalone v1 settings commands also need their own Git ignore protection.
export async function writeIgnoredClaudeSettings(target, file, value, options) {
  await writePrivateJson(file, value, options);
  await appendGitignoreLine(target, ".claude/", options);
}

export function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
}

export async function backupPaths(targetRoot, relativePaths, {
  dryRun = false,
  progress = null,
  progressId = "backup",
  progressLabel = "Backing up workspace",
  progressWeight = 1,
  silent = false
} = {}) {
  const backupPrefix = path.join(targetRoot, ".repo-pattern", "backups", `${timestamp()}-`);
  for (const rel of relativePaths) {
    const source = path.resolve(targetRoot, rel);
    if (path.isAbsolute(rel) || !inside(targetRoot, source) || inside(source, path.resolve(backupPrefix))) {
      throw new Error(`Invalid backup path: ${rel}`);
    }
    await assertNoSymlink(path.dirname(path.join(targetRoot, rel)));
  }
  await assertNoSymlink(path.dirname(backupPrefix));
  const sources = relativePaths.map((rel) => ({ rel, src: path.join(targetRoot, rel) })).filter(({ src }) => exists(src));
  if (sources.length === 0) {
    if (dryRun) {
      const operation = progress?.beginOperation?.({ id: progressId, label: progressLabel, totalUnits: 1, unitLabel: "items", weight: progressWeight });
      operation?.complete({ detail: "preview" });
    } else progress?.skipOperation?.(progressId);
    return null;
  }

  if (!dryRun) await fs.mkdir(path.dirname(backupPrefix), { recursive: true });
  const backupRoot = dryRun ? backupPrefix : await fs.mkdtemp(backupPrefix);
  const trees = dryRun ? [] : await Promise.all(sources.map(async ({ rel, src }) => ({ rel, src, tree: await scanCopyTree(src) })));
  const totalFiles = trees.reduce((total, { tree }) => total + tree.files, 0);
  const totalBytes = trees.reduce((total, { tree }) => total + tree.bytes, 0);
  const operation = progress?.beginOperation?.({
    id: progressId,
    label: progressLabel,
    totalUnits: totalFiles || sources.length,
    unitLabel: "files",
    weight: progressWeight
  });
  let copied = 0;
  let completedFiles = 0;
  let completedBytes = 0;

  try {
    for (const { rel, src } of sources) {
      const dest = path.join(backupRoot, rel);
      if (dryRun) {
        if (!silent) console.log(`[dry-run] backup ${src} -> ${dest}`);
        copied++;
        continue;
      }
      const tree = trees.find((entry) => entry.src === src).tree;
      await copyRecursiveWithProgress(src, dest, {
        silent, sourceRoot: targetRoot, destRoot: backupRoot,
        onProgress: ({ completedFiles: files, completedBytes: bytes }) => {
          const nextFiles = completedFiles + files;
          const nextBytes = completedBytes + bytes;
          const detail = totalBytes > 0
            ? `${nextFiles}/${totalFiles} files · ${nextBytes}/${totalBytes} bytes`
            : `${nextFiles}/${totalFiles} files`;
          operation?.update({ completedUnits: nextFiles, totalUnits: totalFiles || sources.length, detail });
        }
      });
      completedFiles += tree.files;
      completedBytes += tree.bytes;
      copied++;
    }
    operation?.complete({ detail: dryRun ? "preview" : "completed" });
  } catch (error) {
    operation?.fail({ detail: "failed" });
    throw error;
  }

  if (!silent && !dryRun) {
    progress?.flush?.();
    console.log(`Backup created: ${backupRoot}`);
  }
  return dryRun ? null : backupRoot;
}
