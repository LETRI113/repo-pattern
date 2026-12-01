import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bin = process.env.REPO_PATTERN_TEST_BIN ?? fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
const metadata = JSON.parse(await fs.readFile(path.resolve(path.dirname(await fs.realpath(bin)), "../package.json"), "utf8"));
const [major, minor] = metadata.version.split(".").map(Number);
const setupAvailable = major < 2 || (major === 2 && minor === 0);
const transaction = new URL("../../packages/core/transaction/index.ts", import.meta.url).href;
const tsx = import.meta.resolve("tsx");
const manifest = "repo-pattern.config.json";
const ledger = ".repo-pattern/state/ledger.json";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-cli-v2-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = spawnSync("git", ["init", "-q", root], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const read = name => fs.readFile(path.join(root, name), "utf8");
  const write = async (name, bytes) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), bytes);
  };
  const cli = (args, status = 0) => {
    const run = spawnSync(process.execPath, [bin, ...args, "--target", root, "--json", "--offline"], {
      cwd: root, encoding: "utf8", timeout: 30000
    });
    assert.equal(run.status, status, run.stderr + run.stdout);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.status, status);
    return parsed;
  };
  return { root, read, write, cli };
}

test("empty instructions keep the Claude import valid and preserve project-owned AGENTS.md", async t => {
  const { read, write, cli } = await fixture(t);
  await write(manifest, JSON.stringify({schemaVersion: 2, hosts: ["claude"], instructions: ""}));
  cli(["apply"]);
  assert.equal(await read("AGENTS.md"), "");
  assert.match(await read("CLAUDE.md"), /@AGENTS\.md/);
  cli(["doctor"]);
  assert(cli(["plan"]).steps.every(step => step.action === "skip"));
  cli(["uninstall"]);
  await assert.rejects(read("AGENTS.md"), {code: "ENOENT"});

  const projectText = "# Team instructions\r\nUse the local test runner.\r\n";
  await write("AGENTS.md", projectText);
  cli(["apply"]);
  assert(!Object.hasOwn(JSON.parse(await read(ledger)).files, "AGENTS.md"));
  cli(["doctor"]);
  cli(["uninstall"]);
  assert.equal(await read("AGENTS.md"), projectText);
});

test("installed CLI lifecycle on a dual-host git project preserves user files and detects drift", async t => {
  const { root, read, write, cli } = await fixture(t);
  const nested = "packages/app/AGENTS.md";
  const original = "# Repository instructions\n\nKeep my project notes.\n";
  await write(nested, "Use this subproject's test suite.\n");
  await write("AGENTS.md", original);
  await write(".husky/commit-msg", "#!/bin/sh\nexit 0\n");
  await write(".claude/skills/mine/SKILL.md", "# Mine\n");
  assert.equal(cli(["init", "--host", "claude,codex", "--dry-run"]).steps[0].action, "create");
  await assert.rejects(read(manifest), { code: "ENOENT" });
  cli(["init", "--host", "claude,codex"]);
  const crlf = (await read(manifest)).replaceAll("\n", "\r\n");
  await write(manifest, crlf);
  assert(cli(["init", "--host", "claude,codex"]).steps.every(step => step.action === "skip"));
  assert.equal(await read(manifest), crlf);
  const config = JSON.parse(await read(manifest));
  config.policy = "strict";
  await write(manifest, JSON.stringify(config));
  const plan = cli(["plan"]);
  assert(plan.steps.some(s => s.path === "AGENTS.md" && s.action === "update"));
  assert.deepEqual(cli(["apply", "--dry-run"]), plan);
  assert.equal(await read("AGENTS.md"), original);
  await assert.rejects(read(ledger), { code: "ENOENT" });
  cli(["doctor"], 3);
  cli(["apply"]);
  const clean = cli(["plan"]);
  assert(clean.steps.every(s => s.action === "skip"), JSON.stringify(clean));
  const ledgerState = await fs.stat(path.join(root, ledger));
  assert.deepEqual(cli(["apply"]), clean);
  assert.equal((await fs.stat(path.join(root, ledger))).mtimeMs, ledgerState.mtimeMs);
  cli(["doctor"]);
  const adopted = await read("CLAUDE.md");
  assert.match(adopted, /@AGENTS\.md/);
  assert.match(await read(".codex/config.toml"), /read-only/);
  assert.equal(JSON.parse(await read(".claude/settings.json")).permissions.defaultMode, "plan");
  await write("CLAUDE.md", adopted.replace("@AGENTS.md", "my project instructions"));
  assert(cli(["apply"], 2).steps.some(s => s.action === "conflict" && s.path === "CLAUDE.md"));
  cli(["doctor"], 3);
  await write("CLAUDE.md", adopted);
  cli(["uninstall"]);
  assert.equal(await read("AGENTS.md"), original);
  assert.equal(await read(nested), "Use this subproject's test suite.\n");
  assert.equal(await read(".claude/skills/mine/SKILL.md"), "# Mine\n");
  assert.equal(await read(".husky/commit-msg"), "#!/bin/sh\nexit 0\n");
  await assert.rejects(read(ledger), { code: "ENOENT" });
});

