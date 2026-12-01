import { isDeepStrictEqual } from "node:util";
import { readFileState } from "../core/fs/index.ts";
import { TransactionConflict } from "../core/transaction/index.ts";
import { legacyAttribution } from "../adapters/claude-local.ts";
import { selectEccWorkflowBundle } from "../../src/ecc/ecc-workflows.mjs";
import { ECC_REPO_URL } from "../../src/ecc/ecc-source.mjs";
import { OPTIONAL_SKILLS } from "../../src/optional-skill-registry.mjs";
import { defaultManifest, ManifestSchema, type Manifest, type SourcePin } from "../core/model.ts";

function data(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a v1 settings object");
  return value as Record<string,unknown>;
}
async function legacy(root: string, name: string) {
  const layouts = [".repo-pattern/" + name, name];
  const values = await Promise.all(layouts.map(async path => {
    const file = await readFileState(root, path);
    if (!file) return null;
    try { return data(JSON.parse(file.bytes.toString("utf8"))); }
    catch { throw new Error("Invalid v1 metadata in " + path); }
  }));
  if (values[0] && values[1] && !isDeepStrictEqual(values[0], values[1])) throw new TransactionConflict("Conflicting v1 metadata: " + layouts.join(", "));
  return values[0] ?? values[1];
}
function recordPin(pins: Map<string, SourcePin>, name: string, expectedSource: string, source: unknown, revision: unknown) {
  if (source !== undefined && source !== null && source !== expectedSource) throw new Error("Unexpected v1 source for " + name);
  if (revision == null) return;
  if (typeof revision !== "string" || !/^[0-9a-f]{40}$/.test(revision)) throw new Error("Expected a full Git commit for " + name);
  const prior = pins.get(name);
  if (prior && prior.revision !== revision) throw new TransactionConflict("Conflicting v1 Git revisions for " + name);
  pins.set(name, {name, source: expectedSource, revision});
}

function skillRecords(value: unknown): Record<string,unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Expected a v1 optional skills list");
  return value.map(entry => typeof entry === "string" ? {name: entry} : data(entry));
}

function importSkills(config: Record<string,unknown>, lock: Record<string,unknown>, pins: Map<string, SourcePin>) {
  const installed = skillRecords(data(lock.optionalSkills ?? {}).appliedSkills);
  const selected = config.optionalSkills === undefined ? installed : skillRecords(config.optionalSkills);
  const names = selected.map(entry => String(entry.name));
  for (const entry of [...selected, ...installed]) {
    const name = String(entry.name);
    if (!names.includes(name)) continue;
    const catalog = OPTIONAL_SKILLS.find(skill => skill.value === name);
    if (!catalog) throw new Error("Unknown v1 optional skill: " + name);
    recordPin(pins, "skill:" + name, catalog.source, entry.source, entry.revision);
  }
  return names;
}

function importedAllAgents(lock: Record<string,unknown>, mode: unknown) {
  if (typeof lock.allAgents === "boolean") return lock.allAgents;
  // Standalone v1 recorded the installed roster before it recorded --all-agents.
  if (mode !== "standalone" || lock.agentsSyncedBy !== "repo-pattern-auto-cache" ||
      !Array.isArray(lock.appliedRules) || !Array.isArray(lock.appliedAgents)) return false;
  const curated = new Set(selectEccWorkflowBundle(lock.appliedRules).agents);
  return lock.appliedAgents.some(entry => typeof entry?.path === "string" && !curated.has(entry.path));
}

export async function readMigration(root: string, hosts: Manifest["hosts"]) {
  const config = await legacy(root, ".repo-pattern.json");
  if (!config) throw new Error("No v1 repo-pattern configuration found");
  const lock = await legacy(root, ".repo-pattern.lock.json") ?? {};
  const plan = defaultManifest(hosts);
  const pins = new Map<string, SourcePin>();
  if (hosts.includes("claude")) plan.attribution = await legacyAttribution(root);
  const workflow = config.workflow;
  if (!["ecc-native","ecc-gstack","gstack","none"].includes(String(workflow))) throw new Error("Unknown v1 workflow: " + String(workflow));
  const ecc = data(config.ecc ?? {});
  const eccLock = data(lock.ecc ?? {});
  if (workflow === "ecc-native" || workflow === "ecc-gstack" || eccLock.rulesSyncedBy) {
    const mode = ecc.installMode ?? eccLock.installMode ?? "plugin";
    if (!["plugin","standalone"].includes(String(mode))) throw new Error("Unknown v1 ECC delivery mode");
    const oldCleared = ecc.rulesSync === undefined && !eccLock.rulesSyncedBy && data(config.runtime ?? {}).localRules === false;
    const applied = ecc.rulesSync === "repo-pattern-auto-cache" && eccLock.rulesSyncedBy === ecc.rulesSync &&
      Array.isArray(eccLock.appliedRules) && eccLock.appliedRules.length > 0;
    const disabled = !applied && (ecc.rulesEnabled === false || (ecc.rulesEnabled === undefined && oldCleared));
    const auto = (eccLock.rulesProfile ?? ecc.rulesProfile) === "auto";
    plan.packs.ecc = {delivery: mode as "plugin"|"standalone", rules: auto ? [] : (eccLock.appliedRules ?? []) as string[],
      ...(disabled ? {rulesEnabled: false} : {}), allAgents: importedAllAgents(eccLock, mode)};
    recordPin(pins, "ecc", ECC_REPO_URL, eccLock.rulesSource, undefined);
    recordPin(pins, "ecc", ECC_REPO_URL, eccLock.agentsSource, eccLock.agentsRevision);
  }
  if (workflow === "gstack" || workflow === "ecc-gstack") plan.packs.gstack = true;
  plan.packs.skills = importSkills(config, lock, pins);
  plan.mcpServers = (data(lock.mcp ?? {}).enabledServers ?? []) as string[];
  return {manifest: ManifestSchema.parse(plan), sources: [...pins.values()]};
}
