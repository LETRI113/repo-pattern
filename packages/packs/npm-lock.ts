import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import { checkRelative, readFileState } from "../core/fs/index.ts";
import { gitLf, gitTextAtDigest } from "../core/git-text.ts";
import { hash, jsonBytes, LockSchema, lockPath } from "../core/model.ts";

const exec = promisify(execFile);
const packageName = "(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*";
const exactVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;
const installedPath = new RegExp("^(?:node_modules/" + packageName + ")(?:/node_modules/" + packageName + ")*$");
const entrySchema = z.object({
  version: z.string().optional(), resolved: z.string().optional(), integrity: z.string().optional(),
  dependencies: z.record(z.string(),z.string()).optional(), bin: z.record(z.string(),z.string()).optional(),
  link: z.boolean().optional(), inBundle: z.boolean().optional(),
});
const lockSchema = z.object({ lockfileVersion: z.literal(3), packages: z.record(z.string(), entrySchema) });
export interface NpmChanges {
  pack: string; from: string; to: string;
  dependencies: {path: string; change: "added" | "modified" | "deleted"; from: string | null; to: string | null}[];
}
export type NpmRuntime = { name: string; pkg: string; version: string; lock: string; digest: string; binary: string; changes?: NpmChanges };
export const npmLockPath = (name: string) => ".repo-pattern/npm/" + name + "/package-lock.json";
export const runtimePath = (r: NpmRuntime) => ".repo-pattern/runtime/mcp/" + r.name + "/" + r.digest;
export const npmManifest = (name: string, pkg: string, version: string) => ({
  name: "repo-pattern-mcp-" + name, version: "1.0.0", private: true, dependencies: { [pkg]: version },
});

// Use npm's cache and its integrity verification, without loading workspace npmrc,
// lifecycle scripts, caller-supplied npm options or credentials for MCP servers.
export async function runNpm(dir: string, args: string[], offline: boolean) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH","Path","HOME","USERPROFILE","SystemRoot","WINDIR","TEMP","TMP","TMPDIR","LOCALAPPDATA","APPDATA","HTTPS_PROXY","HTTP_PROXY","NO_PROXY","NODE_EXTRA_CA_CERTS"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // npm's POSIX launcher resolves node on PATH. Use the ABI recorded by this
  // CLI even when the caller started its node executable by absolute path.
  if (process.platform !== "win32") env.PATH = [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter);
  const cache = process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE;
  if (cache) env.npm_config_cache = path.resolve(cache);
  const flags = ["--ignore-scripts","--no-audit","--no-fund","--workspaces=false","--lockfile-version=3",
    "--registry=https://registry.npmjs.org/","--logs-max=0","--fetch-retries=0","--userconfig=" + path.join(dir,"empty-user.npmrc"),
    "--globalconfig=" + path.join(dir,"empty-global.npmrc"), ...(offline ? ["--offline"] : [])];
  let command = "npm";
  if (process.platform === "win32") {
    // Windows cannot exec a .cmd file directly. Invoke npm's JS entry without a shell.
    const candidates = [path.dirname(process.execPath), ...(env.Path || env.PATH || "").split(path.delimiter)];
    let cli: string | undefined;
    for (const base of candidates.filter(Boolean)) {
      const candidate = path.join(base,"node_modules/npm/bin/npm-cli.js");
      if ((await fs.stat(candidate).catch(() => null))?.isFile()) { cli = candidate; break; }
    }
    if (!cli) throw new Error("Cannot locate npm-cli.js in the installed Node/npm distribution");
    command = process.execPath;
    args = [cli,...args];
  }
  try { await exec(command, [...args,...flags], { cwd: dir, env, timeout: 300_000, maxBuffer: 16 << 20 }); }
  catch (error) {
    const code = /npm (?:error|ERR!) code ([A-Z0-9_]+)/i.exec(String((error as {stderr?:string}).stderr))?.[1];
    throw new Error(`npm ${offline ? "offline " : ""}runtime operation failed${code ? " (" + code + ")" : ""}. Verify the registry cache, artifact integrity and Node/npm installation.`);
  }
}

function validatePin(name: string, pkg: string, version: string) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || !new RegExp("^" + packageName + "$").test(pkg) || !exactVersion.test(version)) throw new Error("Invalid MCP npm pin");
}

function decodeNpmLock(lock: string) {
  try { return lockSchema.parse(JSON.parse(lock)); }
  catch { throw new Error("Invalid npm dependency lock. Check its JSON and package-lock schema."); }
}

