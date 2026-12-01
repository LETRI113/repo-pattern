import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const surfaces = ["rules", "agents", "commands", ".claude/commands", "skills"];

function entriesAt(cache, revision) {
  const git = (args, input) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: cache, input, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const entries = new Map();
  for (const line of git(["ls-tree", "-rz", "--full-tree", revision, "--", ...surfaces]).split("\0").filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)$/s.exec(line);
    if (!match) throw new Error("ECC pinned source contains an unsupported tree entry.");
    entries.set(match[3], { id: match[2], mode: match[1] === "100755" ? 0o755 : 0o644 });
  }
  const ids = [...new Set([...entries.values()].map(entry => entry.id))];
  const types = git(["cat-file", "--batch-check=%(objecttype)"], ids.join("\n") + "\n").trim().split("\n");
  if (!ids.length || types.length !== ids.length || types.some(t => t !== "blob")) throw new Error("ECC cache is missing pinned blob objects.");
  return entries;
}

async function capture(root, stage, relative, entries, label) {
  const file = path.join(root, relative);
  const destination = path.join(stage, relative);
  const stat = await fs.lstat(file);
  if (stat.isSymbolicLink()) throw new Error(`${label} must not contain symlinks: ${relative}`);
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { recursive: true });
    for (const name of await fs.readdir(file)) {
      const child = relative + "/" + name;
      await capture(root, stage, child, entries, relative === "rules" ? `ECC rule pack ${name}` : label);
    }
    return;
  }
  if (!stat.isFile()) throw new Error(`${label} contains unsupported entry: ${relative}`);
  const entry = entries.get(relative);
  if (!entry) throw new Error(`ECC cache contains a file outside the pinned Git tree: ${relative}`);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Expected regular ECC file: ${relative}`);
    const bytes = await handle.readFile();
    const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (id !== entry.id) throw new Error(`ECC cache bytes differ from the pinned Git tree: ${relative}`);
    await fs.writeFile(destination, bytes, { flag: "wx", mode: entry.mode });
    entries.delete(relative);
  } finally {
    await handle.close();
  }
}

// Use the very bytes that were hashed for subsequent selection, transforms and promotion.
export async function withVerifiedEccTree(cache, revision, sync) {
  const entries = entriesAt(cache, revision);
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-ecc-source-"));
  try {
    const claude = await fs.lstat(path.join(cache, ".claude")).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (claude && !claude.isDirectory()) throw new Error("ECC .claude source must be a directory.");
    for (const relative of surfaces) {
      const stat = await fs.lstat(path.join(cache, relative)).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (stat) await capture(cache, stage, relative, entries, `ECC ${relative} source`);
    }
    if (entries.size) throw new Error(`ECC cache is missing a pinned source file: ${entries.keys().next().value}`);
    return await sync(stage);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
