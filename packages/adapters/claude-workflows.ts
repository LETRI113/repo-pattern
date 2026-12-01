import { readFileState, type FileState } from "../core/fs/index.ts";
import type { DesiredFile, Manifest } from "../core/model.ts";
import type { Plan } from "../core/planner.ts";

function counterpart(path: string) {
  const command = /^\.claude\/commands\/([^/]+)\.md$/.exec(path);
  if (command) return ".claude/skills/" + command[1] + "/SKILL.md";
  const skill = /^\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
  if (skill) return ".claude/commands/" + skill[1] + ".md";
}

export async function validateClaudePlan(root: string, files: DesiredFile[], plan: Plan, disk: Map<string, FileState | null>, manifest?: Manifest) {
  if (manifest?.hosts.includes("claude") && manifest.packs.ecc?.delivery === "standalone") {
    await checkStandalonePlugin(root, plan, disk);
  }
  const writes = new Map(plan.writes.map(write => [write.path, write]));
  const desired = new Set(files.map(file => file.path));
  const steps = new Map(plan.steps.map(step => [step.path, step]));
  for (const file of files) {
    if (file.host !== "claude") continue;
    const other = counterpart(file.path);
    if (!other) continue;
    const step = steps.get(file.path);
    if (!step || step.action === "conflict") continue;
    if (!disk.has(other)) disk.set(other, await readFileState(root, other));
    // This operation may remove the old command while installing its replacement skill.
    const write = writes.get(other);
    if (write ? write.bytes === null : !desired.has(other) && !disk.get(other)) continue;
    step.action = "conflict";
    step.reason = "Claude slash name also registered by " + other;
  }
}


// The merge removes ledger-owned settings before this check. A remaining activation belongs to the project.
async function checkStandalonePlugin(root: string, plan: Plan, disk: Map<string, FileState | null>) {
  const path = ".claude/settings.json";
  const step = plan.steps.find(entry => entry.path === path);
  if (step?.action === "conflict") return;
  if (!disk.has(path)) disk.set(path, await readFileState(root, path));
  const write = plan.writes.find(entry => entry.path === path);
  const bytes = write ? write.bytes : disk.get(path)?.bytes;
  if (!bytes) return;
  let reason: string;
  try {
    const settings = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (settings?.enabledPlugins?.["ecc@ecc"] !== true) return;
    reason = "Project setting enabledPlugins.ecc@ecc enables the plugin while standalone ECC is selected";
  } catch { reason = "Invalid Claude settings object in " + path; }
  if (step) Object.assign(step, {action:"conflict", reason});
  else plan.steps.push({path, action:"conflict", reason});
}
