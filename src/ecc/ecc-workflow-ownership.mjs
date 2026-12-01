import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertDirectory, assertRegularFile, lstatIfPresent } from "./ecc-workspace-transaction.mjs";

const defaultWorkflow = fileURLToPath(new URL("../../.claude.example/rules/workflow.md", import.meta.url));
const skillSlug = /^[a-z0-9][a-z0-9_-]*$/;
const commandPath = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md$/;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function checkedNames(values, pattern, label) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((item) =>
    typeof item !== "string" || !pattern.test(item) || item.split("/").some((part) => windowsDevice.test(part)))) {
    throw new Error(`Invalid ECC ${label} name in lock or source.`);
  }
  if (new Set(values.map((value) => value.toLowerCase())).size !== values.length) {
    throw new Error(`Duplicate ECC ${label} name.`);
  }
  return values;
}

export async function assertCommandInventory(directory, lockedNames, exact = false) {
  checkedNames(lockedNames, commandPath, "command");
  await assertDirectory(directory);
  if (!await lstatIfPresent(directory)) {
    if (exact && lockedNames.length) throw new Error("Missing ECC commands directory.");
    return;
  }
  const allowed = new Set(lockedNames);
  const directories = new Set();
  for (const name of allowed) {
    let parent = path.posix.dirname(name);
    while (parent !== ".") {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  async function visit(relative) {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory() && directories.has(name)) await visit(name);
      else if (!entry.isFile() || !allowed.delete(name)) throw new Error(`ECC ownership conflict: .claude/commands/${name}`);
    }
  }
  await visit("");
  if (exact && allowed.size) throw new Error("Missing locked ECC command.");
}

export async function hasManagedCommandInventory(target, ecc) {
  if (ecc?.workflowsSyncedBy !== "repo-pattern-auto-cache") return false;
  try {
    const names = checkedNames(ecc.appliedCommands, commandPath, "command");
    if (!names.length) return false;
    await assertDirectory(path.join(target, ".claude"));
    await assertCommandInventory(path.join(target, ".claude", "commands"), names, true);
    return true;
  } catch {
    return false;
  }
}

export async function planWorkflowChanges({ target, previous = {}, commands = [], skills = [], standalone = false, sourceRoot }) {
  const previousSkills = checkedNames(previous.appliedSkills, skillSlug, "skill");
  const previousCommands = checkedNames(previous.appliedCommands, commandPath, "command");
  const nextSkills = checkedNames(skills, skillSlug, "skill");
  checkedNames(commands, commandPath, "command");
  const owned = previous.workflowsSyncedBy === "repo-pattern-auto-cache";
  if (!owned && (previousCommands.length || previousSkills.length)) throw new Error("ECC workflow inventory has no managed source.");
  const skillsDir = path.join(target, ".claude", "skills");
  if (previousSkills.length || nextSkills.length) await assertDirectory(skillsDir);
  for (const name of new Set([...previousSkills, ...nextSkills])) {
    const dest = path.join(skillsDir, name);
    await assertDirectory(dest);
    if (!previousSkills.includes(name) && await lstatIfPresent(dest)) throw new Error(`ECC ownership conflict: .claude/skills/${name}`);
  }
  const commandsDir = path.join(target, ".claude", "commands");
  const changeCommands = commands.length > 0 || previousCommands.length > 0;
  if (changeCommands || (owned && await lstatIfPresent(commandsDir))) await assertCommandInventory(commandsDir, previousCommands);

  const workflowPath = path.join(target, ".claude", "rules", "workflow.md");
  const template = sourceRoot ? path.join(sourceRoot, ".claude.example", "rules", "workflow.md") : defaultWorkflow;
  const workflow = standalone ? await fs.readFile(template) : null;
  const existing = await assertRegularFile(workflowPath);
  if (existing && (standalone || owned)) {
    const current = await fs.readFile(workflowPath);
    const expected = previous.workflowSha256 || hash(workflow ?? await fs.readFile(template));
    if (!owned || hash(current) !== expected) throw new Error("ECC ownership conflict: .claude/rules/workflow.md");
  }
  return {
    previousSkills, skillsDir, commandsDir, changeCommands, workflowPath, workflow,
    workflowSha256: workflow && hash(workflow),
    changeWorkflow: standalone || (owned && Boolean(existing)),
    backups: [
      ...(changeCommands ? [".claude/commands"] : []),
      ...(owned && existing ? [".claude/rules/workflow.md"] : []),
      ...previousSkills.map((name) => `.claude/skills/${name}`)
    ]
  };
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
