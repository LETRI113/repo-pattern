import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { devNull } from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { contained, makeParents, readFileState } from "../core/fs/index.ts";
import { applyTransaction } from "../core/transaction/index.ts";
import { LockSchema, lockPath, ManifestSchema, manifestPath } from "../core/model.ts";
import { selectGitPin } from "./selection.ts";
import { gstackPin, gstackRuntime, verifyInstallation } from "./gstack.ts";

export async function prepareGstack(root: string, sourceRoot: string, options: {offline:boolean; dryRun:boolean; revision?:string}) {
  const manifest = await readFileState(root,manifestPath);
  if (!manifest) throw new Error("Initialize a manifest with packs.gstack enabled first.");
  const model = ManifestSchema.parse(JSON.parse(manifest.bytes.toString("utf8")));
  if (!model.packs.gstack || !model.hosts.includes("claude")) throw new Error("Preparing gstack requires the Claude host and packs.gstack enabled.");
  const lock = await readFileState(root,lockPath);
  const lockedSources = lock ? LockSchema.parse(JSON.parse(lock.bytes.toString("utf8"))).sources : undefined;
  const {revision} = selectGitPin(gstackPin, {offline:options.offline, lockedSources,
    update:options.revision ? {pack:"gstack", revision:options.revision} : undefined});
  const base = gstackRuntime(revision), pointer = base + "/current.json";
  const current = await readFileState(root,pointer);
  if (current || (!options.revision && await readFileState(root,".repo-pattern/gstack/state.json"))) {
    let install = root;
    let expected: string | undefined;
    if (current) {
      const {instance,integrity} = JSON.parse(current.bytes.toString("utf8"));
      if (typeof instance !== "string" || !/^build-[a-zA-Z0-9]{6}$/.test(instance)) throw new Error("Invalid gstack runtime pointer");
      if (typeof integrity !== "string" || !/^[a-f0-9]{64}$/.test(integrity)) throw new Error("Invalid gstack runtime digest");
      expected = integrity;
      install = await contained(root,base + "/" + instance);
      if (!(await fs.lstat(install)).isDirectory()) throw new Error("Invalid gstack installation directory");
    }
    const {integrity} = await verifyInstallation(install,revision);
    if (expected && expected !== integrity) throw new Error("Prepared gstack binaries changed");
    return {status:0,steps:[{action:"skip",path:current ? base : ".claude/skills/gstack"}],findings:[]};
  }
  if (options.offline) throw new Error("No prepared offline gstack runtime for " + revision);
  if (options.dryRun) return {status:0,steps:[{action:"prepare",path:base}],findings:[]};
  await makeParents(root,pointer);
  const install = await fs.mkdtemp(path.join(await contained(root,base),"build-"));
  const home = path.join(install,"installer-home");
  await fs.mkdir(home,{mode:0o700});
  try {
    const env = {PATH:process.env.PATH, HOME:home, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:devNull,
      GIT_TERMINAL_PROMPT:"0", GIT_ALLOW_PROTOCOL:"https", ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {})};
    await promisify(execFile)(process.execPath,[path.join(sourceRoot,"src/gstack/prepare-isolated.mjs"),revision],{cwd:install,env});
    const {integrity} = await verifyInstallation(install,revision);
    await applyTransaction(root,[{path:pointer,before:null,bytes:Buffer.from(JSON.stringify({instance:path.basename(install),integrity})+"\n"),
      mode:0o600}],{inputs:new Map([[manifestPath,manifest],[lockPath,lock]])});
  } catch (error) {
    // A recovery journal may still reference this instance. Keep it available for inspection.
    throw new Error("gstack preparation failed. Build retained at " + install + ". " + (error instanceof Error ? error.message : String(error)));
  }
  return {status:0,steps:[{action:"prepared",path:base}],findings:[]};
}
