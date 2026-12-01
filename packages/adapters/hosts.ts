import type { Manifest } from "../core/model.ts";
import type { Rendered } from "./output.ts";
import { detectLocalHost, type LocalHostDetection } from "./host-detection.ts";
import { readClaudeInputs, readCodexInputs, renderClaude, renderCodex, type NativePackInputs } from "./native-render.ts";
import { verifyProject } from "./native-verify.ts";

type Host = Manifest["hosts"][number];
type NativeInputs = {
  claude: Awaited<ReturnType<typeof readClaudeInputs>>;
  codex: Awaited<ReturnType<typeof readCodexInputs>>;
};
export interface HostCapabilities {
  host: Host;
  client: LocalHostDetection;
  instructions: string;
  skillRoot: string;
}

interface HostAdapter<H extends Host> {
  id: H;
  load(root: string, sourceRoot: string, manifest: Manifest): Promise<NativeInputs[H]>;
  render(inputs: NativeInputs[H], packs: NativePackInputs): Rendered;
  detect(root: string, probe: boolean): Promise<LocalHostDetection>;
  capabilities(client: LocalHostDetection): HostCapabilities;
  verify: typeof verifyProject;
}

export const hostAdapters: { [H in Host]: HostAdapter<H> } = {
  claude: {
    id:"claude", load:readClaudeInputs, render:renderClaude, verify:verifyProject,
    detect:(root, probe) => detectLocalHost(root, "claude", probe),
    capabilities:client => ({host:"claude", client, instructions:"CLAUDE.md", skillRoot:".claude/skills/"})
  },
  codex: {
    id:"codex", load:readCodexInputs, render:renderCodex, verify:verifyProject,
    detect:(root, probe) => detectLocalHost(root, "codex", probe),
    capabilities:client => ({host:"codex", client, instructions:"AGENTS.md", skillRoot:".agents/skills/"})
  }
};

export async function resolveHost<H extends Host>(host: H, root: string, sourceRoot: string, manifest: Manifest) {
  const adapter = hostAdapters[host];
  const inputs = await adapter.load(root, sourceRoot, manifest);
  return (packs: NativePackInputs) => adapter.render(inputs, packs);
}
