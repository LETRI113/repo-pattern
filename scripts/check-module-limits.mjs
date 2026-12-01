import fs from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function listModules(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return listModules(target);
    return entry.isFile() && /\.(?:mjs|ts)$/.test(entry.name) ? [target] : [];
  }));
  return files.flat();
}

function limitFor(file, projectRoot) {
  const relative = path.relative(projectRoot, file).split(path.sep).join("/");
  if (relative.startsWith("packages/") && relative.endsWith(".ts")) return 400;
  if (relative === "src/ecc/rules.mjs") return 300;
  if (relative === "src/ecc/ecc-sync-transaction.mjs") return 600;
  if (relative.startsWith("src/ecc/ecc-") && relative.endsWith(".mjs")) return 300;
  return null;
}

function overlongFunctions(relative, source) {
  const file = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true);
  const failures = [];
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body) {
      const first = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
      const last = file.getLineAndCharacterOfPosition(node.end - 1).line;
      const lines = last - first + 1;
      if (lines >= 50) {
        const name = node.name?.getText(file) ?? "anonymous function";
        failures.push(`${relative}:${first + 1}: ${name} has ${lines} lines (maximum 49)`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return failures;
}

export async function checkModuleLimits({ projectRoot = root } = {}) {
  const directories = [path.join(projectRoot, "src", "ecc"), path.join(projectRoot, "packages")];
  const candidates = (await Promise.all(directories.map(listModules))).flat();
  const failures = [];
  for (const file of new Set(candidates)) {
    const relative = path.relative(projectRoot, file).split(path.sep).join("/");
    const limit = limitFor(file, projectRoot);
    if (limit === null) continue;
    const source = await fs.readFile(file, "utf8");
    if (relative.startsWith("packages/") && relative.endsWith(".ts") && !relative.endsWith(".test.ts")) {
      failures.push(...overlongFunctions(relative, source));
    }
    const lines = source.split("\n").length;
    if (lines > limit) failures.push(`${relative}: ${lines} lines exceeds ${limit}-line limit`);
  }
  if (failures.length) throw new Error(`Module size limit failed:\n${failures.join("\n")}`);
  return "Module size limits passed";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    console.log(await checkModuleLimits());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
