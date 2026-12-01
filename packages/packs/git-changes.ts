import type { SourcePin } from "../core/model.ts";
import { readFileState } from "../core/fs/index.ts";
import { pinnedInventory, type Inventory } from "./git-tree.ts";

export interface GitChanges {
  pack: string;
  from: string;
  to: string;
  files: { path: string; change: "added" | "modified" | "deleted" }[];
}

async function checkoutPath(root: string, pin: SourcePin) {
  if (pin.name === "ecc") return ".repo-pattern/cache/ECC";
  if (/^skill:[a-z0-9][a-z0-9_-]*$/.test(pin.name)) return ".repo-pattern/cache/skills/" + pin.name.slice(5);
  if (pin.name !== "gstack") throw new Error("Unknown Git pack: " + pin.name);
  const base = ".repo-pattern/runtime/gstack/" + pin.revision;
  const pointer = await readFileState(root, base + "/current.json");
  if (!pointer) return ".claude/skills/gstack";
  const { instance } = JSON.parse(pointer.bytes.toString("utf8"));
  if (typeof instance !== "string" || !/^build-[a-zA-Z0-9]{6}$/.test(instance)) throw new Error("Invalid gstack runtime pointer");
  return base + "/" + instance + "/.claude/skills/gstack";
}

export async function compareGitPins(root: string, from: SourcePin, to: SourcePin, offline: boolean, observed?: Inventory): Promise<GitChanges> {
  if (from.source !== to.source || from.name !== to.name) throw new Error("Source identity changed for " + to.name);
  if (![from, to].every(pin => /^[a-f0-9]{40}$/.test(pin.revision))) throw new Error("Expected immutable Git revisions for " + to.name);
  const tree = async (pin: SourcePin) => pinnedInventory(root, await checkoutPath(root, pin), pin, offline);
  const before = await tree(from);
  const after = observed ?? await tree(to);
  const files: GitChanges["files"] = [];
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (!before.has(path)) files.push({ path, change: "added" });
    else if (!after.has(path)) files.push({ path, change: "deleted" });
    else if (before.get(path) !== after.get(path)) files.push({ path, change: "modified" });
  }
  return { pack: to.name, from: from.revision, to: to.revision, files };
}
