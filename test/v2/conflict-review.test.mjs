import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { describeDiff } from "../../packages/core/conflict-review.ts";
import { defaultManifest, hash, ledgerPath, manifestPath } from "../../packages/core/model.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rp-review-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const write = async (rel, text) => {
    await fs.mkdir(path.dirname(path.join(root,rel)),{recursive:true});
    await fs.writeFile(path.join(root,rel),text);
  };
  await write(manifestPath, JSON.stringify(defaultManifest(["claude"])));
  const files = [];
  const add = (file,text,format) => files.push({path:file, owner:"fixture", host:"claude", bytes:Buffer.from(text),format});
  const run = chooseConflict => runWorkspace({root,sourceRoot:root,command:"apply",backup:false,dryRun:false,offline:true,
    chooseConflict}, async () => ({files,sources:[],findings:[]}));
  const read = rel => fs.readFile(path.join(root,rel),"utf8");
  return {write,read,add,run};
}

test("each conflict decision applies to its displayed bytes; private diffs and parser errors omit file contents", async t => {
  const {write,read,add,run} = await fixture(t);
  const keep = ".claude/commands/personal.md", replace = ".claude/settings.json";
  const secret = "UnlabeledPrivateSentinel";
  await write(keep, "Project workflow\n");
  await write(replace, secret);
  add(keep, "Bundled workflow\n");
  add(replace, '{"enabled":true}', "json");
  const prompts = [];
  const result = await run(async conflict => {
    prompts.push(conflict.path);
    const diff = describeDiff(conflict.before, conflict.after);
    assert.match(diff, /@@ -1,1 \+1,/);
    assert(!diff.includes(secret));
    assert(!conflict.reason.includes(secret));
    return conflict.path === keep ? "keep" : "backup";
  });
  assert.deepEqual(prompts,[keep,replace]);
  assert.equal(result.status,0);
  assert.equal(await read(keep),"Project workflow\n");
  const ledger = JSON.parse(await read(ledgerPath));
  assert(!ledger.files[keep]);
  assert.equal(ledger.files[replace].backup,hash(secret));
  assert.equal(await read(".repo-pattern/state/backups/" + hash(secret)),secret);
  assert.deepEqual(JSON.parse(await read(replace)),{enabled:true});
});

test("changing an approved file before the transaction invalidates all replacements", async t => {
  const {write,read,add,run} = await fixture(t);
  const first = ".claude/commands/a.md", second = ".claude/commands/b.md";
  for (const p of [first,second]) { await write(p,"old"); add(p,"updated"); }
  await assert.rejects(run(async conflict => {
    if (conflict.path === second) await write(first,"edited while prompting");
    return "backup";
  }), /changed/i);
  assert.equal(await read(first),"edited while prompting");
  assert.equal(await read(second),"old");
  await assert.rejects(read(ledgerPath),{code:"ENOENT"});
});

test("keeping a hook while adding its registration leaves the dependent transaction pending", async t => {
  const {write,read,add,run} = await fixture(t);
  const hook = ".claude/hooks/sanitize.mjs", settings = ".claude/settings.json";
  await write(hook,"my hook");
  add(hook,"intended hook");
  add(settings,JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:"command",command:"node " + hook}]}]}}),"json");
  const result = await run(async () => "keep");
  assert.equal(result.status,2);
  assert.match(result.steps.find(s => s.path === hook).reason,/dependent/);
  assert.equal(await read(hook),"my hook");
  await assert.rejects(read(settings),{code:"ENOENT"});
});
