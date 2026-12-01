import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHost } from "./hosts.ts";
import type { Manifest } from "../core/model.ts";
import { workspaceRoot } from "../core/fs/index.ts";
import { renderEcc, eccPin, type PackOptions } from "../packs/ecc.ts";
import { renderOptionalSkills } from "../packs/optional-skills.ts";
import { mcpConfiguration } from "./mcp.ts";
import { renderGstack } from "../packs/gstack.ts";
import { Output } from "./output.ts";

async function assetsRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (path.dirname(dir) !== dir) {
    try { await fs.access(path.join(dir, ".claude.example/settings.example.json")); return dir; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    dir = path.dirname(dir);
  }
  throw new Error("Cannot locate installed repo-pattern templates");
}

function addInstructions(out: Output, instructions: string, ruleDocs: string[]) {
  const rules = ruleDocs.length ? "\n\nFor work in the corresponding areas, read the project rules:\n" + ruleDocs.map(p => "- " + p).join("\n") : "";
  out.add("AGENTS.md", "repo-pattern:instructions", "shared", instructions + rules, "block");
}

export async function renderWorkspace(root: string, manifest: Manifest, options: PackOptions & { sourceRoot?: string; sharedInstructionsOnly?: boolean } = { offline: false }) {
  const out = new Output();
  if (options.sharedInstructionsOnly) {
    addInstructions(out, manifest.instructions, []);
    return out.finish();
  }
  root = await workspaceRoot(root);
  const sourceRoot = options.sourceRoot || await assetsRoot();
  const renderers = await Promise.all(manifest.hosts.map(host => resolveHost(host, root, sourceRoot, manifest)));
  await renderGstack(root, manifest, out, options);
  const mcp = await mcpConfiguration(root, sourceRoot, manifest.mcpServers, out, options);
  const ruleDocs = await renderEcc(root, manifest, out, options);
  const plugins = await renderOptionalSkills(root, manifest, out, options);
  addInstructions(out, manifest.instructions, ruleDocs);
  const eccRevision = out.result.sources.find(pin => pin.name === "ecc")?.revision ?? eccPin.revision;
  for (const render of renderers) {
    const native = render({ manifest, servers:mcp, plugins, eccRevision });
    for (const file of native.files) out.include(file);
    out.result.findings.push(...native.findings);
  }
  return out.finish();
}