export function parseNpmRuntime(name: string, pkg: string, version: string, lock: string): NpmRuntime {
  validatePin(name,pkg,version);
  const { packages } = decodeNpmLock(lock);
  const root = packages[""];
  const direct = packages["node_modules/" + pkg];
  if (Object.keys(root?.dependencies || {}).length !== 1 || root?.dependencies?.[pkg] !== version || direct?.version !== version) {
    throw new Error("Wrong entry package in locked MCP runtime " + name);
  }
  for (const [key,entry] of Object.entries(packages)) {
    if (!key) continue;
    checkRelative(key);
    if (entry.link || !installedPath.test(key) || !exactVersion.test(entry.version || "")) throw new Error("Invalid dependency in npm lock: " + key);
    // Bundled packages are included in the verified tarball of an enclosing package.
    if (entry.inBundle && key.includes("/node_modules/") && !entry.resolved && !entry.integrity) {
      const parent = key.slice(0,key.lastIndexOf("/node_modules/"));
      if (Object.hasOwn(packages,parent)) continue;
    }
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity || "")) throw new Error("Missing SHA-512 integrity for " + key);
    const url = new URL(entry.resolved || "");
    if (url.origin !== "https://registry.npmjs.org" || url.username || url.password || url.search || url.hash) throw new Error("Unexpected npm registry for " + key);
  }
  const bins = direct.bin || {};
  const values = [...new Set(Object.values(bins))];
  const binary = bins[pkg.split("/").at(-1)!] || (values.length === 1 ? values[0] : undefined);
  if (!binary) throw new Error("Missing or ambiguous npm binary for " + name);
  const relative = "node_modules/" + pkg + "/" + binary.replace(/^\.\//,"");
  checkRelative(relative);
  return { name, pkg, version, lock, digest: hash(lock), binary: relative };
}

// Both locks have passed parseNpmRuntime. Compare complete entries, but expose
// only their validated install paths and versions in CLI and confirmation output.
function compareNpmLocks(previous: NpmRuntime, next: NpmRuntime): NpmChanges {
  type PackageEntry = {version: string; [key: string]: unknown};
  const before: Record<string, PackageEntry> = JSON.parse(previous.lock).packages;
  const after: Record<string, PackageEntry> = JSON.parse(next.lock).packages;
  const dependencies: NpmChanges["dependencies"] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (!path || isDeepStrictEqual(before[path], after[path])) continue;
    const from = before[path]?.version ?? null;
    const to = after[path]?.version ?? null;
    dependencies.push({path, change: from === null ? "added" : to === null ? "deleted" : "modified", from, to});
  }
  return {pack:"mcp:" + next.name, from:previous.version, to:next.version, dependencies};
}

function reviewedLock(name: string, saved: Buffer | undefined, integrity?: string) {
  if (!integrity) return saved && gitLf(saved);
  const digest = /^sha256:([a-f0-9]{64})$/.exec(integrity)?.[1];
  const reviewed = saved && digest && gitTextAtDigest(saved, digest);
  if (!reviewed) throw new Error("Missing or changed reviewed npm lock for " + name);
  return reviewed;
}

export async function resolveNpmRuntime(root: string, name: string, pkg: string, version: string, offline: boolean) {
  validatePin(name,pkg,version);
  const [saved, workspaceLock] = await Promise.all([readFileState(root,npmLockPath(name)),readFileState(root,lockPath)]);
  const previous = workspaceLock && LockSchema.parse(JSON.parse(workspaceLock.bytes.toString())).sources.find(p => p.name === "mcp:" + name);
  const reviewed = reviewedLock(name, saved?.bytes, previous?.integrity);
  const savedLock = reviewed && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(reviewed);
  if (savedLock != null) {
    const deps = decodeNpmLock(savedLock).packages[""]?.dependencies;
    if (deps?.[pkg] === version) return parseNpmRuntime(name,pkg,version,savedLock);
    if (!previous?.integrity) throw new Error("Existing npm lock has a conflicting package pin for " + name);
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"repo-pattern-npm-resolve-"));
  try {
    await fs.writeFile(path.join(tmp,"package.json"),jsonBytes(npmManifest(name,pkg,version)));
    await runNpm(tmp,["install","--package-lock-only"],offline);
    const runtime = parseNpmRuntime(name,pkg,version,gitLf(await fs.readFile(path.join(tmp,"package-lock.json"))).toString("utf8"));
    if (savedLock != null && previous) {
      const prior = parseNpmRuntime(name,pkg,previous.revision,savedLock);
      runtime.changes = compareNpmLocks(prior, runtime);
    }
    return runtime;
  } finally { await fs.rm(tmp,{recursive:true,force:true}); }
}
