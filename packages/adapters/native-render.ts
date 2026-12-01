import fs from "node:fs/promises";
import path from "node:path";
import { readFileState } from "../core/fs/index.ts";
import { TransactionConflict } from "../core/transaction/index.ts";
import { readNativeToml } from "../core/toml-contributions.ts";
import type { Manifest } from "../core/model.ts";
import { eccPin } from "../packs/ecc.ts";
import { checkLocalClaudePolicy, checkLocalClaudePlugins } from "./claude-local.ts";
import { Output } from "./output.ts";
import { hasAgentsImport } from "./claude-imports.ts";

type Settings = Record<string, unknown>;
export interface NativePackInputs {
  manifest: Manifest;
  servers: Record<Manifest["hosts"][number], Settings>;
  plugins: Record<string, Settings>;
  eccRevision: string;
}

export async function readClaudeInputs(root: string, sourceRoot: string, manifest: Manifest) {
  const local = await checkLocalClaudePolicy(root, manifest);
  const assets = path.join(sourceRoot, ".claude.example");
  const standalone = manifest.packs.ecc?.delivery === "standalone" && manifest.packs.ecc.rulesEnabled !== false;
  const permissions: Settings | undefined = manifest.policy !== "inherit"
    ? JSON.parse(await fs.readFile(path.join(assets, "settings.example.json"), "utf8")).permissions : undefined;
  const workflow = standalone ? await fs.readFile(path.join(assets, "rules/workflow.md")) : undefined;
  const hooks = [];
  if (manifest.attribution === "off") hooks.push({_repo_pattern_source:"generated-attribution-removal", _repo_pattern_attribution_mode:"off",
    matcher:"^Bash$", file:"remove-generated-attribution.mjs"});
  if (standalone) hooks.push({_repo_pattern_source:"agent-input-sanitization", matcher:"^Agent$", file:"sanitize-agent-input.mjs"});
  const scripts = await Promise.all(hooks.map(async ({file, ...registration}) => ({
    file, registration, bytes:await fs.readFile(path.join(assets, "hooks", file))
  })));
  return {local, permissions, workflow, scripts, root};
}

export function renderClaude(inputs: Awaited<ReturnType<typeof readClaudeInputs>>, {manifest, servers, plugins, eccRevision}: NativePackInputs) {
  const out = new Output();
  const settings: Settings = {...plugins};
  out.add("CLAUDE.md", "repo-pattern:instructions", "claude", "@AGENTS.md", "block").blockSatisfiedBy = {directory: inputs.root, matches: hasAgentsImport};
  if (inputs.permissions) settings.permissions = {...inputs.permissions, defaultMode:manifest.policy === "strict" ? "plan" : "default"};
  if (manifest.attribution === "off") settings.attribution = {commit:"", pr:""};
  if (inputs.workflow) out.add(".claude/rules/workflow.md", "repo-pattern:ecc", "claude", inputs.workflow);
  if (manifest.packs.ecc?.delivery === "plugin") {
    settings.enabledPlugins = {...plugins.enabledPlugins, "ecc@ecc":true};
    settings.extraKnownMarketplaces = {...plugins.extraKnownMarketplaces, ecc:{source:{source:"git", url:eccPin.source, ref:eccRevision}}};
  }
  checkLocalClaudePlugins(inputs.local, settings);
  if (inputs.scripts.length) {
    const entries = inputs.scripts.map(({file, registration, bytes}) => {
      out.add(".claude/hooks/" + file, "repo-pattern:hooks", "claude", bytes).allowCheckoutEol = true;
      return {...registration, hooks:[{ type:"command", command:'node "$CLAUDE_PROJECT_DIR/.claude/hooks/' + file + '"', timeout:5 }]};
    });
    settings.hooks = {PreToolUse:entries};
  }
  if (Object.keys(servers.claude).length) {
    settings.enabledMcpjsonServers = Object.keys(servers.claude);
    out.config(".mcp.json", "claude", {mcpServers:servers.claude}, "json");
  }
  out.config(".claude/settings.json", "claude", settings, "json");
  return out.finish();
}

export async function readCodexInputs(root: string, _sourceRoot: string, manifest: Manifest) {
  if (manifest.policy === "inherit") return {};
  const file = await readFileState(root, ".codex/config.toml");
  return file ? readNativeToml(file.bytes.toString("utf8")) : {};
}

export function renderCodex(inputs: Settings, {manifest, servers}: NativePackInputs) {
  const out = new Output();
  const config: Settings = {};
  if (manifest.policy !== "inherit") {
    if (Object.hasOwn(inputs, "default_permissions")) {
      throw new TransactionConflict("Codex default_permissions conflicts with sandbox_mode. Resolve the project policy before applying.");
    }
    config.approval_policy = "on-request";
    config.sandbox_mode = manifest.policy === "strict" ? "read-only" : "workspace-write";
  }
  if (Object.keys(servers.codex).length) config.mcp_servers = servers.codex;
  out.config(".codex/config.toml", "codex", config, "toml");
  if (manifest.attribution === "off") out.result.findings.push("codex: PR attribution has no project adapter mapping.");
  return out.finish();
}
