import type { Manifest } from "../core/model.ts";
import type { LocalHostDetection } from "./host-detection.ts";
import { hostAdapters } from "./hosts.ts";

type Host = Manifest["hosts"][number];
export interface HostReport {
  host: Host;
  client: LocalHostDetection;
  instructions: string;
  skills: number;
  mcpServers: string[];
  session: "unverified";
}

export async function verifyNative(root: string, manifest: Manifest, paths: Iterable<string>, probeHosts = false) {
  const known = new Set(paths);
  const findings = new Set<string>();
  const reports: HostReport[] = [];
  for (const host of manifest.hosts) {
    const adapter = hostAdapters[host];
    const client = await adapter.detect(root, probeHosts);
    const capabilities = adapter.capabilities(client);
    const inventory = await adapter.verify(root, manifest, known, capabilities);
    for (const finding of inventory.findings) findings.add(finding);
    if (probeHosts && client.status !== "detected") findings.add(host + ": local CLI version " + client.status);
    reports.push({host, client, instructions:capabilities.instructions, skills:inventory.skills,
      mcpServers:inventory.mcpServers, session:"unverified"});
  }
  return { findings: [...findings].sort(), reports };
}
