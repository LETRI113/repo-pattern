import type { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { readFileState, type FileState } from "./fs/index.ts";
import { planProjectIgnores } from "./project-files.ts";
import { applyTransaction, pendingTransactions } from "./transaction/index.ts";
import { LedgerSchema, LockSchema, ManifestSchema, hash, jsonBytes, ledgerPath, lockPath, manifestPath,
  type Ledger, type Manifest, type SourcePin, type DesiredFile } from "./model.ts";
import { reviewConflicts, type ConflictReview, type Choice } from "./conflict-review.ts";
import { checkArtifact, recordJson, backupPath, planWorkspace, type Plan } from "./planner.ts";

import { npmRuntimePublication, runtimeReady } from "../packs/npm-runtime.ts";
import { runtimePath, type NpmChanges, type NpmRuntime } from "../packs/npm-lock.ts";

export interface Rendered { npmRuntimes?: NpmRuntime[]; files: DesiredFile[]; sources: SourcePin[]; findings: string[] }
import { compareGitPins, type GitChanges } from "../packs/git-changes.ts";
import type { Inventory } from "../packs/git-tree.ts";
import type { PackOptions } from "../packs/selection.ts";
export type Render = (root: string, manifest: Manifest, options: PackOptions & { sourceRoot:string; sharedInstructionsOnly?: boolean }) => Promise<Rendered>;
interface HostOperations<Report> {
  render: Render;
  validatePlan(root: string, files: DesiredFile[], plan: Plan, disk: Map<string, FileState | null>, manifest?: Manifest): Promise<void>;
  diagnose(root: string, manifest: Manifest, paths: Iterable<string>, probe?: boolean): Promise<{findings: string[]; reports: Report[]}>;
}
export interface RunOptions {
  command: "plan"|"apply"|"doctor"|"uninstall"|"update"; root: string; sourceRoot: string;
  probeHosts?: boolean;
  initialManifest?: Manifest;
  initialInputs?: ReadonlyMap<string, FileState | null>;
  confirmUpdate?: (preview: PlanResult) => Promise<boolean>;
  chooseConflict?: (review: ConflictReview) => Promise<Choice>;
  backup: boolean; dryRun: boolean; offline: boolean; hosts?: Manifest["hosts"]; pack?: string; revision?: string;
}
interface PlanResult { upstream?: (GitChanges | NpmChanges)[]; status: number; steps: {path:string;action:string;reason?:string}[]; findings: string[] }
export interface WorkspaceResult<Report> extends PlanResult { hosts?: Report[] }

function decode<S extends z.ZodType>(schema: S, file: FileState, path: string): z.output<S> {
  let data: unknown;
  try { data = JSON.parse(file.bytes.toString("utf8")); }
  catch { throw new Error("Invalid JSON in " + path); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error("Invalid " + path + " (" + parsed.error.issues[0]?.code + "). Check its schema.");
  return parsed.data;
}

function sharedRuleDocument(path: string) {
  return path.startsWith(".agents/ecc-rules/") && path.endsWith(".md");
}

async function loadWorkspace(options: RunOptions) {
  const { root } = options;
  const [manifestFile, lockFile, ledgerFile] = await Promise.all([manifestPath, lockPath, ledgerPath].map(p => readFileState(root,p)));
  if (options.initialManifest && (manifestFile || lockFile || ledgerFile)) {
    throw new Error("Project metadata appeared during setup. Review the workspace and retry.");
  }
  const manifest = manifestFile ? decode(ManifestSchema, manifestFile, manifestPath) : options.initialManifest;
  if (!manifest) throw new Error(lockFile || ledgerFile ? "Found v2 workspace state. Restore repo-pattern.config.json before continuing." : "Project manifest missing. Run repo-pattern init or migrate.");
  const lock = lockFile && decode(LockSchema, lockFile, lockPath);
  const previous: Ledger = ledgerFile ? decode(LedgerSchema, ledgerFile, ledgerPath) : { schemaVersion: 2, files: {} };
  // Older ledgers assigned documents linked from shared AGENTS.md exclusively to Codex.
  for (const [path, claim] of Object.entries(previous.files)) {
    if (claim.host === "codex" && claim.owner === "repo-pattern:ecc" && sharedRuleDocument(path)) claim.host = "shared";
  }
  return { manifest, manifestFile, lock, lockFile, previous, ledgerFile };
}
type State = Awaited<ReturnType<typeof loadWorkspace>>;

export class WorkspaceArgumentError extends Error {}

function selectScope(options: RunOptions, { manifest, previous, ledgerFile }: State) {
  const { command } = options;
  if (options.hosts?.some(h => !manifest.hosts.includes(h))) throw new WorkspaceArgumentError("Requested host is absent from the manifest");
  const hostFilter = options.hosts;
  // Shared instructions still belong to other active hosts under a partial uninstall.
  const installed = previous.installedHosts ?? (ledgerFile ? manifest.hosts : []);
  const remaining = hostFilter ? installed.filter(h => !hostFilter.includes(h)) : [];
  const deletingSomeHosts = command === "uninstall" && remaining.length > 0;
  if (command === "update" && hostFilter && manifest.hosts.some(host => !hostFilter.includes(host))) {
    throw new WorkspaceArgumentError("Source pins are shared. Update with all manifest hosts selected.");
  }
  // Partial removal must preserve the existing shared block and its dependencies
  // if Codex still uses it or the block belongs to the project.
  const keepInstructions = deletingSomeHosts && (remaining.includes("codex") || !previous.files["AGENTS.md"]);
  const selected = (host: string, path: string) => {
    if (keepInstructions && (path === "AGENTS.md" || sharedRuleDocument(path))) return false;
    return !hostFilter || host === "shared" || hostFilter.some(h => h === host);
  };
  const ledger: Ledger = { schemaVersion: 2, files: Object.fromEntries(Object.entries(previous.files).filter(([file,v]) =>
    selected(v.host, file) && !(command === "uninstall" && file.startsWith(".repo-pattern/npm/")))) };
  return { hostFilter, remaining, deletingSomeHosts, selected, ledger };
}
type Scope = ReturnType<typeof selectScope>;

async function needsSharedCodexRules(root: string, state: State, codexActive: boolean, removing: boolean) {
  if (removing || !state.manifest.hosts.includes("codex")) return false;
  if (codexActive) return true;
  let block = state.previous.files["AGENTS.md"]?.contribution;
  if (!block) {
    const instructions = await readFileState(root, "AGENTS.md");
    block = /<!-- repo-pattern:begin -->\r?\n([\s\S]*?)<!-- repo-pattern:end -->/.exec(instructions?.bytes.toString() ?? "")?.[1];
  }
  // A new block follows the manifest. A scoped refresh keeps the dependencies of the existing block.
  return block === undefined || /^- \.agents\/ecc-rules\//m.test(block);
}

async function renderSelection(options: RunOptions, state: State, scope: Scope, render: Render) {
  const { manifest, lock } = state;
  const { command, root } = options;
  const { hostFilter, remaining, deletingSomeHosts, selected, ledger } = scope;
  const inventories = new Map<string, Inventory>();
  const gitCache = new Map<string, Buffer>();
  const mutating = !options.dryRun && (command === "apply" || command === "update");
  const hosts = deletingSomeHosts ? remaining : hostFilter ?? manifest.hosts;
  const renderOptions = { sourceRoot: options.sourceRoot, offline: options.offline || command === "doctor" || command === "uninstall",
    lockedSources: lock?.sources,
    sharedInstructionsOnly: deletingSomeHosts,
    sharedCodexRules: await needsSharedCodexRules(root, state, hosts.includes("codex") || remaining.includes("codex"), command === "uninstall"),
    inspectTree: command === "update" ? (pin: SourcePin, inventory: Inventory) => { inventories.set(pin.name, inventory); } : undefined,
    update: command === "update" ? {pack: options.pack, revision: options.revision} : undefined,
    rememberPack: mutating ? (path: string, bytes: Buffer) => { gitCache.set(path, bytes); } : undefined };
  const rendered: Rendered = command === "uninstall" && !deletingSomeHosts ? { files: [], sources: [], findings: [] } :
    await render(root, { ...manifest, hosts }, renderOptions);
  rendered.files = rendered.files.filter(file => deletingSomeHosts ? file.host === "shared" && Object.hasOwn(ledger.files, file.path) : selected(file.host, file.path));
  return { rendered, inventories, gitCache };
}

async function planFiles(options: RunOptions, { manifest, manifestFile }: State, ledger: Ledger, rendered: Rendered, validatePlan: HostOperations<unknown>["validatePlan"]) {
  const { command, root } = options;
  const ignores = command === "uninstall" ? [] : await planProjectIgnores(root, false, manifest.mcpServers);
  const disk = new Map<string,FileState|null>();
  const paths = new Set([...rendered.files.map(file => file.path), ...Object.keys(ledger.files)]);
  const backups = new Set<string>();
  for (const path of paths) {
    checkArtifact(path);
    const state = await readFileState(root, path);
    disk.set(path, state);
    const saved = ledger.files[path]?.backup;
    if (saved) backups.add(backupPath(saved));
    if (state && (options.backup || options.chooseConflict)) backups.add(backupPath(state.hash));
  }
  for (const path of backups) disk.set(path, await readFileState(root,path));
  let plan = planWorkspace(rendered.files, ledger, disk, options.backup ? "backup" : "fail");
  if (!["plan", "doctor"].includes(command) && !options.dryRun && options.chooseConflict) {
    plan = await reviewConflicts(rendered.files, ledger, disk, plan, options.chooseConflict);
  }
  const selectedManifest = { ...manifest, hosts: options.hosts ?? manifest.hosts };
  await validatePlan(root, rendered.files, plan, disk, command === "uninstall" ? undefined : selectedManifest);
  plan.writes.push(...ignores);
  for (const write of ignores) plan.steps.push({path: write.path, action: write.before ? "update" : "create"});
  if (!manifestFile) {
    plan.writes.unshift({ path: manifestPath, before: null, bytes: jsonBytes(manifest), mode: 0o644 });
    plan.steps.unshift({ path: manifestPath, action: "create" });
  }
  return { plan, disk, paths };
}

async function reviewPins(options: RunOptions, { lock }: State, rendered: Rendered, inventories: Map<string, Inventory>, result: PlanResult) {
  const { command, root } = options;
  const oldPins = new Map(lock?.sources.map(s => [s.name,s]) ?? []);
  const changedPins = rendered.sources.filter(s => oldPins.has(s.name) && hash(jsonBytes(oldPins.get(s.name))) !== hash(jsonBytes(s)));
  for (const pin of changedPins) {
    if (command !== "update" || (options.pack && options.pack !== pin.name)) {
      result.findings.push("Source pin changed: " + pin.name + ". Review with repo-pattern update " + pin.name);
      result.status = 2;
    } else {
      const before = oldPins.get(pin.name)!;
      if (pin.source.startsWith("npm:")) {
        const changes = rendered.npmRuntimes?.find(runtime => "mcp:" + runtime.name === pin.name)?.changes;
        if (changes) (result.upstream ??= []).push(changes);
      } else if (before.revision !== pin.revision) {
        const comparison = await compareGitPins(root, before, pin, options.offline, inventories.get(pin.name));
        (result.upstream ??= []).push(comparison);
      }
      result.steps.push({ path: pin.name, action: "update-pin", reason: before.revision + " -> " + pin.revision });
    }
  }
  if (command === "update" && options.pack && !rendered.sources.some(s => s.name === options.pack)) throw new Error("Unknown selected source: " + options.pack);
}

function planRecords(command: RunOptions["command"], state: State, scope: Scope, rendered: Rendered, plan: Plan) {
  const { lock, lockFile, ledgerFile, previous, manifest } = state;
  const { hostFilter, ledger, selected, remaining } = scope;
  const sources = new Map(hostFilter ? lock?.sources.map(pin => [pin.name, pin] as const) : []);
  if (command !== "uninstall") for (const pin of rendered.sources) sources.set(pin.name,pin);
  const artifacts: Record<string,string> = hostFilter ? { ...lock?.artifacts } : {};
  for (const [path, claim] of Object.entries(ledger.files)) {
    if (command !== "uninstall" || claim.host === "shared") delete artifacts[path];
  }
  for (const file of rendered.files) {
    if (file.machineLocal) delete artifacts[file.path];
    else artifacts[file.path] = hash(file.bytes);
  }
  for (const [path, entry] of Object.entries(previous.files)) if (!selected(entry.host, path)) plan.ledger.files[path] = entry;
  if (command !== "uninstall" || (scope.deletingSomeHosts && lock)) {
    recordJson(plan.writes, lockPath, lockFile, { schemaVersion: 2, attribution: command === "uninstall" ? lock?.attribution : manifest.attribution, sources: [...sources.values()].sort((a,b) => a.name.localeCompare(b.name)), artifacts: Object.fromEntries(Object.entries(artifacts).sort(([a],[b]) => a.localeCompare(b))) });
  }
  plan.ledger.installedHosts = command === "uninstall" ? remaining : [...new Set([...remaining, ...(hostFilter ?? manifest.hosts)])].sort();
  if (command === "uninstall" && !plan.ledger.installedHosts.length && !Object.keys(plan.ledger.files).length) {
    if (ledgerFile) plan.writes.push({ path: ledgerPath, before: ledgerFile.hash, bytes: null });
  } else {
    const next = { ...plan.ledger, files: { ...plan.ledger.files } };
    // A partial uninstall combines claims from different hosts in a different key order.
    if (!ledgerFile || !isDeepStrictEqual(JSON.parse(ledgerFile.bytes.toString()), next)) {
      recordJson(plan.writes, ledgerPath, ledgerFile, next);
    }
  }
  for (const write of plan.writes.filter(w => w.path === lockPath || w.path === ledgerPath)) {
    plan.steps.push({ path: write.path, action: write.bytes ? write.before ? "update" : "create" : "delete" });
  }
}

async function missingRuntimes({command, root}: RunOptions, rendered: Rendered, result: PlanResult) {
  const missing = [];
  for (const runtime of command === "uninstall" ? [] : rendered.npmRuntimes || []) {
    try {
      if (!(await runtimeReady(root,runtime))) {
        missing.push(runtime);
        result.steps.push({ path: runtimePath(runtime), action: "install-runtime" });
      }
    } catch (error) {
      if (command !== "doctor") throw error;
      result.findings.push(error instanceof Error ? error.message : String(error));
    }
  }
  return missing;
}

export async function executeWorkspace<Report>(options: RunOptions, hosts: HostOperations<Report>): Promise<WorkspaceResult<Report>> {
  const { command, root } = options;
  const pending = await pendingTransactions(root);
  if (pending.length) return {
    status: command === "doctor" ? 3 : 1, steps: [],
    findings: ["Interrupted transaction. Run repo-pattern recover: " + pending.join(", ")]
  };
  const state = await loadWorkspace(options);
  const scope = selectScope(options, state);
  const { rendered, gitCache, inventories } = await renderSelection(options, state, scope, hosts.render);
  const { plan, disk, paths } = await planFiles(options, state, scope.ledger, rendered, hosts.validatePlan);
  const result: WorkspaceResult<Report> = {
    status: plan.steps.some(step => step.action === "conflict") ? 2 : 0,
    steps: plan.steps, findings: [...rendered.findings]
  };
  await reviewPins(options, state, rendered, inventories, result);
  planRecords(command, state, scope, rendered, plan);
  const missing = await missingRuntimes(options, rendered, result);
  if (command === "doctor") {
    const health = await hosts.diagnose(root, { ...state.manifest, hosts: options.hosts ?? state.manifest.hosts }, paths, options.probeHosts);
    result.findings.push(...health.findings);
    result.hosts = health.reports;
    if (result.status || result.findings.length || plan.writes.length || missing.length) result.status = 3;
    return result;
  }
  if (command === "plan" || options.dryRun || result.status) return result;
  if (command === "update" && options.confirmUpdate && !(await options.confirmUpdate(result))) {
    return { status: 0, steps: [], findings: ["Source update cancelled."] };
  }
  const directories = missing.map(runtime => npmRuntimePublication(runtime, options.offline));
  for (const [path, bytes] of gitCache) plan.writes.push({ path, before: null, bytes, mode: 0o600 });
  if (!plan.writes.length && !directories.length) return result;
  disk.set(manifestPath, state.manifestFile);
  disk.set(lockPath, state.lockFile);
  disk.set(ledgerPath, state.ledgerFile);
  for (const [path, expected] of options.initialInputs ?? []) disk.set(path, expected);
  await applyTransaction(root, plan.writes, { inputs: disk, directories });
  return result;
}
