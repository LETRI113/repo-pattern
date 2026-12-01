import { spawnSync } from "node:child_process";
import { readFileState } from "./fs/index.ts";
import { TransactionConflict, type Write } from "./transaction/index.ts";
import { lockPath, manifestPath } from "./model.ts";

const ignoreFile = ".repo-pattern/.gitignore";
const ignoreRules = ["/state/", "/cache/", "/runtime/"];
function appendRules(original: Buffer | undefined, rules: string[], exceptions: string[] = []) {
  const base = original ?? Buffer.alloc(0);
  const lines = new Set(base.toString("latin1").split(/\r?\n/));
  // Git reported these exceptions as ineffective. Append them after the winning v1 rule.
  const additions = [...exceptions, ...rules.filter(rule => !lines.has(rule))];
  if (!additions.length) return null;
  const nl = base.includes("\r\n") ? "\r\n" : "\n";
  const separator = base.length && base.at(-1) !== 10 ? nl : "";
  return Buffer.concat([base, Buffer.from(separator + additions.join(nl) + nl)]);
}

function git(root: string, args: string[]) {
  const result = spawnSync("git", args, { cwd:root, encoding:"utf8",env:{...process.env, LC_ALL:"C"} });
  if (result.error) throw result.error;
  if (result.status === 128 && /not a git repository/.test(result.stderr)) return null;
  if (result.status !== 0 && !(args[0] === "check-ignore" && result.status === 1)) throw new Error("Git project check failed: " + result.stderr.trim());
  return result;
}

export function assertLocalPublicationsUntracked(root: string, directory: string, paths: string[]) {
  const files = new Set(paths);
  const tracked = git(root, ["ls-files", "-z", "--", directory])?.stdout.split("\0").find(file => files.has(file));
  if (tracked) throw new TransactionConflict("A machine-local publication is tracked by Git. Review and untrack " + tracked + " before applying.");
}

function ignoreMatches(root: string, paths: string[]) {
  const output = git(root, ["check-ignore", "-v", "--no-index", "--", ...paths])?.stdout ?? "";
  const matches = new Map<string, string>();
  for (const line of output.trimEnd().split("\n")) {
    const tab = line.indexOf("\t");
    if (tab !== -1) matches.set(line.slice(tab + 1), line.slice(0, tab));
  }
  return matches;
}

function sharedExceptions(root: string, generatedV1: boolean, servers: string[]) {
  const shared = [lockPath, manifestPath, ignoreFile, "AGENTS.md", "CLAUDE.md",
    ...servers.map(server => ".repo-pattern/npm/" + server + "/package-lock.json")];
  const exceptions = new Set<string>();
  for (const [file, rule] of ignoreMatches(root, shared)) {
    if (/^.*:\d+:!/.test(rule)) continue;
    const metadata = file.startsWith(".repo-pattern/");
    if (generatedV1 && metadata && rule.startsWith(ignoreFile + ":")) continue;
    const pattern = /^\.gitignore:\d+:(.*)$/.exec(rule)?.[1]?.replace(/^\//, "");
    if (!generatedV1 || (metadata ? pattern !== ".repo-pattern/" : !["AGENTS.md", "CLAUDE.md"].includes(file) || pattern !== file)) {
      throw new TransactionConflict("A shared project file is excluded by an existing Git rule. Review " + rule + " for " + file);
    }
    exceptions.add("!/" + (metadata ? ".repo-pattern/" : file));
  }
  return [...exceptions];
}

function checkPrivateExceptions(root: string) {
  const paths = [".claude/settings.local.json", ".repo-pattern/state/ledger.json", ".repo-pattern/runtime/", ".repo-pattern/cache/"];
  for (const [file, rule] of ignoreMatches(root, paths)) {
    if (/^.*:\d+:!/.test(rule)) throw new TransactionConflict("A Git exception exposes private workspace data. Review " + rule + " for " + file);
  }
}

export async function planProjectIgnores(root: string, migrating: boolean, servers: string[] = []): Promise<Write[]> {
  if (git(root, ["ls-files","--",".repo-pattern/state",".repo-pattern/cache",".repo-pattern/runtime",".claude/settings.local.json"])?.stdout.trim()) {
    throw new Error("Private runtime state or local settings are tracked. Review these files before applying.");
  }
  checkPrivateExceptions(root);
  const state = await readFileState(root, ignoreFile);
  const generatedV1 = migrating && state?.bytes.toString("utf8").trim() === "*";
  const result: Write[] = [];
  const exceptions = sharedExceptions(root, generatedV1, servers);
  const parent = await readFileState(root, ".gitignore");
  const parentBytes = appendRules(parent?.bytes, ["/.claude/settings.local.json"], exceptions);
  if (parentBytes) result.push({ path: ".gitignore", before: parent?.hash ?? null,
    mode: parent?.mode ?? 0o644, bytes: parentBytes });
  const shared = ["!/.gitignore", "!/lock.json", "!/npm/", "!/npm/**"];
  const bytes = appendRules(state?.bytes, generatedV1 ? [...shared, ...ignoreRules] : ignoreRules);
  if (bytes) result.push({path:ignoreFile,before:state?.hash ?? null,bytes,mode:state?.mode ?? 0o644});
  return result;
}
