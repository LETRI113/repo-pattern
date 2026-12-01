import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "smol-toml";
import { mergeContribution } from "../../packages/core/contributions.ts";
import type { Claim, DesiredFile } from "../../packages/core/model.ts";

const desired: DesiredFile = { path: ".codex/config.toml", host: "codex", format: "toml", owner: "repo-pattern:codex",
  bytes: Buffer.from('[mcp_servers.echo]\ncommand = "node"\nargs = ["runtime.js"]\nenv_vars = ["SHARED", "ECHO_KEY"]\n') };
const receipt = (contribution: string): Claim => ({owner: desired.owner, host:"codex", format:"toml", created:false, sha256:"0".repeat(64), contribution});

test("Codex MCP merges a pre-existing server table and an environment allowlist, then removes only its contributions", () => {
  const original = Buffer.from('# profile\r\n[mcp_servers."echo"] # team server\r\n' +
    'enabled = true\r\nenv_vars = [\r\n  "CUSTOM", # personal variable\r\n  "SHARED",\r\n] # retain this comment\r\n');
  const applied = mergeContribution(original, undefined, desired);
  const bytes = applied.bytes!;
  assert.deepEqual(JSON.parse(JSON.stringify(parse(bytes.toString()))), {mcp_servers: {echo:{
    enabled:true, command:"node", args:["runtime.js"], env_vars:["CUSTOM","SHARED","ECHO_KEY"]}}});
  assert.equal(bytes.toString().split('[mcp_servers."echo"]').length,2);
  assert(!applied.contribution!.includes("personal variable"));
  const claim = receipt(applied.contribution!);
  assert.deepEqual(mergeContribution(bytes,claim,desired),applied);
  const updated = Buffer.from(bytes.toString().replace('"CUSTOM",', '"LATER", "CUSTOM",'));
  const removed = mergeContribution(updated,claim);
  assert.equal(removed.bytes!.toString(),original.toString().replace('"CUSTOM",','"LATER", "CUSTOM",'));
  assert.equal(mergeContribution(bytes,undefined,desired).contribution,undefined);
  const later = Buffer.from(bytes.toString().replace("] # retain", '"NEW_USER_VAR",\r\n] # retain'));
  assert.equal(mergeContribution(later,claim).bytes!.toString(),
    original.toString().replace("] # retain", '"NEW_USER_VAR",\r\n] # retain'));
  const drifted = Buffer.from(bytes.toString().replace('"ECHO_KEY"','"CHANGED"'));
  assert.throws(() => mergeContribution(drifted,claim), /changed|ambiguous/);
});

test("Codex MCP keeps user fields and comments in a dotted subtable and rejects unsafe argument combinations", () => {
  const original = Buffer.from('[mcp_servers]\n# manually trusted\necho.enabled = true\n');
  const result = mergeContribution(original,undefined,desired);
  assert.deepEqual(JSON.parse(JSON.stringify(parse(result.bytes!.toString()).mcp_servers)), {echo:{
    enabled:true,command:"node",args:["runtime.js"],env_vars:["SHARED","ECHO_KEY"]}});
  assert.deepEqual(mergeContribution(result.bytes!,receipt(result.contribution!)).bytes,original);
  assert.throws(() => mergeContribution(Buffer.from('[mcp_servers.echo]\nargs = ["other.js"]\n'),undefined,desired), /conflict/);
});

test("removing a Codex server keeps fields added under its managed table after the end marker", () => {
  const applied = mergeContribution(null, undefined, desired);
  const claim = receipt(applied.contribution!);
  const userFields = '# team setting\nstartup_timeout_sec = 30\n[nested."project.config"]\nkey = "value"\n';
  const edited = Buffer.from(applied.bytes!.toString() + userFields);
  const removed = mergeContribution(edited, claim).bytes!;
  assert.equal(removed.toString(), "[mcp_servers.echo]\n" + userFields);
  assert.deepEqual(JSON.parse(JSON.stringify(parse(removed.toString()))), {
    mcp_servers: {echo: {startup_timeout_sec: 30}}, nested: {"project.config": {key: "value"}}
  });
  const refreshed = mergeContribution(edited, claim, desired);
  assert.deepEqual(parse(refreshed.bytes!.toString()), parse(edited.toString()));
  assert.deepEqual(mergeContribution(refreshed.bytes!, receipt(refreshed.contribution!)).bytes, removed);
});
