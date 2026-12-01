import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { defaultManifest, manifestPath, jsonBytes } from "../../packages/core/model.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";

test("Claude preserves the user workflow when a command and skill register the same slash name", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rp-workflow-name-"));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  await fs.writeFile(path.join(root,manifestPath), jsonBytes(defaultManifest(["claude"])));
  const skill = ".claude/skills/plan/SKILL.md", command = ".claude/commands/plan.md";
  for (const [existing, desired] of [[skill, command], [command, skill]]) {
    await fs.mkdir(path.dirname(path.join(root, existing)), {recursive:true});
    await fs.writeFile(path.join(root, existing), "Project's own plan\n");
    const render = async () => ({ files: [{path:desired,host:"claude",owner:"fixture",bytes:Buffer.from("Pack plan\n")}], sources:[],findings:[] });
    for (const verb of ["plan", "apply", "doctor"]) {
      const result = await runWorkspace({ command:verb,root,sourceRoot:root,offline:true,backup:true,dryRun:false }, render);
      assert.equal(result.status, verb === "doctor" ? 3 : 2, verb);
      assert.match(result.steps.find(step => step.path === desired && step.action === "conflict").reason, /slash name/);
    }
    assert.equal(await fs.readFile(path.join(root, existing), "utf8"), "Project's own plan\n");
    await assert.rejects(fs.stat(path.join(root, desired)), {code: "ENOENT"});
    await fs.unlink(path.join(root, existing));
  }
});
