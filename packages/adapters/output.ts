import { ClaudeMcpContribution, ClaudeSettingsContribution, CodexConfigContribution } from "./native-schemas.ts";
import { stringify } from "smol-toml";
import type { DesiredFile, SourcePin } from "../core/model.ts";
import { checkRelative } from "../core/fs/index.ts";

import type { NpmRuntime } from "../packs/npm-lock.ts";

export interface Rendered {
  npmRuntimes?: NpmRuntime[];
  files: DesiredFile[];
  sources: SourcePin[];
  findings: string[];
}
export class Output {
  private paths = new Set<string>();
  readonly result: Rendered = { files: [], sources: [], findings: [] };

  add(path: string, owner: string, host: DesiredFile["host"], content: string | Uint8Array, format: DesiredFile["format"] = "file", mode = 0o644) {
    const file: DesiredFile = { path, owner, host, bytes: Buffer.from(content), format, mode };
    this.include(file);
    return file;
  }

  include(file: DesiredFile) {
    checkRelative(file.path);
    const key = file.path.normalize("NFC").toLowerCase();
    if (this.paths.has(key)) throw new Error("Two pack items target the same path: " + file.path);
    this.paths.add(key);
    this.result.files.push(file);
  }

  config(path: string, host: "claude" | "codex", data: Record<string, unknown>, format: "json" | "toml") {
    if (!Object.keys(data).length) return;
    if (path === ".claude/settings.json") ClaudeSettingsContribution.parse(data);
    else if (path === ".mcp.json") ClaudeMcpContribution.parse(data);
    else if (path === ".codex/config.toml") CodexConfigContribution.parse(data);
    const content = format === "toml" ? stringify(data) : JSON.stringify(data, null, 2) + "\n";
    const local = path === ".claude/settings.local.json";
    const file = this.add(path, "repo-pattern:host-" + host, host, content, format, local ? 0o600 : 0o644);
    if (local) file.machineLocal = true;
  }

  finish() {
    const cmp = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
    this.result.files.sort((a, b) => cmp(a.path, b.path));
    this.result.sources.sort((a, b) => cmp(a.name, b.name));
    this.result.findings.sort(cmp);
    return this.result;
  }
}
