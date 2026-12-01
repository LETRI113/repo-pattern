import { readFileState } from "../core/fs/index.ts";
import { TransactionConflict } from "../core/transaction/index.ts";
import type { Manifest } from "../core/model.ts";

const localFile = ".claude/settings.local.json";
type Settings = Record<string, unknown>;

function object(value: unknown): value is Settings {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function readClaudeSettings(root: string, file: string): Promise<Settings> {
  const state = await readFileState(root, file);
  if (!state) return {};
  try {
    const settings = JSON.parse(state.bytes.toString("utf8"));
    if (object(settings)) return settings;
  } catch { /* Report the filename without disclosing settings or credentials. */ }
  throw new TransactionConflict("Invalid Claude settings object in " + file);
}

function section(settings: Settings, key: string): Settings {
  if (settings[key] === undefined) return {};
  if (!object(settings[key])) throw new TransactionConflict("Invalid " + key + " in " + localFile);
  return settings[key];
}

function conflict(key: string) {
  throw new TransactionConflict("The local Claude override " + key + " in " + localFile +
    " conflicts with the manifest. Reconcile that setting before applying.");
}

export async function checkLocalClaudePolicy(root: string, manifest: Manifest) {
  const local = await readClaudeSettings(root, localFile);
  if (manifest.packs.ecc) {
    const enabled = section(local, "enabledPlugins")["ecc@ecc"];
    if (enabled !== undefined && enabled !== (manifest.packs.ecc.delivery === "plugin")) conflict("enabledPlugins.ecc@ecc");
  }
  if (manifest.policy !== "inherit") {
    const permissions = section(local, "permissions");
    const mode = manifest.policy === "strict" ? "plan" : "default";
    if (permissions.defaultMode !== undefined && permissions.defaultMode !== mode) conflict("permissions.defaultMode");
    if (permissions.disableBypassPermissionsMode !== undefined && permissions.disableBypassPermissionsMode !== "disable") {
      conflict("permissions.disableBypassPermissionsMode");
    }
  }
  if (manifest.attribution === "off") {
    const attribution = section(local, "attribution");
    for (const key of ["commit", "pr"]) {
      if (attribution[key] !== undefined && attribution[key] !== "") conflict("attribution." + key);
    }
  }
  return local;
}

export function checkLocalClaudePlugins(local: Settings, plugins: Settings) {
  if (!plugins.enabledPlugins) return;
  const enabled = section(local, "enabledPlugins");
  const marketplaces = section(local, "extraKnownMarketplaces");
  for (const id of Object.keys(section(plugins, "enabledPlugins"))) {
    if (enabled[id] !== undefined && enabled[id] !== true) conflict("enabledPlugins." + id);
  }
  for (const [name, expected] of Object.entries(section(plugins, "extraKnownMarketplaces"))) {
    const override = marketplaces[name];
    if (override === undefined) continue;
    const source = object(override) && override.source;
    const pinned = object(expected) && expected.source;
    if (!object(source) || !object(pinned) || source.source !== pinned.source ||
        source.url !== pinned.url || source.ref !== pinned.ref) conflict("extraKnownMarketplaces." + name);
  }
}

export async function legacyAttribution(root: string): Promise<Manifest["attribution"]> {
  const shared = await readClaudeSettings(root, ".claude/settings.json");
  const local = await readClaudeSettings(root, localFile);
  const hooks = object(shared.hooks) && shared.hooks.PreToolUse;
  const generated = Array.isArray(hooks) && hooks.filter(hook => object(hook) && hook._repo_pattern_source === "generated-attribution-removal");
  if (!generated || generated.length !== 1 || generated[0]._repo_pattern_attribution_mode !== "off") return "inherit";
  const attr = { ...(object(shared.attribution) ? shared.attribution : {}), ...section(local, "attribution") };
  return attr.commit === "" && attr.pr === "" ? "off" : "inherit";
}
