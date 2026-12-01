import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readFileState, workspaceRoot, type FileState } from "../core/fs/index.ts";
import { applyTransaction, pendingTransactions, recoverTransaction, foreignClaims, releaseForeignClaim, TransactionRecoveryError, TransactionConflict } from "../core/transaction/index.ts";
import { runWorkspace, type Result } from "./workspace.ts";
import { WorkspaceArgumentError } from "../core/workspace.ts";
import { jsonBytes, ledgerPath, lockPath, manifestPath, ManifestSchema, type Manifest } from "../core/model.ts";
import { planProjectIgnores } from "../core/project-files.ts";
import { prepareGstack } from "../packs/gstack-prepare.ts";
import { installCommitMsgHook } from "../../src/setup/commit-msg-hook.mjs";
import { chooseConflict, chooseHosts, chooseManifest, terminalPrompts } from "./interactive.ts";
import { readMigration } from "./migration.ts";

type Command = "setup"|"install-git-hook"|"remove-git-hook"|"prepare-gstack"|"init"|"migrate"|"plan"|"apply"|"doctor"|"update"|"recover"|"uninstall";
const commands = new Set(["setup","install-git-hook","remove-git-hook","prepare-gstack","init","migrate","plan","apply","doctor","update","recover","uninstall"]);
function parseHosts(raw: string): Manifest["hosts"] {
  const result = ManifestSchema.shape.hosts.safeParse(raw.split(","));
  if (!result.success) throw new Error("Expected a comma-separated list of hosts: claude,codex");
  return result.data;
}
function parse(argv: string[]) {
  const command = argv[0] as Command;
  if (!commands.has(command)) throw new Error("Unknown command: " + command);
  let releaseClaim: string | undefined;
  let target = ".", hosts: Manifest["hosts"] | undefined, pack: string | undefined, revision: string | undefined;
  let conflict: string | undefined, json = false, yes = false, offline = false, dryRun = false, verbose = false, probeHosts = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const [key, ...parts] = arg.split("=");
    const value = () => { const v = parts.length ? parts.join("=") : argv[++i]; if (!v || v.startsWith("--")) throw new Error("Missing value for " + key); return v; };
    if (key === "--host") hosts = parseHosts(value());
    else if (key === "--revision" && (command === "update" || command === "prepare-gstack")) revision = value();
    else if (key === "--release-claim" && command === "recover") releaseClaim = value();
    else if (key === "--target") target = value();
    else if (key === "--on-conflict") conflict = value();
    else if (arg === "--json") json = true;
    else if (arg === "--yes") yes = true;
    else if (arg === "--offline") offline = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--probe-hosts" && command === "doctor") probeHosts = true;
    else if (arg === "--verbose") verbose = true;
    else if (command === "update" && !pack && !arg.startsWith("-")) pack = arg;
    else throw new Error("Unexpected argument: " + arg);
  }
  if (conflict && !["fail","ask","backup"].includes(conflict)) throw new Error("Unknown conflict policy: " + conflict);
  const gitPack = command === "prepare-gstack" || !!pack && /^(ecc|gstack|skill:[a-z0-9][a-z0-9_-]*)$/.test(pack);
  if (revision && (!gitPack || !/^[a-f0-9]{40}$/.test(revision))) {
    throw new Error("--revision requires a selected Git pack and a full 40-character commit");
  }
  return { command, target, releaseClaim, hosts, pack, revision, conflict, json, yes, offline, dryRun, verbose, probeHosts };
}
function present(result: Result, json: boolean, verbose: boolean) {
  if (json) { console.log(JSON.stringify(result)); return; }
  for (const diff of result.upstream ?? []) {
    const heading = `Upstream ${diff.pack}  ${diff.from}..${diff.to}`;
    if ("dependencies" in diff) {
      console.log(`${heading}  (${diff.dependencies.length} changed npm dependencies)`);
      for (const dep of diff.dependencies) {
        console.log(`  ${dep.change}  ${JSON.stringify(dep.path)}  ${dep.from ?? "absent"} -> ${dep.to ?? "absent"}`);
      }
    } else {
      console.log(`${heading}  (${diff.files.length} changed files)`);
      for (const file of diff.files) console.log(`  ${file.change}  ${JSON.stringify(file.path)}`);
    }
  }
  for (const step of result.steps.filter(s => verbose || s.action !== "skip")) {
    console.log(`${step.action}  ${step.path}${step.reason ? "  " + step.reason : ""}`);
  }
  for (const host of result.hosts ?? []) {
    if (host.client.status !== "unchecked") console.log(`${host.host} CLI  ${host.client.version ?? host.client.status}  Project trust unverified.`);
    console.log(`${host.host}: ${host.instructions}, ${host.skills} project skills, ${host.mcpServers.length} selected MCP servers. Live session unverified.`);
  }
  for (const finding of result.findings) console.log(finding);
  if (!result.steps.some(s => s.action !== "skip") && !result.findings.length) console.log("Workspace is up to date.");
}

type Options = ReturnType<typeof parse>;
type Prompts = Awaited<ReturnType<typeof terminalPrompts>>;

async function manifestInputs(root: string, importing: boolean) {
  const file = await readFileState(root, manifestPath);
  const inputs = new Map<string, FileState | null>([[manifestPath, file]]);
  if (file && !importing) return {file, inputs};
  if (!file) {
    for (const path of [lockPath, ledgerPath]) {
      if (await readFileState(root, path)) throw new TransactionConflict("Found v2 workspace state. Restore repo-pattern.config.json before continuing.");
      inputs.set(path, null);
    }
  }
  for (const dir of ["", ".repo-pattern/"]) {
    for (const name of [".repo-pattern.json", ".repo-pattern.lock.json"]) {
      const path = dir + name;
      const state = await readFileState(root, path);
      if (state && !importing) throw new TransactionConflict("Existing v1 workspace. Run repo-pattern migrate to import its selections.");
      inputs.set(path, state);
    }
  }
  return {file, inputs};
}

