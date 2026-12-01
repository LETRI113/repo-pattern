import { gitLf, gitTextAtDigest, matchesTextCheckout } from "./git-text.ts";
import { lockPath, hash, jsonBytes, type Claim, type DesiredFile, type Ledger } from "./model.ts";
import { mergeContribution } from "./contributions.ts";
import { checkRelative, type FileState } from "./fs/index.ts";
import type { Choice } from "./conflict-review.ts";
import type { Write } from "./transaction/index.ts";

export interface Step { path: string; action: "create"|"update"|"delete"|"skip"|"conflict"|"restore"; reason?: string }
export interface Plan { steps: Step[]; writes: Write[]; ledger: Ledger }
const backupRoot = ".repo-pattern/state/backups/";
export const backupPath = (digest: string) => backupRoot + digest;

const npmLockFile = /^\.repo-pattern\/npm\/[a-z0-9][a-z0-9_-]*\/package-lock\.json$/;

export function checkArtifact(path: string) {
  checkRelative(path);
  if (!npmLockFile.test(path) &&
      !/^(?:AGENTS\.md|CLAUDE\.md|\.mcp\.json|\.(?:claude|agents|codex)\/.+)$/.test(path)) {
    throw new Error("Unexpected managed artifact path: " + path);
  }
}

type Policy = "fail" | "backup" | ReadonlyMap<string, Choice>;
type Disk = ReadonlyMap<string, FileState | null>;
type Content = { bytes: Uint8Array | null; contribution?: string; unowned?: boolean };
type Artifact = { path: string; want?: DesiredFile; old?: Claim; state: FileState | null };

// Git records whether the owner can execute a file. Private read/write permissions stay local.
function executableChanged(state: FileState, want?: DesiredFile) {
  return process.platform !== "win32" && want?.mode !== undefined && ((state.mode ^ want.mode) & 0o100) !== 0;
}

function compareArtifact({path, want, old, state}: Artifact): Content | { skip: string } {
  const format = want?.format ?? old?.format ?? "file";
  if (!want && old?.backup && (!state || (format !== "file" && mergeContribution(state.bytes, { ...old, created: true }, undefined, path).bytes))) {
    throw new Error("Restoring the original backup would replace subsequent user changes");
  }
  if (old && want && (old.owner !== want.owner || old.format !== format)) throw new Error("Owner or format changed");
  if (format === "file") {
    const matches = (digest: string) => state && (digest === state.hash ||
      (npmLockFile.test(path) && gitTextAtDigest(state.bytes, digest) !== undefined));
    const desiredMatches = want && matches(hash(want.bytes));
    if (!old && state && desiredMatches) {
      if (executableChanged(state, want)) throw new Error("Existing unowned file has a different executable mode");
      return {skip: "Matching unowned input"};
    }
    const checkoutText = want?.allowCheckoutEol || /\.md$|^\.codex\/agents\/[^/]+\.toml$/.test(path);
    if (!old && state && want && checkoutText && !want.machineLocal && !((state.mode | (want.mode ?? 0)) & 0o111) &&
        matchesTextCheckout(want.bytes, state.bytes)) {
      return {skip: "Matching unowned text file"};
    }
    if (state && (!old || !matches(old.sha256))) throw new Error(old ? "Managed file changed" : "Existing unowned file");
    if (old && !state && want) throw new Error("Managed file is missing");
    return {bytes: state && desiredMatches ? state.bytes : want?.bytes ?? null};
  }
  // A clean clone can contain an already-rendered shared block without a private ledger.
  if (!old && state && want && format === "block") {
    // Compare the LF projection only to recognize a clean checkout. Keep the
    // original bytes and leave the matching block unowned.
    const canonical = {...want, bytes:gitLf(Buffer.from(want.bytes))};
    const generated = mergeContribution(null, undefined, canonical);
    const current = gitLf(state.bytes);
    if (generated.contribution && current.includes(generated.contribution)) {
      const probe = {owner: want.owner, host: want.host, format, sha256: state.hash,
        created: false, contribution: generated.contribution};
      if (mergeContribution(current, probe, canonical).bytes?.equals(current)) {
        return {skip: "Matching unowned shared input"};
      }
    }
  }
  const merged = mergeContribution(state?.bytes ?? null, old, want, path);
  if (!merged.contribution && !old && (!merged.bytes || hash(merged.bytes) === state?.hash)) {
    return {skip: "Existing shared content satisfies request"};
  }
  return merged;
}

function saveBackup(state: FileState, disk: Disk, writes: Write[]) {
  const path = backupPath(state.hash);
  const existing = disk.get(path);
  if (existing && existing.hash !== state.hash) throw new Error("Existing backup failed integrity check");
  if (!existing && !writes.some(w => w.path === path)) writes.push({path, before: null, bytes: state.bytes, mode: 0o600});
  return state.hash;
}