test("migration previews and imports v1 inputs without changing v1 or host files", async t => {
  const { read, write, cli } = await fixture(t);
  const legacy = {
    ".repo-pattern.json": JSON.stringify({ workflow: "ecc-native", ecc: { installMode: "plugin" } }),
    ".repo-pattern.lock.json": JSON.stringify({ ecc: { appliedRules: ["common"] } }),
    ".claude/settings.json": '{"model":"my-model"}\n',
    "CLAUDE.md": "My existing project instructions.\n"
  };
  for (const [name, bytes] of Object.entries(legacy)) await write(name, bytes);
  cli(["migrate", "--dry-run"]);
  await assert.rejects(read(manifest), { code: "ENOENT" });
  cli(["migrate", "--host", "claude"]);
  assert.deepEqual(JSON.parse(await read(manifest)).packs.ecc, {
    delivery: "plugin", rules: ["common"], allAgents: false
  });
  for (const [name, bytes] of Object.entries(legacy)) assert.equal(await read(name), bytes);
  const crlf = JSON.stringify(JSON.parse(await read(manifest)), null, 4).replaceAll("\n", "\r\n");
  await write(manifest, crlf);
  assert.equal(cli(["migrate", "--host", "claude"]).steps[0].action, "skip");
  assert.equal(await read(manifest), crlf);
});

test("migration preserves ignore-file bytes and restores effective Git exceptions", async t => {
  const { root, write, cli } = await fixture(t);
  const original = Buffer.from("# Caf\xe9\r\n!/.repo-pattern/\r\n.repo-pattern/\r\n!/AGENTS.md\r\nAGENTS.md", "latin1");
  const rootIgnore = path.join(root, ".gitignore");
  await write(".gitignore", original);
  const legacyMetadata = Buffer.from("\uFEFF*\r\n");
  await write(".repo-pattern/.gitignore", legacyMetadata);
  await write(".repo-pattern.json", JSON.stringify({ workflow: "none" }));

  cli(["migrate", "--dry-run"]);
  assert.deepEqual(await fs.readFile(rootIgnore), original);
  cli(["migrate"]);
  const migrated = await fs.readFile(rootIgnore);
  assert.deepEqual(migrated.subarray(0, original.length), original);
  const metadataFile = path.join(root, ".repo-pattern/.gitignore");
  assert.deepEqual((await fs.readFile(metadataFile)).subarray(0, legacyMetadata.length), legacyMetadata);
  assert(migrated.subarray(original.length).toString("ascii").startsWith("\r\n"));
  for (const file of [".repo-pattern/lock.json", "AGENTS.md"]) {
    assert.equal(spawnSync("git", ["check-ignore", "--no-index", file], { cwd: root }).status, 1, file);
  }
  cli(["migrate"]);
  assert.deepEqual(await fs.readFile(rootIgnore), migrated);

  const metadata = Buffer.from("# Archives annot\xe9s\n", "latin1");
  await write(".repo-pattern/.gitignore", metadata);
  cli(["apply"]);
  const updated = await fs.readFile(metadataFile);
  assert.deepEqual(updated.subarray(0, metadata.length), metadata);
});

