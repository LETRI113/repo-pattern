import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { atomicFile, openRegular } from "../shared/atomic-file.mjs";

export const COMMIT_MSG_MARKER = "// # repo-pattern: managed commit-msg v1";
export const ORIGINAL_HOOK_MARKER = "# repo-pattern: original commit-msg v1";

function git(target, args) {
  try {
    return execFileSync("git", args, { cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return null;
  }
}

async function realOrParent(file) {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(await realOrParent(parent), path.basename(file));
  }
}

async function rejectSymlink(file, label, { missingOk = true } = {}) {
  try {
    const details = await fs.lstat(file);
    if (details.isSymbolicLink()) throw new Error(`${label} must not be a symlink.`);
    return details;
  } catch (error) {
    if (error.code === "ENOENT" && missingOk) return null;
    throw error;
  }
}

function fingerprint(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function managedBackup(bytes) {
  const suffix = Buffer.from(`\n${ORIGINAL_HOOK_MARKER}\n`);
  if (!bytes.subarray(bytes.length - suffix.length).equals(suffix)) return null;
  return bytes.subarray(0, bytes.length - suffix.length);
}

const ORIGINAL_HASH_PLACEHOLDER = "__REPO_PATTERN_ORIGINAL_SHA256__";

function expectedWrapperBytes(template, original, worktreeLock = false) {
  const source = template.toString();
  if (!source.includes(ORIGINAL_HASH_PLACEHOLDER)) throw new Error("Managed commit-msg wrapper template has no original-hook fingerprint placeholder.");
  const configured = worktreeLock ? source.replace("const USE_WORKTREE_LOCK = false;", "const USE_WORKTREE_LOCK = true;") : source;
  return Buffer.from(configured.replaceAll(ORIGINAL_HASH_PLACEHOLDER, fingerprint(original)));
}

async function writeExclusive(file, bytes, mode) {
  const handle = await fs.open(file, "wx", mode);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

async function stage(file, bytes, mode) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.repo-pattern-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await writeExclusive(temporary, bytes, mode);
  return temporary;
}

// Match prior distributed wrappers exactly after substituting the recorded digest.
const previousTemplates = new Set([
  "6623faca9d5f1175456cd5cf9a6dcfa5cbd73ac5a0737e1c7b2283bbf7046840",
  "347c93ba95b3556bdde6b0c5134a62262245893bc73a9c9ea4ee4d947e490af2",
  "88d18af29bfb0e5b49f92d2f8899823043c09b6bae306d8cd6827102777dcdb6",
  "b0cac8b69e008c7e897e5e291ae02c4bbb478ec3848e07d11f89e434eabfb108",
]);

function knownWrapper(bytes, template, original) {
  if (!bytes || !original) return false;
  if ([false, true].some(policy => bytes.equals(expectedWrapperBytes(template, original, policy)))) return true;
  const digest = fingerprint(original);
  const previous = bytes.toString().replace(digest, ORIGINAL_HASH_PLACEHOLDER).replaceAll("\r\n", "\n");
  return bytes.includes(Buffer.from(digest)) && previousTemplates.has(fingerprint(previous));
}

function fileId(stat) {
  return stat && `${stat.dev}:${stat.ino}`;
}

async function readRemovalReceipt(file) {
  const handle = await openRegular(file);
  try {
    const bytes = await handle.readFile("utf8");
    const record = JSON.parse(bytes);
    if (JSON.stringify(record) === bytes && Object.keys(record ?? {}).length === 5 &&
        record?.operation === "repo-pattern remove commit-msg v1" &&
        /^[0-9a-f]{64}$/.test(record.digest) && Number.isInteger(record.mode) &&
        record.mode >= 0 && record.mode <= 0o7777 &&
        /^\d+:\d+$/.test(record.wrapper) && /^\d+:\d+$/.test(record.backup)) return record;
    return null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally { await handle.close(); }
}

async function unchanged(file, id, bytes, mode) {
  const handle = await openRegular(file);
  try {
    const stat = await handle.stat();
    return fileId(stat) === id && (stat.mode & 0o7777) === mode && bytes.equals(await handle.readFile());
  } finally { await handle.close(); }
}

/** @returns {Promise<{status: string, hooksDir: string, reason?: string}>} */
async function removeHook({ hooksDir, wrapper, backup, receipt, pending, existing, existingBackup,
  currentWrapper, currentBackup, original, wrapperTemplate, fsOps, dryRun }) {
  const conflict = { status: "conflict", hooksDir, reason: "The installed hook, backup or pending removal record changed" };
  const managed = knownWrapper(currentWrapper, wrapperTemplate, original);
  if (!pending && !existing && !existingBackup) return { status: "absent", hooksDir };
  if (!pending && !managed) return conflict;
  const record = pending ? await readRemovalReceipt(receipt) : {
    operation: "repo-pattern remove commit-msg v1", digest: fingerprint(original), mode: existingBackup.mode & 0o7777,
    backup: fileId(existingBackup), wrapper: fileId(existing),
  };
  if (!record) return conflict;
  if (existingBackup && (!original || record.backup !== fileId(existingBackup) ||
      record.mode !== (existingBackup.mode & 0o7777) || record.digest !== fingerprint(original))) return conflict;
  const restored = existing
    ? currentWrapper.length > 0 && record.digest === fingerprint(currentWrapper) && record.mode === (existing.mode & 0o7777)
    : record.digest === fingerprint(Buffer.alloc(0));
  if (!restored && (!managed || record.wrapper !== fileId(existing))) return conflict;
  if (dryRun) return { status: "dry-run", hooksDir };
  const recordBytes = Buffer.from(JSON.stringify(record));
  if (!pending && !await atomicFile(receipt, recordBytes, { exclusive: true, mode: 0o600 })) return conflict;
  const recordStat = pending ?? await fs.lstat(receipt);
  if (!restored) {
    if (!await unchanged(wrapper, record.wrapper, currentWrapper, existing.mode & 0o7777)) return conflict;
    if (original.length) {
      const staged = await stage(wrapper, original, record.mode);
      try { await fsOps.rename(staged, wrapper); }
      finally { await fsOps.rm(staged, { force: true }); }
    } else await fsOps.unlink(wrapper);
  }
  if (existingBackup) {
    if (!await unchanged(backup, record.backup, currentBackup, record.mode)) return conflict;
    await fsOps.unlink(backup);
  }
  if (!await unchanged(receipt, fileId(recordStat), recordBytes, recordStat.mode & 0o7777)) return conflict;
  await fsOps.unlink(receipt);
  return { status: "removed", hooksDir };
}

export async function resolveEffectiveHooks({ target, gitRunner = git, realpath = realOrParent } = {}) {
  const topLevel = gitRunner(target, ["rev-parse", "--show-toplevel"]);
  const hooksPath = gitRunner(target, ["rev-parse", "--git-path", "hooks"]);
  const commonDir = gitRunner(target, ["rev-parse", "--git-common-dir"]);
  if (!topLevel || !hooksPath || !commonDir) return { status: "skipped", reason: "target is not a Git worktree" };

  const root = path.resolve(topLevel);
  const common = path.resolve(target, commonDir);
  const hooks = path.resolve(target, hooksPath);
  const resolvedHooks = await realpath(hooks);
  const resolvedCommon = await fs.realpath(common);
  if (gitRunner(target, ["config", "--get", "core.hooksPath"]) !== null || resolvedHooks !== path.join(resolvedCommon, "hooks")) {
    return { status: "conflict", hooksDir: hooks, reason: `Custom Git hooks path ${hooks} requires integration through its hook manager` };
  }
  return { status: "ready", target: root, commonDir: resolvedCommon, hooksDir: hooks, resolvedHooksDir: resolvedHooks };
}

/** @param {{ target?: string, sourceRoot?: string, dryRun?: boolean, worktreeLock?: boolean,
 * remove?: boolean, resolveHooks?: typeof resolveEffectiveHooks, fsOps?: typeof fs }} options */
export async function installCommitMsgHook({ target, sourceRoot, dryRun = false, worktreeLock = false, remove = false, resolveHooks = resolveEffectiveHooks, fsOps = fs } = {}) {
  const resolved = await resolveHooks({ target });
  if (resolved.status !== "ready") return resolved;
  const hooksDir = resolved.hooksDir;
  await rejectSymlink(hooksDir, "effective hooks directory");
  const wrapper = path.join(hooksDir, "commit-msg");
  const backup = path.join(hooksDir, "commit-msg.repo-pattern-original");
  const existing = await rejectSymlink(wrapper, "commit-msg hook");
  const existingBackup = await rejectSymlink(backup, "managed commit-msg backup");
  const wrapperTemplate = await fsOps.readFile(path.join(sourceRoot, ".claude.example", "hooks", "clean-commit-attribution.cjs"));

  if (existing && !existing.isFile()) return { status: "conflict", reason: "commit-msg hook is not a regular file" };
  if (existingBackup && !existingBackup.isFile()) return { status: "conflict", reason: "managed commit-msg backup is not a regular file" };
  const currentWrapper = existing ? await fs.readFile(wrapper) : null;
  const currentBackup = existingBackup ? await fs.readFile(backup) : null;
  const original = currentBackup && managedBackup(currentBackup);
  const expectedWrapper = original && expectedWrapperBytes(wrapperTemplate, original, worktreeLock);
  const receipt = path.join(hooksDir, "commit-msg.repo-pattern-removing");
  const pending = await rejectSymlink(receipt, "commit-msg removal record");
  if (pending && (!remove || !pending.isFile())) {
    return { status: "conflict", hooksDir, reason: "Inspect the pending commit-msg removal record and retry remove-git-hook" };
  }
  if (remove) return removeHook({ hooksDir, wrapper, backup, receipt, pending, existing, existingBackup,
    currentWrapper, currentBackup, original, wrapperTemplate, fsOps, dryRun });

  if (existingBackup && currentWrapper?.includes(Buffer.from(COMMIT_MSG_MARKER)) && original) {
    if (currentWrapper.equals(expectedWrapper)) return { status: "managed", hooksDir, wrapper, backup };
    if (!knownWrapper(currentWrapper, wrapperTemplate, original)) {
      return { status: "conflict", hooksDir, reason: "managed commit-msg wrapper or backup was modified after installation" };
    }
    if (dryRun) return { status: "dry-run", hooksDir, wouldInstall: true };
    const temporary = await stage(wrapper, expectedWrapper, 0o755);
    try {
      await fsOps.rename(temporary, wrapper);
    } finally {
      await fsOps.rm(temporary, { force: true });
    }
    return { status: "updated", hooksDir, wrapper, backup };
  }
  if (existing && !currentWrapper.includes(Buffer.from(COMMIT_MSG_MARKER))) {
    if (!existing.isFile()) return { status: "conflict", reason: "commit-msg hook is not a regular file" };
    if (worktreeLock && !currentWrapper.length) return { status: "conflict", hooksDir, reason: "An empty existing hook requires manual integration" };
    if ((existing.mode & 0o111) === 0) return { status: "conflict", reason: "existing commit-msg hook is not executable" };
    if (existingBackup) return { status: "conflict", reason: "unknown commit-msg backup exists" };
  }
  if (existing && currentWrapper.includes(Buffer.from(COMMIT_MSG_MARKER)) && !existingBackup) {
    return { status: "conflict", reason: "managed commit-msg wrapper is missing its backup" };
  }
  if (existingBackup) return { status: "conflict", hooksDir, reason: "unknown or incomplete managed commit-msg backup exists" };
  if (dryRun) return { status: "dry-run", hooksDir, wouldInstall: true };

  const originalForInstall = currentWrapper ?? Buffer.alloc(0);
  const backupBytes = Buffer.concat([originalForInstall, Buffer.from(`\n${ORIGINAL_HOOK_MARKER}\n`)]);
  const mode = existing ? existing.mode & 0o7777 : 0o755;
  await fs.mkdir(hooksDir, { recursive: true });
  let backupTemp;
  let wrapperTemp;
  let backupCreated = false;
  try {
    wrapperTemp = await stage(wrapper, expectedWrapperBytes(wrapperTemplate, originalForInstall, worktreeLock), 0o755);
    backupTemp = await stage(backup, backupBytes, mode);
    await fsOps.link(backupTemp, backup);
    backupCreated = true;
    if (existing) await fsOps.rename(wrapperTemp, wrapper);
    else await fsOps.link(wrapperTemp, wrapper);
  } catch (error) {
    if (backupCreated) await fsOps.rm(backup, { force: true });
    throw new Error(`Cannot install commit-msg hook: ${error.message}`);
  } finally {
    if (backupTemp) await fsOps.rm(backupTemp, { force: true });
    if (wrapperTemp) await fsOps.rm(wrapperTemp, { force: true });
  }
  return { status: "installed", hooksDir, wrapper, backup, ...(existing ? { originalMode: mode } : {}) };
}
