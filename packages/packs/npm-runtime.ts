import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { contained, readFileState, statIfPresent } from "../core/fs/index.ts";
import { jsonBytes } from "../core/model.ts";
import { npmManifest, runNpm, runtimePath, type NpmRuntime } from "./npm-lock.ts";

function fileChecksum(file: string, relative: string, buffer: Buffer) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(file, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Unexpected file type in npm runtime");
    const content = createHash("sha256");
    for (;;) {
      const count = readSync(fd, buffer);
      if (!count) break;
      content.update(buffer.subarray(0, count));
    }
    return [relative, stat.mode & 0o111, content.digest("hex")];
  } finally { closeSync(fd); }
}

// The CLI verifies these small files in receipt order. A bounded, reusable read
// buffer avoids allocating an async stream and scheduling several jobs per file.
function treeDigest(root: string) {
  const directory = path.join(root, "node_modules");
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid runtime node_modules directory");
  const modules = realpathSync(directory);
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  function visit(dir: string) {
    const entries = readdirSync(path.join(root, dir), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const rel = path.posix.join(dir, entry.name);
      const absolute = path.join(root, rel);
      if (entry.isDirectory()) {
        if (!lstatSync(absolute).isDirectory()) throw new Error("Invalid npm runtime directory");
        digest.update(JSON.stringify([rel, "dir"]));
        visit(rel);
      } else if (entry.isFile()) {
        digest.update(JSON.stringify(fileChecksum(absolute, rel, buffer)));
      } else if (entry.isSymbolicLink()) {
        if (!realpathSync(absolute).startsWith(modules + path.sep)) throw new Error("External symlink in npm runtime");
        digest.update(JSON.stringify([rel, "symlink", readlinkSync(absolute)]));
      } else throw new Error("Unexpected file type in npm runtime");
    }
  }
  visit("node_modules");
  return digest.digest("hex");
}

async function compatibleInstallation(dir: string, runtime: NpmRuntime) {
  const receipt = await readFileState(dir,"receipt.json");
  const saved = receipt && JSON.parse(receipt.bytes.toString());
  if (!saved || saved.lock !== runtime.digest || typeof saved.platform !== "string" || typeof saved.arch !== "string" ||
      typeof saved.abi !== "string" || !/^\d+$/.test(saved.abi) || saved.tree !== treeDigest(dir)) {
    throw new Error("Installed MCP runtime differs from its receipt. Move the runtime directory aside and apply again: " + runtimePath(runtime));
  }
  if (saved.platform === process.platform && saved.arch === process.arch && saved.abi === process.versions.modules) return true;
  // Replacement takes the entire installation. Check files outside the receipted node_modules first.
  const entries = await fs.readdir(dir);
  const manifest = await readFileState(dir, "package.json");
  const lock = await readFileState(dir, "package-lock.json");
  const originalReceipt = jsonBytes({lock:saved.lock,platform:saved.platform,arch:saved.arch,abi:saved.abi,tree:saved.tree});
  if (entries.length !== 4 || !manifest?.bytes.equals(jsonBytes(npmManifest(runtime.name, runtime.pkg, runtime.version))) ||
      !lock?.bytes.equals(Buffer.from(runtime.lock)) || !receipt?.bytes.equals(originalReceipt)) {
    throw new Error("Modified MCP installation retained: " + runtimePath(runtime));
  }
  return false;
}

export async function runtimeReady(root: string, runtime: NpmRuntime) {
  const dir = await contained(root,runtimePath(runtime));
  const stat = await statIfPresent(dir);
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error("Invalid MCP runtime directory: " + runtime.name);
  return compatibleInstallation(dir, runtime);
}

export function npmRuntimePublication(runtime: NpmRuntime, offline: boolean) {
  return {path:runtimePath(runtime), async canReplace(dir: string) {
    return !(await compatibleInstallation(dir, runtime));
  }, async stage(dir: string) {
    await fs.writeFile(path.join(dir,"package.json"),jsonBytes(npmManifest(runtime.name,runtime.pkg,runtime.version)));
    await fs.writeFile(path.join(dir,"package-lock.json"),runtime.lock);
    await runNpm(dir,["ci"],offline);
    if (!await readFileState(dir,runtime.binary)) throw new Error("Missing binary after npm ci: " + runtime.binary);
    const tree = treeDigest(dir);
    await fs.writeFile(path.join(dir,"receipt.json"),jsonBytes({lock:runtime.digest,platform:process.platform,arch:process.arch,abi:process.versions.modules,tree}),{flag:"wx"});
  }};
}