test("CLI recover rolls back a process terminated between promotion and ledger update", async t => {
  const { root, read, cli } = await fixture(t);
  cli(["init"]);
  const script = `import { applyTransaction } from ${JSON.stringify(transaction)};
    await applyTransaction(process.argv[1], [
      { path: "AGENTS.md", before:null, bytes:Buffer.from("partial") },
      { path: ${JSON.stringify(ledger)}, before:null, bytes:Buffer.from("{}") }
    ], {onStep(step,index) { if (step === "promoted" && index === 0) process.exit(73); }});`;
  const child = spawnSync(process.execPath, ["--import", tsx, "--input-type=module", "-e", script, root],
    { cwd: root, encoding:"utf8" });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(await read("AGENTS.md"), "partial");
  cli(["doctor"], 3);
  assert.equal(cli(["recover", "--dry-run"]).steps[0].action, "pending");
  assert.equal(await read("AGENTS.md"), "partial");
  assert.equal(cli(["recover"]).steps[0].action, "recovered");
  await assert.rejects(read("AGENTS.md"), {code:"ENOENT"});
  await assert.rejects(read(ledger), {code:"ENOENT"});
  assert.deepEqual(cli(["recover"]).steps, []);
  cli(["apply"]);
  cli(["doctor"]);
});

test("recovery identifies foreign claims and releases only the operator-selected claim", async t => {
  const {root, cli} = await fixture(t);
  cli(["init"]);
  const txn = path.join(root, ".repo-pattern/state/txn");
  const host = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16);
  const other = createHash("sha256").update(os.hostname() + "-other").digest("hex").slice(0, 16);
  const remote = [1, 2].map(pid => `claim-${other}-${pid}-${randomUUID()}`);
  const local = `claim-${host}-${process.pid}-${randomUUID()}`;
  for (const claim of [...remote, local]) await fs.mkdir(path.join(txn, claim));
  const preview = cli(["recover", "--dry-run"]);
  assert.deepEqual(preview.steps, remote.map(path => ({action: "foreign-claim", path})));
  cli(["recover"], 1);
  cli(["recover", "--release-claim", local], 1);
  const release = ["recover", "--release-claim", remote[0]];
  assert.equal(cli([...release, "--dry-run"]).steps[0].action, "release-claim");
  assert((await fs.stat(path.join(txn, remote[0]))).isDirectory());
  assert.equal(cli(release).steps[0].action, "released-claim");
  assert.deepEqual((await fs.readdir(txn)).sort(), [local, remote[1]].sort());
  cli(release, 1);
});

test("dual-host output matches the captured Claude Code and Codex CLI project configurations", async t => {
  const { read, write, cli } = await fixture(t);
  cli(["init", "--host", "claude,codex"]);
  const config = JSON.parse(await read(manifest));
  config.policy = "standard";
  await write(manifest, JSON.stringify(config));
  cli(["apply"]);
  for (const version of ["claude-code-2.1.332", "codex-cli-0.172.0"]) {
    const url = new URL("./golden/" + version + ".json", import.meta.url);
    const golden = JSON.parse(await fs.readFile(url, "utf8"));
    for (const [name, expected] of Object.entries(golden)) {
      const contents = await read(name);
      assert.deepEqual(name.endsWith(".json") ? JSON.parse(contents) : contents, expected, name);
    }
  }
});

test("setup with a host selection previews initialization and applies it in one transaction", async t => {
  const { root, read, write, cli } = await fixture(t);
  const args = ["setup", "--host=claude,codex"];
  if (!setupAvailable) {
    assert.match(cli(args, 1).findings.join(" "), /init.*apply/);
    assert.deepEqual(await fs.readdir(root), [".git"]);
    cli(["init", "--host=claude,codex"]);
    cli(["apply"]);
    cli(["doctor"]);
    return;
  }
  const preview = cli([...args, "--dry-run"]);
  assert.deepEqual(await fs.readdir(root), [".git"]);
  assert(preview.steps.some(step => step.path === manifest && step.action === "create"));
  assert(preview.steps.some(step => step.path === "AGENTS.md" && step.action === "create"));
  await write("AGENTS.md", "<!-- repo-pattern:begin -->\nprivate note\n");
  assert(cli(args, 2).steps.some(step => step.path === "AGENTS.md" && step.action === "conflict"));
  assert.deepEqual((await fs.readdir(root)).sort(), [".git", "AGENTS.md"]);
  await fs.unlink(path.join(root, "AGENTS.md"));
  assert.deepEqual(cli(args), preview);
  assert.deepEqual(JSON.parse(await read(manifest)).hosts, ["claude", "codex"]);
  cli(["doctor"]);
  assert(cli(["setup"]).steps.every(step => step.action === "skip"));
});

