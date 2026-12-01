import { z } from "zod";

// Validate just the contributions produced by this CLI. Existing host files can contain
// additional vendor or project settings and are merged by the ownership planner.
const strings = z.array(z.string());
const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const serverName = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const launcher = { command: z.literal("node"), args: strings.min(1) };
const hookGroup = z.strictObject({
  _repo_pattern_source: z.string(),
  _repo_pattern_attribution_mode: z.enum(["off", "on", "custom"]).optional(),
  matcher: z.string(),
  hooks: z.array(z.strictObject({ type: z.literal("command"), command: z.string(), timeout: z.number().positive() })),
});
const gitMarketplace = z.strictObject({
  source: z.strictObject({ source: z.literal("git"), url: z.string().url(), ref: z.string().regex(/^[a-f0-9]{40}$/) }),
});
export const ClaudeSettingsContribution = z.strictObject({
  permissions: z.strictObject({
    allow: strings.optional(), ask: strings.optional(), deny: strings.optional(),
    defaultMode: z.enum(["default","plan"]), disableBypassPermissionsMode: z.literal("disable").optional(),
  }).optional(),
  attribution: z.strictObject({commit: z.string(), pr: z.string()}).optional(),
  hooks: z.strictObject({PreToolUse: z.array(hookGroup)}).optional(),
  enabledPlugins: z.record(z.string(), z.boolean()).optional(),
  extraKnownMarketplaces: z.record(z.string(), gitMarketplace).optional(),
  enabledMcpjsonServers: z.array(serverName).optional(),
});
export const ClaudeMcpContribution = z.strictObject({
  mcpServers: z.record(serverName, z.strictObject({
    ...launcher, env: z.record(envName, z.union([z.literal(""), z.string().regex(/^\$\{[A-Z][A-Z0-9_]*\}$/)])).optional(),
  })),
});
export const CodexConfigContribution = z.strictObject({
  approval_policy: z.literal("on-request").optional(),
  sandbox_mode: z.enum(["read-only","workspace-write"]).optional(),
  mcp_servers: z.record(serverName,z.strictObject({...launcher, env_vars:z.array(envName).optional()})).optional(),
});
