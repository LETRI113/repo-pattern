import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { z } from "zod";
import type { Output } from "../adapters/output.ts";
import type { Manifest } from "../core/model.ts";
import { selectGitPin, type PackOptions } from "./selection.ts";
import { assertLocalPublicationsUntracked } from "../core/project-files.ts";
import { checkRelative, contained, readFileState, statIfPresent } from "../core/fs/index.ts";
import { GSTACK_UPSTREAM_COMMIT, isValidGstackCheckout } from "../../src/gstack/gstack.mjs";
import { verifyGstackDocuments } from "../../src/gstack/gstack-documents.mjs";
import { GSTACK_UPSTREAM_OWNER, verifyUpstreamManifest } from "../../src/gstack/gstack-upstream.mjs";

export const gstackPin = {name:"gstack", source:"https://github.com/garrytan/gstack.git", revision:GSTACK_UPSTREAM_COMMIT};
const checkoutRel = ".claude/skills/gstack";
const stateRel = ".repo-pattern/gstack";
const owner = "repo-pattern:gstack";
const publication = z.object({
  version: z.literal(1), owner: z.literal(GSTACK_UPSTREAM_OWNER),
  entries: z.array(z.object({root: z.string().regex(/^\.claude\/skills\/[a-z0-9_-]+$/),
    path:z.string(), type:z.enum(["file","symlink"]), sha256:z.string().regex(/^[0-9a-f]{64}$/),
    target:z.string().optional(), directory:z.boolean().optional()})).min(1)
});
const binaries = ["browse/dist/browse","browse/dist/find-browse","design/dist/design","make-pdf/dist/pdf"];

async function json(root: string, name: string) {
  const file = await readFileState(root, name);
  if (!file) throw new Error("Missing gstack installation record: " + name);
  return JSON.parse(file.bytes.toString("utf8"));
}

