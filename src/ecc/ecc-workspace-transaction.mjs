import fs from "node:fs/promises";
import path from "node:path";

export async function lstatIfPresent(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function assertDirectory(directory) {
  const stat = await lstatIfPresent(directory);
  if (stat?.isSymbolicLink()) throw new Error(`${directory} must not be a symlink.`);
  if (stat && !stat.isDirectory()) throw new Error(`${directory} must be a directory.`);
}

export async function assertWorkspaceParents(target) {
  for (const relative of ["", ".repo-pattern", ".repo-pattern/cache", ".repo-pattern/cache/ECC", ".repo-pattern/backups", ".claude", ".claude/rules"]) {
    await assertDirectory(path.join(target, relative));
  }
}

export async function assertRegularFile(file) {
  const stat = await lstatIfPresent(file);
  if (stat && !stat.isFile()) throw new Error(`Transaction metadata must be a regular file: ${file}`);
  return stat;
}

// Store backups and staged files on the target filesystem. Each successful
// rename immediately registers its inverse, including a partially moved skill.
export async function withWorkspaceTransaction(target, operations, silent, run) {
  const directory = await fs.mkdtemp(path.join(target, ".ecc-transaction-"));
  const undo = [];
  let sequence = 0;
  let retained = false;
  async function ensureParent(parent) {
    if (await lstatIfPresent(parent)) return;
    await ensureParent(path.dirname(parent));
    await fs.mkdir(parent);
    undo.push(() => fs.rmdir(parent));
  }
  async function move(from, to) {
    await (operations.rename || fs.rename)(from, to);
    undo.push(async () => {
      if (await lstatIfPresent(from)) throw new Error(`Recovery conflict at ${from}`);
      await (operations.rollbackRename || fs.rename)(to, from);
    });
  }
  async function replace(destination, stage = null, validate) {
    await validate?.(destination);
    const record = await operations.beforeReplace?.(destination, stage);
    const start = undo.length;
    if (await lstatIfPresent(destination)) {
      const backup = path.join(directory, `backup-${++sequence}`);
      await move(destination, backup);
      await validate?.(backup);
    }
    if (stage) {
      await ensureParent(path.dirname(destination));
      if (validate) {
        // A newly created project agent may appear between planning and publication.
        await validate(stage, true);
        await (operations.link || fs.link)(stage, destination);
        undo.push(async () => {
          const [source, current] = await Promise.all([fs.lstat(stage), fs.lstat(destination)]);
          if (source.dev !== current.dev || source.ino !== current.ino) throw new Error(`Recovery conflict at ${destination}`);
          await validate(destination, true);
          await fs.unlink(destination);
        });
      } else await move(stage, destination);
    }
    if (record) {
      // Provision owns the completed change and can undo individual children.
      // A whole-directory rename here would discard intervening command edits.
      record();
      undo.length = start;
    }
  }
  try {
    return await run({ directory, replace });
  } catch (cause) {
    const failures = [];
    for (const inverse of undo.reverse()) {
      try {
        await inverse();
      } catch (error) {
        failures.push(error.message);
      }
    }
    if (failures.length) {
      retained = true;
      throw new Error(`${cause.message}. ECC rollback failed: ${failures.join(", ")}. Recovery directory: ${directory}`, { cause });
    }
    throw cause;
  } finally {
    if (!retained) {
      try {
        await (operations.removeBackup || fs.rm)(directory, { recursive: true, force: true });
      } catch (error) {
        if (!silent) console.warn(`WARN: ECC synchronization backup cleanup failed: ${directory}: ${error.message}`);
      }
    }
  }
}
