import { claudeServerEnvironment, readMcpConfig } from "../../src/shared/mcp-catalog.mjs";
import { npmLockPath, resolveNpmRuntime, runtimePath } from "../packs/npm-lock.ts";
import { z } from "zod";
import type { PackOptions } from "../packs/selection.ts";
import type { Output } from "./output.ts";

const definition = z.object({
  command: z.literal("npx"), args: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()).optional()
});
export async function mcpConfiguration(root: string, sourceRoot: string, names: string[], out: Output, options: PackOptions) {
  const claude: Record<string, unknown> = Object.create(null);
  const codex: Record<string, unknown> = Object.create(null);
  if (!names.length) return { claude, codex };
  const catalog = await readMcpConfig({sourceRoot, mcpServers:names, includeCredentialNames:true});
  for (const name of [...names].sort()) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error("Invalid MCP server name");
    const server = definition.parse(catalog.mcpServers[name]);
    const spec = server.args.find(arg => !arg.startsWith("-"));
    const packageVersion = /^((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(spec || "");
    if (!packageVersion) throw new Error(`Expected an exact npm package pin for ${name}`);
    const env = Object.keys(server.env || {}).sort();
    for (const key of env) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || server.env?.[key] !== "${" + key + "}") {
        throw new Error(`Expected an environment variable reference in bundled MCP server ${name}`);
      }
    }
    const source = "mcp:" + name;
    const old = options.lockedSources?.find(pin => pin.name === source);
    if (old && old.source !== "npm:" + packageVersion[1]) throw new Error("Unexpected npm source for " + name);
    const updating = options.update && (!options.update.pack || options.update.pack === source);
    const version = (!updating && old?.revision) || packageVersion[2];
    const runtime = await resolveNpmRuntime(root, name, packageVersion[1], version, options.offline);
    (out.result.npmRuntimes ??= []).push(runtime);
    out.add(npmLockPath(name), "repo-pattern:mcp-" + name, "shared", runtime.lock);
    const args = [runtimePath(runtime) + "/" + runtime.binary, ...server.args.slice(server.args.indexOf(spec!) + 1)];
    const claudeEnv = claudeServerEnvironment(catalog.credentialNames, server.env);
    claude[name] = { command: "node", args, ...(Object.keys(claudeEnv).length ? {env:claudeEnv} : {}) };
    codex[name] = { command: "node", args, ...(env.length ? { env_vars: env } : {}) };
    out.result.sources.push({ name: "mcp:" + name, source: "npm:" + runtime.pkg, revision: runtime.version, integrity: "sha256:" + runtime.digest });
  }
  return { claude, codex };
}
