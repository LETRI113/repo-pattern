import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function legacyTestArgs() {
  const groups = await fs.readdir("test", { withFileTypes: true });
  const files = [];
  for (const group of groups) {
    if (!group.isDirectory() || ["fixtures", "v2"].includes(group.name)) continue;
    const directory = path.join("test", group.name);
    for (const name of await fs.readdir(directory)) {
      if (name.endsWith(".test.mjs")) files.push(path.join(directory, name));
    }
  }
  if (!files.length) throw new Error("No v1 tests found under test/");
  return ["--test", "--test-concurrency=1", ...files.sort()];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = spawnSync(process.execPath, await legacyTestArgs(), { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
