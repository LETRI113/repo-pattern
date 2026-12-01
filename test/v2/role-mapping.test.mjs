import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { renderWorkspace } from "../../packages/adapters/index.ts";
import { defaultManifest } from "../../packages/core/model.ts";
import { eccPin } from "../../packages/packs/ecc.ts";

test("dual-host conversion maps portable scalar metadata and reports each unsupported definition", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rp-role-mapping-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const cache = path.join(root, ".repo-pattern/cache/ECC");
  const entry = header => "---\n" + header + "\n---\nWrite a summary.\n";
  const files = {
    "rules/common/guide.md": "Read the local guide.",
    "agents/planner.md": entry("name: planner\ndescription: 'Summarize a team''s plan.'"),
    "agents/architect.md": entry("description: Review plans\nmodel: sonnet\nmaxTurns: 2\nskills: [notes]"),
    "commands/plan.md": entry("disable-model-invocation: true"),
    "commands/aside.md": entry("description: Short note\n  extra metadata"),
    "commands/learn.md": entry("description: First\ndescription: Second"),
    "commands/resume-session.md": "---\ndescription: Never closed",
    "commands/checkpoint.md": entry('description: "Describe the current state."')
  };
  for (const [relative, data] of Object.entries(files)) {
    const target = path.join(cache, relative);
    await fs.mkdir(path.dirname(target), {recursive:true});
    await fs.writeFile(target, data);
  }
  const git = (...args) => execFileSync("git", args, {cwd:cache, encoding:"utf8"}).trim();
  git("init", "-q");
  git("remote", "add", "origin", eccPin.source);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "fixture");
  const manifest = defaultManifest(["claude","codex"]);
  manifest.packs.ecc = {delivery:"standalone", rules:["common"], allAgents:false};
  const result = await renderWorkspace(root, manifest, {offline:true, eccRevision:git("rev-parse", "HEAD")});
  const outputs = new Map(result.files.map(f => [f.path, Buffer.from(f.bytes).toString()]));
  assert.equal(parse(outputs.get(".codex/agents/planner.toml")).description, "Summarize a team's plan.");
  assert.match(outputs.get(".agents/skills/checkpoint/SKILL.md"), /Describe the current state\./);
  for (const [file, reason] of [["agents/architect.md","maxTurns"], ["commands/plan.md","disable-model-invocation"],
    ["commands/aside.md","frontmatter"], ["commands/learn.md","description"], ["commands/resume-session.md","frontmatter"]]) {
    const name = path.basename(file, ".md");
    assert(outputs.has(".claude/" + file));
    assert(!outputs.has(".codex/agents/" + name + ".toml"));
    assert(!outputs.has(".agents/skills/" + name + "/SKILL.md"));
    assert(result.findings.some(line => line.includes(file) && line.includes(reason)));
  }
});
