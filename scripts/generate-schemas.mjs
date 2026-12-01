import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { ManifestSchema, LedgerSchema, LockSchema } from "../packages/core/model.ts";

import { ClaudeSettingsContribution, ClaudeMcpContribution, CodexConfigContribution } from "../packages/adapters/native-schemas.ts";

const root = new URL("../schemas/", import.meta.url);
await mkdir(root, { recursive: true });
for (const [name, schema] of Object.entries({ manifest: ManifestSchema, lock: LockSchema, ledger: LedgerSchema,
  "claude-settings-contribution": ClaudeSettingsContribution, "claude-mcp-contribution": ClaudeMcpContribution,
  "codex-config-contribution": CodexConfigContribution })) {
  const json = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" });
  await writeFile(new URL(name + ".schema.json", root), JSON.stringify(json, null, 2) + "\n");
}
