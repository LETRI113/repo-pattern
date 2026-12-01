import { stringify } from "smol-toml";
import type { Manifest } from "../core/model.ts";
import type { Output } from "../adapters/output.ts";
import { detectProject } from "../../src/project-detect.mjs";
import { selectEccRules, invalidEccRules } from "../../src/ecc/ecc-rule-registry.mjs";
import { ECC_REVISION, ECC_REPO_URL } from "../../src/ecc/ecc-source.mjs";
import { selectEccWorkflowBundle, transformStandaloneAgentsRule, transformStandaloneCommand } from "../../src/ecc/ecc-workflows.mjs";
import { readPackTree, type Blob } from "./git-tree.ts";

export const eccPin = { name: "ecc", source: ECC_REPO_URL, revision: ECC_REVISION };
const slug = /^[a-z0-9][a-z0-9_-]*$/;
const owner = "repo-pattern:ecc";
export type { PackOptions } from "./selection.ts";
import { selectGitPin, type PackOptions } from "./selection.ts";

// The native adapter accepts flat string metadata. Any other YAML shape requires a host mapping.
function stringScalar(raw: string): string | undefined {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return;
  if (raw[0] === '"') {
    try { return JSON.parse(raw); } catch { return; }
  }
  if (raw[0] === "'") {
    if (/^'(?:[^']|'')*'$/.test(raw)) return raw.slice(1,-1).replaceAll("''", "'");
    return;
  }
  if (/^[|>&*!\[{\]}#%@`?:,-]/.test(raw) || /(?:^|\s)#|:(?:\s|$)/.test(raw)) return;
  if (/^(?:true|false|null|~|[-+]?\d+(?:\.\d+)?)$/i.test(raw)) return;
  return raw;
}

function frontmatter(bytes: Buffer) {
  const source = bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fields = new Map<string,string>();
  const unsupported = new Set<string>();
  let body = source.trim();
  if (/^\s*---[ \t]*(?:\n|$)/.test(source)) {
    const header = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(source);
    if (!header || header.index !== 0) unsupported.add("frontmatter");
    else {
      body = source.slice(header[0].length).trim();
      for (const line of header[1].split("\n")) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const field = /^([a-zA-Z][\w-]*):(?:[ \t]+(.*)|$)/.exec(line);
        if (!field) { unsupported.add("frontmatter"); continue; }
        const key = field[1];
        if (key !== "name" && key !== "description") { unsupported.add(key); continue; }
        const value = stringScalar((field[2] ?? "").trim());
        if (!value || fields.has(key) || /[\x00-\x1f\x7f]/.test(value)) unsupported.add(key);
        else fields.set(key, value);
      }
    }
  }
  return { fields, body, unsupported };
}

function codexAgent(out: Output, file: Blob) {
  const { fields, body, unsupported } = frontmatter(file.bytes);
  const name = fields.get("name") || file.path.slice(7, -3);
  const description = fields.get("description");
  if (!slug.test(name) || !description || !body || unsupported.size) {
    out.result.findings.push(`codex: ${file.path} requires a native role mapping (${[...unsupported].join(", ") || "name, description or body"}).`);
    return;
  }
  out.add(`.codex/agents/${name}.toml`, owner, "codex", stringify({ name, description, developer_instructions: body }));
}

