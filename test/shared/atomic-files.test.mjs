import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendGitignoreLine, copyRecursiveWithProgress, isTracked, readJson, writeIfMissing, writeJson } from "../../src/shared/fs-utils.mjs";

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("only one concurrent writer creates a missing workspace file", async t => {
  const file = path.join(await directory(t), "instructions.md");
  const contents = Array.from({ length: 8 }, (_, i) => `User ${i}\n`);
  const results = await Promise.all(contents.map(content => writeIfMissing(file, content)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await fs.readFile(file, "utf8"), contents[results.indexOf(true)]);
});

test("workspace writes reject a symlink ancestor and JSON diagnostics identify the input", async t => {
  const root = await directory(t);
  const directoryPath = path.join(root, "original");
  const link = path.join(root, "alias");
  await fs.mkdir(directoryPath);
  await fs.symlink(directoryPath, link, "dir");
  const source = path.join(root, "source.txt");
  await fs.writeFile(source, "sentinel");
  for (const operation of [
    () => writeJson(path.join(link, "settings.json"), {}),
    () => writeIfMissing(path.join(link, "instructions.md"), ""),
    () => copyRecursiveWithProgress(source, path.join(link, "copy")),
    () => appendGitignoreLine(link, ".claude/")
  ]) await assert.rejects(operation, /symlink/);
  assert.deepEqual(await fs.readdir(directoryPath), []);
  await assert.rejects(readJson(source), error => error instanceof SyntaxError && error.message.includes(source) && !error.message.includes("sentinel"));
});

test("tracking checks distinguish a missing repository from a missing Git executable", async t => {
  const root = await directory(t);
  assert.equal(isTracked(root, "file.txt"), false);
  await fs.mkdir(path.join(root, ".git"));
  assert.throws(() => isTracked(root, "file.txt"), /Cannot determine Git tracking/);
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = root;
    assert.throws(() => isTracked(root, "file.txt"), /Cannot determine Git tracking/);
  } finally { process.env.PATH = previousPath; }
});
