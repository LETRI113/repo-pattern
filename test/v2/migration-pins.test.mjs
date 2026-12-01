import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderWorkspace } from "../../packages/adapters/index.ts";
import { readMigration } from "../../packages/cli/migration.ts";
import { planProjectIgnores } from "../../packages/core/project-files.ts";
import { applyTransaction } from "../../packages/core/transaction/index.ts";
import { defaultManifest, hash, jsonBytes, lockPath, manifestPath } from "../../packages/core/model.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { eccPin } from "../../packages/packs/ecc.ts";

async function project(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rp-migration-pins-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (rel, data) => {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  return { root, write, git };
}

test("v1 ignores allow teammates to clone the public lock, instructions and npm lock while private state stays ignored", async t => {
  const {root,write,git} = await project(t);
  await write(".gitignore", ".repo-pattern/\nCLAUDE.md\nAGENTS.md\ncustom-output/\n");
  await write(".repo-pattern/.gitignore", "*\n");
  await applyTransaction(root, await planProjectIgnores(root, true));
  const shared = [lockPath,"CLAUDE.md","AGENTS.md",".repo-pattern/npm/test/package-lock.json",".repo-pattern/.gitignore"];
  for (const p of shared) {
    assert.equal(spawnSync("git",["check-ignore","--no-index",p],{cwd:root}).status, 1, p);
    if (!p.endsWith(".gitignore")) await write(p, "reviewed\n");
  }
  for (const p of [".repo-pattern/state/ledger.json",".repo-pattern/cache/git/object",".repo-pattern/runtime/tool",
    ".repo-pattern/.repo-pattern.json",".claude/settings.local.json","custom-output/file"]) {
    assert.equal(spawnSync("git",["check-ignore","--no-index",p],{cwd:root}).status, 0, p);
  }
  assert.deepEqual(await planProjectIgnores(root, true), []);
  git("add", "."); git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-qm","shared project");
  for (const autocrlf of [false, true]) {
    const clone = await fs.mkdtemp(path.join(os.tmpdir(), "rp-migration-clone-"));
    t.after(() => fs.rm(clone, {recursive: true, force: true}));
    git("clone", "--quiet", "--local", "--config", "core.autocrlf=" + autocrlf, root, clone);
    const blob = execFileSync("git", ["show", "HEAD:" + lockPath], {cwd: clone});
    assert.deepEqual(blob, Buffer.from("reviewed\n"));
    assert.deepEqual(await fs.readFile(path.join(clone, lockPath)), Buffer.from(autocrlf ? "reviewed\r\n" : "reviewed\n"));
  }
});

test("disabled v1 rules survive migration and optional Claude plugins use their pinned marketplace", async t => {
  const {root,write} = await project(t);
  await write(".repo-pattern.json", JSON.stringify({workflow:"ecc-native",ecc:{installMode:"standalone",rulesEnabled:false},optionalSkills:["taste"]}));
  const {manifest: model} = await readMigration(root, ["claude"]);
  const { files, sources, findings } = await renderWorkspace(root,model,{offline:true});
  assert.equal(model.packs.ecc.rulesEnabled,false);
  assert(!findings.some(finding => finding.startsWith("ecc:")));
  assert(!files.some(f => f.path.startsWith(".claude/rules") || f.path.startsWith(".claude/skills")));
  const settings = JSON.parse(files.find(f=>f.path === ".claude/settings.json").bytes.toString());
  assert.equal(settings.enabledPlugins["taste-skill@taste-skill"],true);
  assert.equal(settings.extraKnownMarketplaces["taste-skill"].source.ref,sources.find(p=>p.name==="skill:taste").revision);
});

test("ordinary apply keeps the shared Git pin and an explicit offline update previews and applies new bytes", async t => {
  const {root,write,git} = await project(t);
  const repository = path.join(root,"upstream");
  const relative = "upstream/rules/common/guide.md";
  await write(relative,"First commit\n");
  git("-C",repository,"init","-q");
  function commit() {
    git("-C",repository,"add",".");
    git("-C",repository,"-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-qm","fixture");
    return git("-C",repository,"rev-parse","HEAD");
  }
  await write("upstream/docs/old.md", "Removed in the next revision");
  const first = commit();
  await write(relative,"Second commit\n");
  await fs.rm(path.join(repository, "docs/old.md"));
  await write("upstream/docs/new guide.md", "Review this upstream-only addition");
  const second = commit();
  await write("upstream/untracked.md", "Absent from the commit");
  for (const rev of [first,second]) {
    const pack = execFileSync("git",["pack-objects","--stdout","--revs"],{cwd:repository,input:rev+"\n"});
    await write(".repo-pattern/cache/git/" + hash(eccPin.source) + "/" + rev + ".pack",pack);
  }
  const model = defaultManifest(["claude","codex"]);
  model.packs.ecc = {delivery:"standalone",rules:["common"],allAgents:false};
  await write(manifestPath,jsonBytes(model));
  await write(lockPath,jsonBytes({schemaVersion:2,sources:[{...eccPin,revision:first}],artifacts:{}}));
  const run = (command, overrides={}) => runWorkspace({command,root,sourceRoot:"",offline:true,dryRun:false,backup:false,...overrides},renderWorkspace);
  const initial = await run("apply");
  assert.equal(initial.status,0);
  assert.deepEqual(initial.findings, ["agents", "commands", "skills"].map(kind =>
    `ecc: no curated ${kind} matched this stack.`));
  const rule = () => fs.readFile(path.join(root,".claude/rules/ecc/common/guide.md"),"utf8");
  assert.equal(await rule(),"First commit\n");
  const archive = ".repo-pattern/cache/git/" + hash(eccPin.source) + "/";
  await fs.rm(path.join(root, archive, first + ".pack")); // Old compact cache retains all upstream trees.
  async function snapshot() {
    const paths = await fs.readdir(root, { recursive: true });
    return Promise.all(paths.sort().map(async rel => {
      const stat = await fs.lstat(path.join(root, rel));
      return [rel, stat.mode, stat.mtimeMs, stat.isFile() ? hash(await fs.readFile(path.join(root, rel))) : null];
    }));
  }
  const beforeReview = await snapshot();
  const expected = { pack: "ecc", from: first, to: second, files: [
    { path:"docs/new guide.md", change:"added" }, { path:"docs/old.md", change:"deleted" },
    { path:"rules/common/guide.md", change:"modified" }
  ] };
  const bin = process.env.REPO_PATTERN_TEST_BIN ?? fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
  const args = [bin, "update", "ecc", "--revision", second, "--offline", "--dry-run", "--target", root];
  const preview = JSON.parse(execFileSync(process.execPath, [...args, "--json"], { encoding: "utf8" }));
  assert.deepEqual(preview.findings, initial.findings);
  assert.deepEqual(preview.upstream, [expected]);
  assert.match(execFileSync(process.execPath, args, { encoding: "utf8" }), /deleted  "docs\/old.md"/);
  assert(preview.steps.some(s => s.action === "update-pin" && s.reason.includes(first) && s.reason.includes(second)));
  assert(preview.steps.some(s => s.action === "update" && s.path.endsWith("guide.md")));
  assert(!preview.steps.some(s => s.path === "docs/old.md"));
  assert.deepEqual(await snapshot(), beforeReview);
  let reviewed = false;
  const cancelled = await run("update", { pack:"ecc", revision:second, confirmUpdate:async result => {
    assert.deepEqual(result.upstream, [expected]);
    reviewed = true;
    return false;
  } });
  assert(reviewed);
  assert.match(cancelled.findings.join(" "), /cancelled/);
  assert.deepEqual(await snapshot(), beforeReview);
  assert.equal(await rule(),"First commit\n");
  await run("update",{pack:"ecc",revision:second});
  assert.equal(await rule(),"Second commit\n");
  await run("apply",{hosts:["claude"]});
  assert.match(await fs.readFile(path.join(root,"AGENTS.md"),"utf8"),/ecc-rules\/common\/guide.md/);
  await run("uninstall",{hosts:["codex"]});
  assert.doesNotMatch(await fs.readFile(path.join(root,"AGENTS.md"),"utf8"),/ecc-rules\/common\/guide.md/);
});

test("shared manifest and npm locks remain visible to Git while local settings stay private", async t => {
  const {root,write} = await project(t);
  const serverLock = ".repo-pattern/npm/fixture/package-lock.json";
  for (const pattern of ["repo-pattern.config.json", "package-lock.json"]) {
    await write(".gitignore", pattern + "\n");
    await assert.rejects(planProjectIgnores(root, false, ["fixture"]), /shared project file/i);
  }
  await write(".gitignore", "/.claude/settings.local.json\n");
  await write(".claude/.gitignore", "!settings.local.json\n");
  await assert.rejects(planProjectIgnores(root, false), /settings.local.json/);
  await fs.unlink(path.join(root, ".claude/.gitignore"));
  assert((await planProjectIgnores(root, false, ["fixture"])).every(write => write.path !== serverLock));
});

test("migrate preserves recorded Git revisions through offline apply and repeated migration", async t => {
  const { root, write } = await project(t);
  const bin = process.env.REPO_PATTERN_TEST_BIN ?? fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
  const cli = (command, ...args) => spawnSync(process.execPath, [bin, command, "--target", root, "--offline", "--json", ...args],
    {cwd: root, encoding: "utf8"});
  const eccRevision = "1".repeat(40);
  const skillRevision = "2".repeat(40);
  const skill = { name: "taste", source: "https://github.com/Leonxlnx/taste-skill.git", revision: skillRevision };
  const config = {workflow: "ecc-native", ecc: {installMode: "plugin"}, optionalSkills: [skill]};
  const legacyLock = {ecc: {agentsRevision: eccRevision, agentsSource: eccPin.source, rulesSource: eccPin.source,
    rulesSyncedBy: "repo-pattern-auto-cache", appliedRules: ["common"]}, optionalSkills: {appliedSkills: [skill]}};
  await write(".repo-pattern/.repo-pattern.json", JSON.stringify(config));
  await write(".repo-pattern/.repo-pattern.lock.json", JSON.stringify(legacyLock));
  const preview = cli("migrate", "--host", "claude", "--dry-run");
  assert.equal(preview.status, 0, preview.stdout);
  assert(JSON.parse(preview.stdout).steps.some(s => s.path === lockPath && s.action === "create"));
  await assert.rejects(fs.stat(path.join(root, lockPath)), {code: "ENOENT"});
  for (const command of ["migrate", "apply", "migrate"]) {
    const result = cli(command, "--host", "claude");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lock = JSON.parse(await fs.readFile(path.join(root, lockPath), "utf8"));
    assert.deepEqual(Object.fromEntries(lock.sources.map(s => [s.name, s.revision])), {ecc: eccRevision, "skill:taste": skillRevision});
  }
  const settings = JSON.parse(await fs.readFile(path.join(root, ".claude/settings.json"), "utf8"));
  assert.equal(settings.extraKnownMarketplaces["taste-skill"].source.ref, skillRevision);
  assert.equal(await fs.readFile(path.join(root, ".repo-pattern/.repo-pattern.lock.json"), "utf8"), JSON.stringify(legacyLock));
});

test("migrate refuses contradictory or unsupported legacy Git pins before writing any metadata", async t => {
  const { root, write } = await project(t);
  const skill = {name: "taste", source: "https://github.com/Leonxlnx/taste-skill.git", revision: "2".repeat(40)};
  await write(".repo-pattern.json", JSON.stringify({workflow: "ecc-native", optionalSkills: [skill]}));
  const bin = process.env.REPO_PATTERN_TEST_BIN ?? fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
  for (const [lock, pattern] of [
    [{ecc: {agentsSource: eccPin.source, agentsRevision: "latest"}}, /full Git commit/i],
    [{ecc: {agentsSource: "https://example.invalid/other", agentsRevision: "1".repeat(40)}}, /source.*ecc/i],
    [{optionalSkills: {appliedSkills: [{...skill, revision: "3".repeat(40)}]}}, /conflicting.*taste/i],
  ]) {
    await write(".repo-pattern.lock.json", JSON.stringify(lock));
    const result = spawnSync(process.execPath, [bin, "migrate", "--host", "claude", "--offline", "--json", "--target", root], {encoding:"utf8"});
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, pattern);
    for (const file of [manifestPath, lockPath, ".gitignore"]) await assert.rejects(fs.stat(path.join(root, file)), {code: "ENOENT"});
  }
});