function addCommand(out: Output, file: Blob, name: string, hosts: Manifest["hosts"], skills: Set<string>) {
  // ECC can publish the same workflow through both of Claude's slash surfaces.
  if (skills.has(name.slice(0, -3))) return;
  if (hosts.includes("claude")) out.add(".claude/commands/" + name, owner, "claude", transformStandaloneCommand(name, file.bytes.toString("utf8")));
  if (!hosts.includes("codex")) return;
  const { fields, body, unsupported } = frontmatter(file.bytes);
  const skill = name.slice(0,-3);
  if (fields.has("name") && fields.get("name") !== skill) unsupported.add("name");
  if (!slug.test(skill) || !body || /\$(?:ARGUMENTS|\d|\{CLAUDE_)|!`/.test(body)) unsupported.add("command syntax");
  if (unsupported.size) {
    out.result.findings.push(`codex: ${file.path} requires a native command mapping (${[...unsupported].join(", ")}).`);
    return;
  }
  const description = fields.get("description") || `Run the ECC ${skill} workflow.`;
  out.add(`.agents/skills/${skill}/SKILL.md`, owner, "codex",
    `---\nname: ${skill}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`);
}
export async function renderEcc(root: string, manifest: Manifest, out: Output, options: PackOptions): Promise<string[]> {
  const ecc = manifest.packs.ecc;
  if (!ecc) return [];
  const pin = selectGitPin({ ...eccPin, revision: options.eccRevision ?? eccPin.revision }, options);
  out.result.sources.push(pin);
  if (ecc.rulesEnabled === false) return [];
  const auto = ecc.rules.length === 0;
  const rules = auto ? selectEccRules(await detectProject(root)) : [...new Set(["common", ...ecc.rules])];
  const invalid = invalidEccRules(rules);
  if (invalid.length) throw new Error(`Unknown ECC rule pack(s): ${invalid.join(", ")}`);
  const hosts = manifest.hosts.filter(host => !(host === "claude" && ecc.delivery === "plugin"));
  const sharedRules = options.sharedCodexRules ?? hosts.includes("codex");
  if (!hosts.length && !sharedRules) return [];
  const bundle = selectEccWorkflowBundle(rules);
  const select = (p: string) => {
    if (p.startsWith("rules/")) return rules.includes(p.split("/")[1]);
    if (p.startsWith("skills/")) return bundle.skills.includes(p.split("/")[1]);
    if (p.startsWith("agents/")) return p.endsWith(".md") && (ecc.allAgents || bundle.agents.includes(p.slice(7)));
    return /^(?:\.claude\/)?commands\//.test(p) && bundle.commands.includes(p.replace(/^(?:\.claude\/)?commands\//,""));
  };
  const selection = JSON.stringify(["ecc-v1", rules, bundle, ecc.allAgents]);
  const blobs = await readPackTree(root, ".repo-pattern/cache/ECC", pin, select, options.offline, options.rememberPack, selection, options.inspectTree);
  for (const rule of rules) {
    if (!blobs.some(b => b.path.startsWith("rules/" + rule + "/"))) throw new Error(`Missing pinned ECC rule pack: ${rule}`);
  }
  if (!blobs.some(b => b.path.startsWith("agents/"))) {
    out.result.findings.push(ecc.allAgents ? "ecc: the pinned source contains no Markdown agents." : "ecc: no curated agents matched this stack.");
  }
  return renderSelectedBlobs(blobs, hosts, out, sharedRules);
}

function renderSelectedBlobs(blobs: Blob[], hosts: Manifest["hosts"], out: Output, sharedRules: boolean): string[] {
  const commands = new Map<string,Blob>();
  const rulePaths = [];
  const skills = new Set(blobs.filter(b => /^skills\/[^/]+\/SKILL\.md$/.test(b.path)).map(b => b.path.split("/")[1]));
  for (const b of blobs) {
    if (/^(?:\.claude\/)?commands\//.test(b.path)) {
      const name = b.path.replace(/^(?:\.claude\/)?commands\//,"");
      if (!commands.has(name) || b.path.startsWith("commands/")) commands.set(name, b);
    } else if (b.path.startsWith("agents/")) {
      if (hosts.includes("claude")) out.add(".claude/" + b.path, owner, "claude", b.bytes);
      if (hosts.includes("codex")) codexAgent(out, b);
    } else if (b.path.startsWith("skills/")) {
      if (!skills.has(b.path.split("/")[1])) throw new Error(`Missing SKILL.md in ${b.path}`);
      for (const host of hosts) out.add((host === "claude" ? ".claude/" : ".agents/") + b.path, owner, host, b.bytes, "file", b.mode);
    } else {
      const relative = b.path.slice("rules/".length);
      if (hosts.includes("claude")) out.add(".claude/rules/ecc/" + relative, owner, "claude",
        relative === "common/agents.md" ? transformStandaloneAgentsRule(b.bytes.toString("utf8")) : b.bytes);
      const linked = sharedRules && relative.endsWith(".md");
      if (linked || hosts.includes("codex")) {
        const dest = ".agents/ecc-rules/" + relative;
        out.add(dest, owner, linked ? "shared" : "codex", b.bytes);
        if (linked) rulePaths.push(dest);
      }
    }
  }
  for (const [name,b] of commands) addCommand(out, b, name, hosts, skills);
  if (!commands.size) out.result.findings.push("ecc: no curated commands matched this stack.");
  if (!skills.size) out.result.findings.push("ecc: no curated skills matched this stack.");
  return rulePaths.sort();
}
