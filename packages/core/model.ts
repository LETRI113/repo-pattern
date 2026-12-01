import { z } from "zod";
import { createHash } from "node:crypto";

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const unique = <T>(items: T[]) => items.length === new Set(items).size;
export const ManifestSchema = z.strictObject({
  schemaVersion: z.literal(2),
  hosts: z.array(z.enum(["claude", "codex"])).min(1).refine(unique),
  instructions: z.string(),
  policy: z.enum(["inherit", "standard", "strict"]).default("inherit"),
  packs: z.strictObject({
    ecc: z.strictObject({ delivery: z.enum(["standalone", "plugin"]), rules: z.array(slug), rulesEnabled: z.boolean().optional(), allAgents: z.boolean() }).optional(),
    gstack: z.boolean().optional(),
    skills: z.array(slug).refine(unique).default([]),
  }).default({ skills: [] }),
  mcpServers: z.array(slug).refine(unique).default([]),
  attribution: z.enum(["inherit", "off"]).default("inherit"),
});
export type Manifest = z.infer<typeof ManifestSchema>;
export const SourceSchema = z.strictObject({
  name: z.string().min(1), source: z.string().min(1), revision: z.string().min(1), integrity: z.string().optional()
});
export type SourcePin = z.infer<typeof SourceSchema>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const LockSchema = z.strictObject({
  schemaVersion: z.literal(2), sources: z.array(SourceSchema).refine(items => unique(items.map(item => item.name)), "Duplicate source name"),
  artifacts: z.record(z.string(), digest),
  attribution: z.enum(["inherit", "off"]).optional(),
});
export type Lock = z.infer<typeof LockSchema>;
const Host = z.enum(["shared","claude","codex"]);
const Format = z.enum(["file","block","json","toml"]);
export type Format = z.infer<typeof Format>;
export type DesiredFile = {
  path: string; owner: string; host: z.infer<typeof Host>; bytes: Uint8Array; mode?: number; format?: Format;
  allowCheckoutEol?: true;
  machineLocal?: true; ignoreLocalFiles?: string[];
  blockSatisfiedBy?: { directory: string; matches: (text: string, directory: string) => boolean };
};
const ClaimSchema = z.strictObject({
  owner: z.string().min(1), host: Host, sha256: digest, format: Format,
  // Only generated values are recorded. User contents remain in their files or private backups.
  contribution: z.string().optional(), created: z.boolean(),
  backup: digest.optional(), mode: z.number().int().min(0).max(511).optional(),
});
export type Claim = z.infer<typeof ClaimSchema>;
export const LedgerSchema = z.strictObject({
  schemaVersion: z.literal(2), files: z.record(z.string(), ClaimSchema),
  installedHosts: z.array(z.enum(["claude", "codex"])).refine(unique).optional(),
});
export type Ledger = z.infer<typeof LedgerSchema>;
export const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
export const manifestPath = "repo-pattern.config.json";
export const lockPath = ".repo-pattern/lock.json";
export const ledgerPath = ".repo-pattern/state/ledger.json";

export function defaultManifest(hosts: Manifest["hosts"]): Manifest {
  return ManifestSchema.parse({ schemaVersion: 2, hosts, instructions: "Follow the repository's documented build and test instructions." });
}
