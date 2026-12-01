import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRelative, contained, readFileState, statIfPresent } from "../core/fs/index.ts";
import type { SourcePin } from "../core/model.ts";

type Entry = { path: string; mode: string; oid: string };
export type Blob = { path: string; mode: number; bytes: Buffer };
const codec = new TextDecoder("utf-8", { fatal: true });
function git(dir: string, args: string[], input?: string | Buffer, fetch = false) {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: dir, maxBuffer: 256 << 20, timeout: 120_000, input,
    stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: fetch ? "https" : "" },
  });
}
function unpack(dir: string, entries: Entry[]): Blob[] {
  if (!entries.length) return [];
  const ids = entries.map(entry => entry.oid);
  const raw = git(dir, ["cat-file", "--batch"], ids.join("\n") + "\n");
  let offset = 0;
  return entries.map(entry => {
    const end = raw.indexOf(10, offset);
    const header = raw.toString("ascii", offset, end).split(" ");
    const size = Number(header[2]);
    if (end < 0 || header[0] !== entry.oid || header[1] !== "blob" || !Number.isSafeInteger(size) || size < 0 || end + size + 1 >= raw.length) {
      throw new Error(`Missing pinned blob for ${entry.path}`);
    }
    const bytes = raw.subarray(end + 1, end + 1 + size);
    const hash = createHash("sha1").update(`blob ${size}\0`).update(bytes).digest("hex");
    if (hash !== entry.oid || raw[end + size + 1] !== 10) throw new Error(`Invalid pinned blob for ${entry.path}`);
    offset = end + size + 2;
    return { path: entry.path, mode: entry.mode === "100755" ? 0o755 : 0o644, bytes };
  });
}

function pinnedCommit(dir: string, revision: string) {
  try { return git(dir, ["rev-parse", "--verify", revision + "^{commit}"]).toString().trim() === revision; }
  catch { return false; }
}

export type Inventory = Map<string, string>;
type InspectTree = (pin: SourcePin, tree: Inventory) => void;

function entriesAt(dir: string, revision: string) {
  const raw = codec.decode(git(dir, ["ls-tree", "-rtz", "--full-tree", revision]));
  return raw.split("\0").filter(Boolean).map(line => {
    const tab = line.indexOf("\t");
    const [mode, type, oid] = line.slice(0, tab).split(" ");
    return { path: line.slice(tab + 1), mode, type, oid };
  });
}

function inventory(entries: ReturnType<typeof entriesAt>): Inventory {
  return new Map(entries.filter(entry => entry.type !== "tree").map(entry => [entry.path, entry.mode + " " + entry.oid]));
}

function readSelected(dir: string, pin: SourcePin, select: (file: string) => boolean,
  compact?: (pack: Buffer) => void, inspect?: InspectTree) {
  const revision = pin.revision;
  const all = entriesAt(dir, revision);
  if (inspect) inspect(pin, inventory(all));
  const objects = new Set([revision]);
  const entries: Entry[] = [];
  for (const entry of all) {
    if (entry.type === "tree") { if (compact) objects.add(entry.oid); continue; }
    if (!select(entry.path)) continue;
    checkRelative(entry.path);
    if (entry.type !== "blob" || !["100755", "100644"].includes(entry.mode)) throw new Error(`Expected a regular pinned file: ${entry.path}`);
    entries.push(entry);
  }
  const blobs = unpack(dir, entries);
  if (compact) {
    // Every subtree is present so Git can discover the entire committed inventory next time.
    // Only the selected blobs are needed to verify their content against that inventory.
    objects.add(git(dir, ["rev-parse", revision + "^{tree}"]).toString().trim());
    for (const entry of entries) objects.add(entry.oid);
    compact(git(dir, ["pack-objects", "--stdout"], [...objects].join("\n") + "\n"));
  }
  return blobs;
}

type PinnedRead<T> = (dir: string, saved: boolean, projection: boolean) => T;

function archivePath(pin: SourcePin) {
  const id = createHash("sha256").update(pin.source).digest("hex");
  return ".repo-pattern/cache/git/" + id + "/" + pin.revision + ".pack";
}

async function withPinnedTree<T>(root: string, cacheRel: string, pin: SourcePin, offline: boolean,
  read: PinnedRead<T>, projectionPath?: string): Promise<T> {
  if (!/^[0-9a-f]{40}$/.test(pin.revision)) throw new Error("Expected immutable Git revision");
  const cache = await contained(root, cacheRel);
  const local = await statIfPresent(cache);
  if (local) {
    if (!local.isDirectory()) throw new Error(`Invalid ${pin.name} cache directory`);
    const remote = git(cache, ["config", "--local", "--get", "remote.origin.url"]).toString().trim();
    if (remote !== pin.source) throw new Error(`Unexpected ${pin.name} cache origin`);
    if (pinnedCommit(cache, pin.revision)) return read(cache, true, true);
  }
  const projection = projectionPath && await readFileState(root, projectionPath);
  const saved = projection || await readFileState(root, archivePath(pin));
  if (!saved && offline) throw new Error(`Offline ${pin.name} cache missing for ${pin.revision}`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-source-"));
  try {
    git(dir, ["init", "--bare", "--quiet"]);
    if (saved) git(dir, ["index-pack", "--stdin"], saved.bytes);
    else git(dir, ["-c", "fetch.fsckObjects=true", "fetch", "--depth=1", "--no-tags", pin.source, pin.revision], undefined, true);
    if (!pinnedCommit(dir, pin.revision)) throw new Error(`Missing pinned commit for ${pin.name}`);
    return read(dir, Boolean(saved), Boolean(projection));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

export function readPackTree(root: string, cacheRel: string, pin: SourcePin,
  select: (file: string) => boolean, offline: boolean, remember?: (path: string, bytes: Buffer) => void,
  selection?: string, inspect?: InspectTree): Promise<Blob[]> {
  const archive = archivePath(pin);
  const compact = selection && archive + "." + createHash("sha256").update(selection).digest("hex") + ".pack";
  return withPinnedTree(root, cacheRel, pin, offline, (dir, saved, projection) => {
    const rememberSelection = compact && remember && !projection ? (pack: Buffer) => remember(compact, pack) : undefined;
    const blobs = readSelected(dir, pin, select, rememberSelection, inspect);
    if (!saved && remember) remember(archive, git(dir, ["pack-objects", "--stdout", "--revs"], pin.revision + "\n"));
    return blobs;
  }, compact);
}

export async function pinnedInventory(root: string, cacheRel: string, pin: SourcePin, offline: boolean) {
  if (!/^[a-f0-9]{40}$/.test(pin.revision)) throw new Error("Expected immutable Git revision");
  // A compact pack has every tree and may omit unselected blobs. A tree diff needs no blob payloads.
  const archive = archivePath(pin);
  const folder = path.posix.dirname(archive);
  const directory = await contained(root, folder);
  const stat = await statIfPresent(directory);
  if (stat && !stat.isDirectory()) throw new Error("Invalid pinned pack directory");
  const prefix = pin.revision + ".pack.";
  const files = stat ? await fs.readdir(directory) : [];
  const projection = files.sort().find(name => name.startsWith(prefix) && /^[a-f0-9]{64}\.pack$/.test(name.slice(prefix.length)));
  return withPinnedTree(root, cacheRel, pin, offline, dir => inventory(entriesAt(dir, pin.revision)),
    projection ? folder + "/" + projection : undefined);
}
