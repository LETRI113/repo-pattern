import fs from "node:fs/promises";
import path from "node:path";
import { readJson } from "./fs-utils.mjs";

export function parseMcpPlaceholder(value) {
  if (typeof value !== "string") return null;
  const match = /^\$\{([A-Z0-9_]+)(?::-(.*))?\}$/.exec(value);
  return match && { name: match[1], defaultValue: match[2] || "" };
}

export function isMcpSecret(name) {
  return /(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(name);
}

export async function listAvailableMcpServers(sourceRoot) {
  const entries = await fs.readdir(path.join(sourceRoot, "mcp", "servers"));
  return entries.filter(name => name.endsWith(".json")).map(name => path.basename(name, ".json")).sort();
}

/** @param {{sourceRoot: string, mcpServers?: string[], includeCredentialNames?: boolean}} options */
export async function readMcpConfig({ sourceRoot, mcpServers = [], includeCredentialNames = false }) {
  const available = await listAvailableMcpServers(sourceRoot);
  const enabledServers = [...new Set(mcpServers)];
  const invalid = enabledServers.filter(name => !available.includes(name));
  if (invalid.length) throw new Error(`Unknown MCP server(s): ${invalid.join(", ")}. Available: ${available.join(", ")}`);

  const names = includeCredentialNames && enabledServers.length ? available : enabledServers;
  const definitions = new Map(await Promise.all(names.map(async name => {
    const file = path.join(sourceRoot, "mcp", "servers", name + ".json");
    return [name, await readJson(file)];
  })));
  const selected = Object.assign({}, ...enabledServers.map(name => definitions.get(name)));
  if (!includeCredentialNames) return { enabledServers, mcpServers: selected };

  const credentialNames = new Set();
  for (const group of definitions.values()) {
    for (const server of Object.values(group)) {
      for (const value of Object.values(server.env ?? {})) {
        const ref = parseMcpPlaceholder(value);
        if (ref && isMcpSecret(ref.name)) credentialNames.add(ref.name);
      }
    }
  }
  return { enabledServers, mcpServers: selected, credentialNames: [...credentialNames].sort() };
}

// Claude merges server.env onto its process environment. Empty overrides prevent
// credentials for other bundled servers from reaching this server's process.
/** @param {string[]} credentialNames @param {Record<string, string>} declared */
export function claudeServerEnvironment(credentialNames = [], declared = {}) {
  return { ...Object.fromEntries(credentialNames.map(name => [name, ""])), ...declared };
}