test("migrate retains automatic stack selection and recognizes disabled rules from older v1 setups", async t => {
  const {root,write} = await project(t);
  await write(".repo-pattern.json", JSON.stringify({workflow:"ecc-native", ecc:{rulesProfile:"auto", installMode:"standalone"}}));
  await write(".repo-pattern.lock.json", JSON.stringify({ecc:{rulesSyncedBy:"repo-pattern-auto-cache",rulesProfile:"auto",appliedRules:["common","python"]}}));
  assert.deepEqual((await readMigration(root, ["claude"])).manifest.packs.ecc.rules, []);
  await write(".repo-pattern.json", JSON.stringify({workflow:"ecc-native", ecc:{}, runtime:{localRules:false}}));
  await write(".repo-pattern.lock.json", JSON.stringify({setupPipeline:"ecc",ecc:{installMode:"standalone",status:"standalone"}}));
  assert.equal((await readMigration(root, ["claude"])).manifest.packs.ecc.rulesEnabled, false);
});

test("migrate replays rules and the installed agent roster from a v1 refresh", async t => {
  const {root, write} = await project(t);
  const sync = "repo-pattern-auto-cache";
  await write(".repo-pattern.json", JSON.stringify({workflow:"ecc-native", ecc:{
    rulesEnabled:false, rulesSync:sync, installMode:"standalone"}}));
  const ecc = {rulesSyncedBy:sync, agentsSyncedBy:sync, appliedRules:["common"],
    appliedAgents:[{path:"planner.md"}, {path:"rust-reviewer.md"}]};
  for (const [saved, expected] of [[{}, true], [{allAgents:true}, true], [{allAgents:false}, false]]) {
    await write(".repo-pattern.lock.json", JSON.stringify({ecc:{...ecc,...saved}}));
    const pack = (await readMigration(root, ["claude"])).manifest.packs.ecc;
    assert.notEqual(pack.rulesEnabled, false);
    assert.equal(pack.allAgents, expected);
  }
});