function inside(parent: string, file: string) {
  const rel = path.relative(parent, file);
  return !rel || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

async function runtimeEnv(root: string) {
  const checkout = path.join(root, checkoutRel);
  const runtime = path.join(root, ".repo-pattern-runtime");
  const expected: Record<string,string> = {GSTACK_ROOT:checkout, GSTACK_HOME:path.join(runtime,"state"),
    GSTACK_STATE_ROOT:path.join(runtime,"state-root"), PLAYWRIGHT_BROWSERS_PATH:path.join(checkout,".repo-pattern-runtime/chromium")};
  const { env } = await json(root, ".claude/settings.json");
  const render = env?.GSTACK_USER_RENDER_DIR;
  if (render !== undefined) {
    if (typeof render !== "string" || !inside(runtime, render)) throw new Error("Invalid gstack render directory");
    expected.GSTACK_USER_RENDER_DIR = render;
  }
  for (const [key,value] of Object.entries(expected)) {
    const relative = path.relative(root,value).split(path.sep).join("/");
    const directory = await statIfPresent(await contained(root,relative));
    if (env?.[key] !== value || (directory ? !directory.isDirectory() : key !== "GSTACK_HOME")) throw new Error("Invalid local gstack directory for " + key);
  }
  return expected;
}

export async function verifyInstallation(root: string, revision: string) {
  const checkout = await contained(root, checkoutRel);
  const state = await json(root, stateRel + "/state.json");
  if (state.installOwner !== GSTACK_UPSTREAM_OWNER || state.checkout !== path.normalize(checkoutRel) ||
    state.statePath !== path.normalize(stateRel) || state.manifest !== "upstream-manifest.json" ||
    !await isValidGstackCheckout(checkout) || execFileSync("git",["--no-replace-objects","rev-parse","--verify","HEAD^{commit}"],
      {cwd:checkout,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim() !== revision) throw new Error("Missing or incompatible pinned gstack checkout");
  const manifest = publication.parse(await json(root, stateRel + "/upstream-manifest.json"));
  const roots = new Set(manifest.entries.map(e => e.root));
  if (!roots.has(".claude/skills/autoplan") && !roots.has(".claude/skills/_gstack-command")) throw new Error("Missing native gstack publication");
  for (const entry of manifest.entries) {
    checkRelative(entry.path);
    if (entry.type === "symlink") {
      const dest = await fs.realpath(path.join(root,entry.root,entry.path));
      const valid = [checkout, path.join(root,".repo-pattern-runtime/state-root/render"), path.join(root,".repo-pattern-runtime/renders")];
      if (!valid.some(base => inside(base,dest))) throw new Error("Unexpected gstack publication link: " + entry.path);
    }
    if (entry.root === checkoutRel) throw new Error("Invalid gstack publication root");
  }
  const docs = await json(root, stateRel + "/documents.json");
  for (const file of z.array(z.object({path:z.string()})).parse(docs.files)) checkRelative(file.path);
  const errors = [...await verifyUpstreamManifest(root, manifest), ...await verifyGstackDocuments(checkout, docs)];
  if (errors.length) throw new Error(errors.join("\n"));
  const binariesHash = createHash("sha256");
  for (const rel of binaries) {
    const file = await contained(root, checkoutRel + "/" + rel);
    if (!(await fs.lstat(file)).isFile()) throw new Error("Missing gstack binary: " + rel);
    await fs.access(file, constants.X_OK);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const digest = createHash("sha256");
      for await (const chunk of handle.createReadStream({autoClose:false})) digest.update(chunk);
      binariesHash.update(rel + "\0" + digest.digest("hex") + "\n");
    } finally { await handle.close(); }
  }
  const playwright = await readFileState(root, checkoutRel + "/node_modules/playwright/package.json");
  if (!playwright) throw new Error("Missing gstack Playwright dependency");
  return { roots, env:await runtimeEnv(root), integrity:binariesHash.digest("hex") };
}

async function copyPublication(root: string, relative: string, out: Output, parents = new Set<string>()) {
  checkRelative(relative);
  const resolved = await fs.realpath(path.join(root, relative));
  if (!inside(root, resolved) || parents.has(resolved)) throw new Error("Invalid published gstack path: " + relative);
  const resolvedRel = path.relative(root,resolved).split(path.sep).join("/");
  checkRelative(resolvedRel);
  const stat = await fs.lstat(resolved);
  if (stat.isDirectory()) {
    const seen = new Set(parents).add(resolved);
    for (const child of (await fs.readdir(resolved)).sort()) await copyPublication(root, relative + "/" + child, out, seen);
    return;
  }
  const file = await readFileState(root,resolvedRel);
  if (!file) throw new Error("Missing published gstack file: " + relative);
  out.add(relative, owner, "claude", file.bytes, "file", file.mode).machineLocal = true;
}

export function gstackRuntime(revision = GSTACK_UPSTREAM_COMMIT) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid gstack revision");
  return ".repo-pattern/runtime/gstack/" + revision;
}

export async function renderGstack(root: string, manifest: Manifest, out: Output, options: PackOptions = {offline:false}) {
  if (!manifest.packs.gstack) return;
  const pin = selectGitPin(gstackPin, options);
  const {revision} = pin;
  if (manifest.hosts.includes("codex")) out.result.findings.push("codex: the gstack runtime was published for the Claude host.");
  if (!manifest.hosts.includes("claude")) return;
  const base = gstackRuntime(revision);
  const pointer = await readFileState(root, base + "/current.json");
  const isolated = pointer && z.object({instance:z.string().regex(/^build-[a-zA-Z0-9]{6}$/), integrity:z.string().regex(/^[a-f0-9]{64}$/)}).parse(JSON.parse(pointer.bytes.toString("utf8")));
  const legacy = !isolated && await readFileState(root, stateRel + "/state.json");
  if (!isolated && !legacy) throw new Error("Run repo-pattern prepare-gstack --revision " + revision + " to build the pinned private runtime before applying.");
  const installation = isolated ? await contained(root, base + "/" + isolated.instance) : root;
  if (!(await fs.lstat(installation)).isDirectory()) throw new Error("Invalid gstack runtime");
  const {roots,env,integrity} = await verifyInstallation(installation, revision);
  if (isolated && integrity !== isolated.integrity) throw new Error("Prepared gstack binaries changed");
  out.result.sources.push(pin);
  // A migrated v1 install already exposes its native skills. Leave their symlinks and owner intact.
  if (isolated) {
    for (const rel of roots) await copyPublication(installation, rel, out);
    const publications = out.result.files.filter(file => file.owner === owner).map(file => file.path);
    assertLocalPublicationsUntracked(root, ".claude/skills", publications);
    const ignore = out.add(".claude/skills/.gitignore", owner, "claude", "", "block");
    ignore.machineLocal = true;
    ignore.ignoreLocalFiles = publications;
    out.config(".claude/settings.local.json","claude",{env},"json");
  }
}
