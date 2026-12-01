import fs from "node:fs/promises";
import { hasAgentsImport } from "./claude-imports.ts";
import { parse as parseToml } from "smol-toml";
import { contained, readFileState, statIfPresent } from "../core/fs/index.ts";
import type { Manifest } from "../core/model.ts";
import type { HostCapabilities } from "./hosts.ts";

type Host = Manifest["hosts"][number];
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function checkFile(root: string, rel: string, from: string, findings: Set<string>) {
  try {
    if ((await statIfPresent(await contained(root, rel)))?.isFile()) return;
  } catch { /* Unsafe parents or non-portable paths cannot resolve a native reference. */ }
  findings.add(`${from} references a missing or invalid file: ${rel}`);
}

async function commandInventory(root: string, dir: string, known: Set<string>, findings: Set<string>) {
  const directory = await contained(root, dir);
  const state = await statIfPresent(directory);
  if (!state) return;
  if (!state.isDirectory()) { findings.add("Invalid command directory: " + dir); return; }
  for (const entry of await fs.readdir(directory, {withFileTypes:true})) {
    const rel = dir + "/" + entry.name;
    if (entry.isDirectory() && [...known].some(name => name.startsWith(rel + "/"))) {
      await commandInventory(root, rel, known, findings);
    } else if (!known.has(rel)) {
      findings.add("Unmanaged Claude command entry is preserved: " + rel);
    }
  }
}

async function verifyHooks(root: string, findings: Set<string>) {
  const location = ".claude/settings.json";
  const state = await readFileState(root, location);
  if (!state) return;
  let settings: unknown;
  try { settings = JSON.parse(state.bytes.toString("utf8")); }
  catch { findings.add("Invalid JSON in " + location); return; }
  for (const groups of Object.values(object(object(settings).hooks))) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const managed = ["generated-attribution-removal","agent-input-sanitization"].includes(group?._repo_pattern_source);
      if (!Array.isArray(group?.hooks) || !group.hooks.length) {
        if (managed) findings.add("Missing project hook command in " + location);
        continue;
      }
      for (const hook of group.hooks) {
        if (hook?.type !== "command" || typeof hook.command !== "string") continue;
        const match = /^node "\$CLAUDE_PROJECT_DIR\/(\.claude\/hooks\/[a-zA-Z0-9_.-]+)"$/.exec(hook.command);
        if (match) await checkFile(root, match[1], location, findings);
        else if (managed) {
          findings.add("Invalid project hook command in " + location);
        }
      }
    }
  }
}

async function verifyInstructions(root: string, host: Host, findings: Set<string>) {
  const location = host === "claude" ? "CLAUDE.md" : "AGENTS.md";
  const instruction = await readFileState(root, location);
  if (!instruction) return;
  const text = instruction.bytes.toString("utf8");
  if (host === "claude" && hasAgentsImport(text, root)) await checkFile(root, "AGENTS.md", location, findings);
  const block = /<!-- repo-pattern:begin -->\r?\n([\s\S]*?)<!-- repo-pattern:end -->/.exec(text)?.[1];
  if (!block) return;
  if (host === "codex") {
    for (const match of block.matchAll(/^- (\.agents\/ecc-rules\/[^\r\n]+\.md)\r?$/gm)) {
      await checkFile(root, match[1], location, findings);
    }
  }
}

async function verifyMcp(root: string, host: Host, selected: string[], findings: Set<string>) {
  if (!selected.length) return [];
  const location = host === "claude" ? ".mcp.json" : ".codex/config.toml";
  const state = await readFileState(root, location);
  let data: unknown;
  try { data = state && (host === "claude" ? JSON.parse(state.bytes.toString()) : parseToml(state.bytes.toString())); }
  catch { findings.add("Invalid MCP configuration in " + location); return []; }
  const servers = object(object(data)[host === "claude" ? "mcpServers" : "mcp_servers"]);
  return Promise.all(selected.map(async name => {
    const {command, args} = object(servers[name]);
    if (command !== "node" || !Array.isArray(args) || typeof args[0] !== "string" ||
        !args[0].startsWith(".repo-pattern/runtime/mcp/" + name + "/")) {
      findings.add(`${location} lacks the local MCP launcher for ${name}`);
    } else await checkFile(root, args[0], location, findings);
    return name;
  }));
}

export async function verifyProject(root: string, manifest: Manifest, known: Set<string>, caps: HostCapabilities) {
  const findings = new Set<string>();
  const { host, skillRoot } = caps;
  const skills = new Set([...known].filter(rel => rel.startsWith(skillRoot) && rel.slice(skillRoot.length).includes("/"))
    .map(rel => rel.split("/").slice(0,3).join("/")));
  for (const skill of skills) await checkFile(root, skill + "/SKILL.md", host + " skill inventory", findings);
  await verifyInstructions(root, host, findings);
  if (host === "claude") {
    await verifyHooks(root, findings);
    if ([...known].some(rel => rel.startsWith(".claude/commands/")) || (manifest.packs.ecc?.delivery === "standalone" && manifest.packs.ecc.rulesEnabled !== false)) {
      await commandInventory(root, ".claude/commands", known, findings);
    }
  }
  const mcpServers = await verifyMcp(root, host, manifest.mcpServers, findings);
  return { findings, skills:skills.size, mcpServers };
}
