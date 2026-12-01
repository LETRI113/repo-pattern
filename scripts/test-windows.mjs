import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";

// CI exercises these two suites separately with the installed tarball on every OS.
const packedSuites = new Set(["cli-e2e.test.mjs", "setup-version.test.mjs"]);
const directory = path.join("test", "v2");
const suites = (await readdir(directory, {withFileTypes: true}))
  .filter(entry => entry.isFile() && /\.test\.(?:mjs|ts)$/.test(entry.name) && !packedSuites.has(entry.name))
  .map(entry => path.join(directory, entry.name))
  .sort();
const args = ["--import", "tsx", "--test", "test/shared/project-detect.test.mjs",
  "packages/core/transaction/transaction.test.ts", ...suites];
const result = spawnSync(process.execPath, args, {stdio: "inherit"});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
