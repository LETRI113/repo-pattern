import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultManifest } from "../../packages/core/model.ts";
import { hostAdapters, resolveHost } from "../../packages/adapters/hosts.ts";

test("each native adapter renders from resolved inputs after the workspace and assets are unavailable", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-resolved-hosts-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  await fs.mkdir(path.join(root, ".claude.example/hooks"), {recursive:true});
  await fs.writeFile(path.join(root, ".claude.example/hooks/remove-generated-attribution.mjs"), "export {};\n");
  await fs.writeFile(path.join(root, ".claude.example/settings.example.json"), JSON.stringify({permissions:{deny:["ExitWorktree"]}}));
  const manifest = {...defaultManifest(["claude","codex"]), policy:"standard", attribution:"off"};
  const input = {manifest, servers:{claude:{}, codex:{}}, plugins:{}, eccRevision:"a".repeat(40)};
  const renderers = await Promise.all(manifest.hosts.map(async host => {
    const adapter = hostAdapters[host];
    const client = await adapter.detect(root, false);
    assert.equal(adapter.capabilities(client).client.status, "unchecked");
    return resolveHost(host, root, root, manifest);
  }));
  await fs.rm(root, {recursive:true});
  const results = renderers.map(render => render(input));
  assert.deepEqual(renderers.map(render => render(input)), results);
  assert(results[0].files.some(file => file.path === ".claude/hooks/remove-generated-attribution.mjs"));
  assert(results[1].files.some(file => file.path === ".codex/config.toml"));
});