function recordArtifact(plan: Plan, disk: Disk, {path, want, old, state}: Artifact, content: Content, backup?: string) {
  let { bytes } = content;
  const before = state?.hash ?? null;
  const format = want?.format ?? old?.format ?? "file";
  const userMode = state && (!old?.created || format !== "file") ? state.mode : undefined;
  let mode = userMode ?? want?.mode ?? state?.mode ?? 0o600;
  if (state && format === "file" && want?.mode !== undefined && executableChanged(state, want)) mode = want.mode;
  let action: Step["action"] = "skip";
  if (!want && old?.backup) {
    const prior = disk.get(backupPath(old.backup));
    if (!prior || prior.hash !== old.backup) throw new Error("Original backup is missing or corrupt: " + path);
    bytes = prior.bytes;
    mode = old.mode ?? prior.mode;
    action = "restore";
  }
  const after = bytes ? hash(bytes) : null;
  if (want && after && (!content.unowned || backup)) {
    plan.ledger.files[path] = {
      owner: want.owner, host: want.host, format: want.format ?? "file",
      created: old?.created ?? !state, sha256: after,
      ...(content.contribution ? {contribution: content.contribution} : {}),
      ...(backup ? {backup, mode: old?.mode ?? state?.mode} : {})
    };
  }
  if (after !== before || (process.platform !== "win32" && state && bytes && mode !== state.mode)) {
    if (action !== "restore") action = !bytes ? "delete" : state ? "update" : "create";
    plan.writes.push({path, before, bytes, mode});
  }
  plan.steps.push({path, action});
}

function planArtifact(plan: Plan, artifact: Artifact, disk: Disk, policy: Policy) {
  const {path, want, old, state} = artifact;
  checkArtifact(path);
  let content: Content;
  let backup = old?.backup;
  try {
    const comparison = compareArtifact(artifact);
    if ("skip" in comparison) {
      plan.steps.push({path, action: "skip", reason: comparison.skip});
      return;
    }
    content = comparison;
  } catch (error) {
    const decision = typeof policy === "string" ? policy : policy.get(path) ?? "fail";
    if (decision !== "backup") {
      if (old) plan.ledger.files[path] = old;
      const reason = decision === "keep" ? "Kept current file by request" : error instanceof Error ? error.message : String(error);
      plan.steps.push({path, action: decision === "keep" ? "skip" : "conflict", reason});
      return;
    }
    if (state) {
      const saved = saveBackup(state, disk, plan.writes);
      backup ??= saved;
    }
    content = want?.format && want.format !== "file" ? mergeContribution(null, undefined, want) : {bytes: want?.bytes ?? null};
  }
  recordArtifact(plan, disk, artifact, content, backup);
}

// Derive the exact ignore entries after ownership and interactive keep decisions are known.
function localIgnoreFile(file: DesiredFile, ledger: Ledger, selfCreated: boolean): DesiredFile | undefined {
  const prefix = file.path.slice(0, file.path.lastIndexOf("/") + 1);
  const owned = file.ignoreLocalFiles!.filter(path => ledger.files[path]?.owner === file.owner);
  if (!owned.length) return undefined;
  if (selfCreated) owned.push(file.path);
  const patterns = owned.sort().map(path => {
    if (!path.startsWith(prefix)) throw new Error("Private output is outside its Git ignore directory");
    return "/" + path.slice(prefix.length).replace(/[\[\]]/g, "\\$&");
  });
  return { ...file, bytes: Buffer.from(patterns.join("\n")) };
}

export function planWorkspace(desired: DesiredFile[], previous: Ledger, disk: Disk, policy: Policy = "fail"): Plan {
  const plan: Plan = {steps: [], writes: [], ledger: {schemaVersion: 2, files: Object.create(null)}};
  const wanted = new Map(desired.map(file => [file.path, file]));
  if (wanted.size !== desired.length) throw new Error("Two providers selected the same output path");
  const paths = [...new Set([...wanted.keys(), ...Object.keys(previous.files)])].sort();
  paths.sort((a,b) => Number(!!wanted.get(a)?.ignoreLocalFiles) - Number(!!wanted.get(b)?.ignoreLocalFiles));
  if (new Set(paths.map(p => p.toLowerCase())).size !== paths.length) throw new Error("Case-insensitive output collision");
  for (const path of paths) {
    const input = wanted.get(path);
    const old = previous.files[path];
    const state = disk.get(path) ?? null;
    const want = input?.ignoreLocalFiles ? localIgnoreFile(input, plan.ledger, old?.created ?? !state) : input;
    if (!want && !old) continue;
    planArtifact(plan, {path, want, old, state}, disk, policy);
  }
  return plan;
}

export function recordJson(writes: Write[], path: string, state: FileState | null, value: unknown) {
  const bytes = jsonBytes(value);
  if (path === lockPath && state && gitLf(state.bytes).equals(bytes)) return;
  if (hash(bytes) !== state?.hash) writes.push({ path, before: state?.hash ?? null, bytes, mode: 0o600 });
}
