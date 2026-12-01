import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const binary = fileURLToPath(new URL("../../bin/repo-pattern.mjs", import.meta.url));
const manifest = fileURLToPath(new URL("../../package.json", import.meta.url));

test("CLI help, version and migration guidance follow the release version without changing the workspace", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "rp-release-help-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const project = path.join(temp, "project");
  await fs.mkdir(project);
  const preload = path.join(temp, "version.cjs");
  // Node shares the JSON module object between require and ESM imports. Only the child sees this version.
  await fs.writeFile(preload, `require(${JSON.stringify(manifest)}).version = process.env.FIXTURE_VERSION;\n`);

  function run(version, ...args) {
    const result = spawnSync(process.execPath, ["--require", preload, binary, ...args], {
      cwd: project,
      env: { ...process.env, HOME: temp, USERPROFILE: temp, FIXTURE_VERSION: version },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    return result;
  }

  assert.match(run("1.2.8", "--help").stdout, /--setup-pipeline/);
  for (const version of ["2.0.0", "2.1.0"]) {
    const shown = run(version, "--version");
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout.trim(), "repo-pattern " + version);
    const help = run(version);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /init.*migrate/);
    assert.equal(help.stdout.includes("Deprecated 2.0 alias"), version === "2.0.0");
  }

  const setupHelp = run("2.0.0", "setup", "--help");
  assert.equal(setupHelp.status, 0, setupHelp.stderr);
  assert.match(setupHelp.stdout, /repo-pattern setup .*--dry-run/);
  assert.match(setupHelp.stdout, /repo-pattern migrate/);
  assert.match(run("2.0.0", "audit", "-h").stdout, /repo-pattern doctor/);
  assert.match(run("2.0.0", "plan", "--help").stdout, /plan.*apply.*uninstall/);
  const retired = run("2.1.0", "setup", "--json");
  assert.equal(retired.status, 1, retired.stderr);
  assert.match(JSON.parse(retired.stdout).findings.join(" "), /removed in 2\.1/);
  const legacy = run("2.0.0", "rules");
  assert.equal(legacy.status, 1, legacy.stderr);
  assert.match(legacy.stderr, /run migrate/);
  assert.deepEqual(await fs.readdir(project), []);

  await fs.writeFile(path.join(project, "repo-pattern.config.json"), "{}\n");
  for (const version of ["1.2.8", "2.0.0"]) {
    const conflict = run(version, "rules", "--json");
    assert.equal(conflict.status, 2, conflict.stderr);
    assert.match(JSON.parse(conflict.stdout).findings.join(" "), /plan, apply or uninstall/);
  }
  assert.deepEqual(await fs.readdir(project), ["repo-pattern.config.json"]);
  assert.equal(await fs.readFile(path.join(project, "repo-pattern.config.json"), "utf8"), "{}\n");
});