function matchesManifest(file: FileState, manifest: Manifest) {
  try {
    const parsed = ManifestSchema.safeParse(JSON.parse(file.bytes.toString("utf8")));
    return parsed.success && isDeepStrictEqual(parsed.data, manifest);
  } catch { return false; }
}

async function initialize(root: string, opt: Options, prompt?: Prompts): Promise<Result> {
  const migrating = opt.command === "migrate";
  const {file, inputs} = await manifestInputs(root, migrating);
  const hosts = await chooseHosts(opt.hosts, prompt);
  const imported = migrating ? await readMigration(root, hosts) : undefined;
  const manifest = imported?.manifest ?? await chooseManifest(hosts, prompt);
  const bytes = jsonBytes(manifest);
  if (file && !matchesManifest(file, manifest)) {
    return { status: 2, findings: [], steps: [{ path: manifestPath, action: "conflict", reason: "Existing manifest differs" }] };
  }
  const writes = await planProjectIgnores(root, migrating, manifest.mcpServers);
  if (imported?.sources.length && !await readFileState(root, lockPath)) {
    writes.push({path: lockPath, before: null, mode: 0o644,
      bytes: jsonBytes({schemaVersion: 2, sources: imported.sources, artifacts: {}, attribution: manifest.attribution})});
  }
  const steps = writes.map(w => ({ path: w.path, action: w.before ? "update" : "create" }));
  steps.push({ path: manifestPath, action: file ? "skip" : "create" });
  if (!file) writes.push({ path: manifestPath, before: null, bytes, mode: 0o644 });
  if (!opt.dryRun && writes.length) await applyTransaction(root, writes, { inputs });
  return { status: 0, findings: [], steps };
}

async function setupManifest(root: string, opt: Options, prompt?: Prompts) {
  const {file, inputs} = await manifestInputs(root, false);
  if (file) return {};
  return {initialInputs: inputs, initialManifest: await chooseManifest(await chooseHosts(opt.hosts, prompt), prompt, false)};
}

async function execute(root: string, sourceRoot: string, opt: Options, prompt?: Prompts): Promise<Result> {
  const { command } = opt;
  if (["setup", "init", "migrate", "install-git-hook", "remove-git-hook", "prepare-gstack"].includes(command) &&
      (await pendingTransactions(root)).length) throw new Error("Run repo-pattern recover before changing the workspace");
  if (command === "install-git-hook" || command === "remove-git-hook") {
    const remove = command === "remove-git-hook";
    if (!remove && !(await readFileState(root, manifestPath))) throw new Error("Initialize the v2 workspace before installing its Git hook");
    const hook = await installCommitMsgHook({ target: root, sourceRoot, dryRun: opt.dryRun, worktreeLock: true, remove });
    return { status: hook.status === "conflict" ? 2 : hook.status === "skipped" ? 1 : 0, findings: [],
      steps: [{ path: hook.hooksDir ?? root, action: hook.status, reason: hook.reason }] };
  }
  if (command === "prepare-gstack") return prepareGstack(root, sourceRoot, opt);
  if (command === "recover") {
    if (opt.releaseClaim) {
      await releaseForeignClaim(root, opt.releaseClaim, opt.dryRun);
      return {status: 0, findings: [], steps: [{action: opt.dryRun ? "release-claim" : "released-claim", path: opt.releaseClaim}]};
    }
    const ids = opt.dryRun ? await pendingTransactions(root) : await recoverTransaction(root);
    const steps = ids.map(path => ({action: opt.dryRun ? "pending" : "recovered", path}));
    if (opt.dryRun) for (const path of await foreignClaims(root)) steps.push({action: "foreign-claim", path});
    return {status: 0, findings: [], steps};
  }
  if (command === "init" || command === "migrate") return initialize(root, opt, prompt);
  if (command === "update" && !opt.dryRun && !opt.yes && !prompt) throw new Error("Review update --dry-run then pass --yes to accept the update");
  const initial = command === "setup" ? await setupManifest(root, opt, prompt) : {};
  return runWorkspace({
    ...opt, ...initial, root, sourceRoot, command: command === "setup" ? "apply" : command,
    backup: opt.conflict === "backup",
    chooseConflict: prompt && (opt.conflict ?? "ask") === "ask" ? review => chooseConflict(prompt, review) : undefined,
    confirmUpdate: prompt ? preview => {
      present(preview, false, true);
      return prompt.askConfirm("Apply these source changes?", false);
    } : undefined,
  });
}

export async function runCli(argv: string[], sourceRoot: string): Promise<number> {
  const json = argv.includes("--json");
  let diagnosing = false;
  try {
    const opt = parse(argv);
    const root = await workspaceRoot(path.resolve(opt.target));
    const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY && !json && !opt.yes;
    const prompts = interactive && ["setup","init","migrate","apply","update","uninstall"].includes(opt.command)
      ? await terminalPrompts(sourceRoot) : undefined;
    diagnosing = opt.command === "doctor";
    const result = await execute(root, sourceRoot, opt, prompts);
    present(result,json,opt.verbose);
    return result.status;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const finding = diagnosing && !(error instanceof WorkspaceArgumentError);
    const status = finding ? 3 : error instanceof TransactionConflict || error instanceof TransactionRecoveryError ? 2 : 1;
    if (json) console.log(JSON.stringify({ status, steps:[], findings:[message] }));
    else console.error(message);
    return status;
  }
}
