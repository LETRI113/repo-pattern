import type { DirectoryBuilder } from "./directories.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { checkRelative, durableFile, readFileState, sha256, syncDirectory, type CreatedDirectory } from "../fs/index.ts";
import { transactions } from "./lock.ts";

export interface Write {
  path: string;
  before: string | null;
  bytes: Uint8Array | null;
  mode?: number;
}
export interface Entry {
  tree?: {dev:string; ino:string};
  originalTree?: {dev:string; ino:string};
  path: string;
  before: string | null;
  after: string | null;
  oldMode: number | null;
  mode: number | null;
}
export interface Plan {
  version: 2;
  entries: Entry[];
  infrastructure: CreatedDirectory[];
}
export type Point = "prepared" | "reserved" | "intent" | "parent-created" | "parents" | "captured" | "promoted" | "done" | "committed" | "undo" | "restored";
export interface TransactionOptions {
  directories?: readonly DirectoryBuilder[];
  inputs?: ReadonlyMap<string, {hash: string; mode: number} | null>;
  onStep?: (step: Point, index: number) => void | Promise<void>;
}
export class TransactionConflict extends Error {
  readonly code = "CONFLICT";
}

export function checkTarget(rel: string): void {
  checkRelative(rel);
  const p = rel.toLowerCase();
  if (p === transactions || p.startsWith(transactions + "/") || transactions.startsWith(p + "/")) {
    throw new Error(`Reserved transaction path: ${rel}`);
  }
}

export function distinctPaths(paths: string[]): void {
  const unique = new Set<string>();
  for (const rel of paths) {
    checkTarget(rel);
    const key = rel.toLowerCase();
    if (unique.has(key)) throw new Error(`Duplicate transaction path: ${rel}`);
    unique.add(key);
  }
  for (const key of unique) {
    for (let dir = path.posix.dirname(key); dir !== "."; dir = path.posix.dirname(dir)) {
      if (unique.has(dir)) throw new Error(`Overlapping transaction paths: ${dir}`);
    }
  }
}

export const validHash = (value: unknown) => value === null || typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const validMode = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 0o777;
const validTree = (value?: Entry["tree"]) => value && [value.dev, value.ino].every(n => typeof n === "string" && /^\d+$/.test(n));

export async function append(dir: string, record: object): Promise<void> {
  const journal = path.join(dir, "journal.jsonl");
  const handle = await fs.open(journal, "a", 0o600);
  try { await handle.writeFile(JSON.stringify(record) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
}

function isDirectoryRecord(item: unknown): item is CreatedDirectory {
  if (!item || typeof item !== "object") return false;
  const record = item as CreatedDirectory;
  return typeof record.path === "string" && [record.dev, record.ino, record.birthtimeNs].every(n => typeof n === "string" && /^\d+$/.test(n));
}

function checkInfrastructure(directories: unknown): CreatedDirectory[] {
  if (!Array.isArray(directories)) throw new Error("Invalid transaction infrastructure record");
  const paths = [".repo-pattern", ".repo-pattern/state", transactions];
  if (directories.every(d => typeof d === "string" && paths.includes(d))) return []; // Legacy paths cannot prove ownership.
  if (!directories.every(d => isDirectoryRecord(d) && paths.includes(d.path))) throw new Error("Invalid transaction infrastructure record");
  return directories;
}

export async function preparationDirectories(dir: string) {
  const file = await readFileState(dir, "infrastructure.json");
  return file ? checkInfrastructure(JSON.parse(file.bytes.toString())) : [];
}

function parsePlan(line: string): Plan {
  const plan = JSON.parse(line);
  if (!plan || ![1, 2].includes(plan.version) || !Array.isArray(plan.entries)) throw new Error("Invalid transaction journal");
  const entries: Entry[] = plan.entries;
  distinctPaths(entries.map(e => e.path));
  for (const e of entries) {
    if (e.originalTree !== undefined && (!e.tree || !validTree(e.originalTree))) throw new Error("Invalid original directory entry");
    if (e.tree !== undefined && (!validTree(e.tree) || (e.before === null) !== (e.originalTree === undefined) ||
        e.after === null)) throw new Error("Invalid directory publication entry");
    if (!validHash(e.before) || !validHash(e.after) || !(e.before === null ? e.oldMode === null : validMode(e.oldMode)) ||
        !(e.after === null ? e.mode === null : validMode(e.mode))) throw new Error("Invalid transaction entry");
  }
  if (plan.version === 1 && (!Array.isArray(plan.dirs) || plan.dirs.some((dir: string) => {
    checkRelative(dir); return !entries.some(e => e.path.startsWith(dir + "/"));
  }))) throw new Error("Invalid transaction directory record");
  return { version: 2, entries, infrastructure: checkInfrastructure(plan.infrastructure) };
}

// If mkdir succeeded just before a crash, a missing or partial identity record
// leaves the empty parent in place. Its current owner cannot be established.
export async function loadJournal(dir: string) {
  const file = await readFileState(dir, "journal.jsonl");
  const lines = (file?.bytes.toString("utf8") ?? "").split("\n");
  lines.pop();
  if (!lines.length) return null;
  const plan = parsePlan(lines.shift()!);
  const created: CreatedDirectory[] = [];
  let started = 0, done = 0, committed = false;
  for (const line of lines) {
    const record = JSON.parse(line);
    if (committed) throw new Error("Records follow transaction commit");
    if (record.event === "intent" && started === done && record.index === started && started < plan.entries.length) started++;
    else if (record.event === "parent" && started > done && record.index === done && isDirectoryRecord(record.directory) &&
        plan.entries[done]!.path.startsWith(record.directory.path + "/")) {
      checkRelative(record.directory.path);
      created.push(record.directory);
    }
    else if (record.event === "done" && started > done && record.index === done) done++;
    else if (record.event === "committed" && done === plan.entries.length) committed = true;
    else throw new Error("Invalid transaction journal sequence");
  }
  return { plan, started, done, committed, created };
}

export async function prepareEntry(root: string, dir: string, write: Write, i: number, expectedMode?: number): Promise<Entry> {
  const current = await readFileState(root, write.path);
  if ((current?.hash ?? null) !== write.before || (expectedMode !== undefined && current?.mode !== expectedMode)) throw new TransactionConflict(`File changed since planning: ${write.path}`);
  const mode = write.mode ?? current?.mode ?? 0o600;
  if (current) await durableFile(path.join(dir, "before-" + i), current.bytes, 0o600);
  if (write.bytes !== null) await durableFile(path.join(dir, "after-" + i), write.bytes, mode);
  return { path: write.path, before: write.before, oldMode: current?.mode ?? null,
    after: write.bytes === null ? null : sha256(write.bytes), mode: write.bytes === null ? null : mode };
}

export async function finishDirectory(dir: string): Promise<void> {
  // Rename before recursive cleanup so a crash during cleanup cannot erase
  // a commit marker while leaving what looks like an uncommitted transaction.
  const garbage = path.join(path.dirname(dir), "finished-" + path.basename(dir));
  await fs.rename(dir, garbage);
  await syncDirectory(path.dirname(dir));
  await fs.rm(garbage, { recursive: true });
  await syncDirectory(path.dirname(dir));
}