test("setup and init direct legacy projects to migration and protect orphaned v2 state", async t => {
  const { root, write, cli } = await fixture(t);
  await write(".repo-pattern.json", JSON.stringify({ workflow: "none" }));
  if (setupAvailable) assert.match(cli(["setup", "--host", "codex"], 2).findings.join(" "), /migrate/);
  assert.match(cli(["init"], 2).findings.join(" "), /migrate/);
  assert.deepEqual((await fs.readdir(root)).sort(), [".git", ".repo-pattern.json"]);
  await fs.unlink(path.join(root, ".repo-pattern.json"));
  const previous = JSON.stringify({schemaVersion:2, sources:[], artifacts:{}});
  await write(".repo-pattern/lock.json", previous);
  const setupCommands = setupAvailable ? [["setup", "--host", "codex"], ["setup"]] : [];
  for (const args of [...setupCommands, ["init"], ["migrate"], ["doctor"]]) {
    assert.match(cli(args, args[0] === "doctor" ? 3 : 2).findings.join(" "), /Restore repo-pattern.config.json/);
  }
  assert.match(cli(["rules"], 2).findings.join(" "), /[Rr]estore/);
  assert.equal(await fs.readFile(path.join(root, ".repo-pattern/lock.json"), "utf8"), previous);
  assert.deepEqual((await fs.readdir(root)).sort(), [".git", ".repo-pattern"]);
  assert.deepEqual(await fs.readdir(path.join(root, ".repo-pattern")), ["lock.json"]);
  await fs.unlink(path.join(root, ".repo-pattern/lock.json"));
  const txn = ".repo-pattern/state/txn/11111111-2222-3333-4444-555555555555";
  await write(txn + "/infrastructure.json", "[]");
  for (const command of [...(setupAvailable ? ["setup"] : []), "init", "migrate", "prepare-gstack", "install-git-hook", "remove-git-hook", "doctor"]) {
    assert.match(cli([command], command === "doctor" ? 3 : 1).findings.join(" "), /recover/);
  }
  assert.deepEqual(await fs.readdir(path.join(root, txn)), ["infrastructure.json"]);
  assert.deepEqual((await fs.readdir(root)).sort(), [".git", ".repo-pattern"]);
});

test("installed CLI distinguishes invalid arguments, workspace conflicts and doctor findings", async t => {
  const { root, read, write, cli } = await fixture(t);
  cli(["init", "--host", "codex"]);
  const config = JSON.parse(await read(manifest));
  for (const command of ["doctor", "plan"]) {
    assert.match(cli([command, "--host", "claude"], 1).findings.join(" "), /Requested host is absent/);
  }
  await write(manifest, "invalid JSON");
  assert.match(cli(["doctor"], 3).findings.join(" "), /Invalid JSON/);
  await write(manifest, JSON.stringify({ ...config, policy: "strict" }));
  const policy = 'default_permissions = "team-profile"\n';
  await write(".codex/config.toml", policy);
  for (const [command, status] of [["plan", 2], ["apply", 2], ["doctor", 3]]) {
    assert.match(cli([command], status).findings.join(" "), /default_permissions/);
    assert.equal(await read(".codex/config.toml"), policy);
    assert.match(cli([command, "--bad-option"], 1).findings.join(" "), /Unexpected argument/);
  }
  await assert.rejects(fs.stat(path.join(root, ledger)), {code: "ENOENT"});
});

test("installed migration distinguishes disagreeing v1 records from malformed records", async t => {
  const { root, read, write, cli } = await fixture(t);
  const selected = {name: "taste", revision: "a".repeat(40)};
  const config = JSON.stringify({workflow: "none", optionalSkills: [selected]});
  await write(".repo-pattern.json", config);
  await write(".repo-pattern/.repo-pattern.json", JSON.stringify({workflow: "none"}));
  assert.match(cli(["migrate"], 2).findings.join(" "), /Conflicting v1 metadata/);

  await fs.unlink(path.join(root, ".repo-pattern/.repo-pattern.json"));
  const lock = revision => JSON.stringify({optionalSkills: {appliedSkills: [{name: "taste", revision}]}});
  await write(".repo-pattern.lock.json", lock("b".repeat(40)));
  assert.match(cli(["migrate"], 2).findings.join(" "), /Conflicting v1 Git revisions/);
  await write(".repo-pattern.lock.json", lock("latest"));
  assert.match(cli(["migrate"], 1).findings.join(" "), /full Git commit/);
  assert.equal(await read(".repo-pattern.json"), config);
  await assert.rejects(read(manifest), {code: "ENOENT"});
  await assert.rejects(read(".repo-pattern/lock.json"), {code: "ENOENT"});
});
