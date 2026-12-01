import path from "node:path";
import { pathToFileURL } from "node:url";
import { describeDiff, type ConflictReview, type Choice } from "../core/conflict-review.ts";
import { OPTIONAL_SKILLS } from "../../src/optional-skill-registry.mjs";
import { defaultManifest, ManifestSchema, type Manifest } from "../core/model.ts";

interface Option { label: string; value: string; description?: string }
interface Prompt {
  askText(message: string, options: { initial: string }): Promise<string>;
  askConfirm(message: string, defaultYes: boolean): Promise<boolean>;
  selectOne(options: { message: string; options: (string | Option)[]; initialValue: string }): Promise<string>;
  selectMany(options: { message: string; options: (string | Option)[]; initialValues: string[] }): Promise<string[]>;
}

export async function terminalPrompts(sourceRoot: string): Promise<Prompt> {
  return import(pathToFileURL(path.join(sourceRoot, "src/ui/prompt.mjs")).href);
}

export async function chooseHosts(requested?: Manifest["hosts"], prompt?: Prompt) {
  if (requested || !prompt) return requested ?? ["claude", "codex"] as Manifest["hosts"];
  const choices = ["claude", "codex"];
  for (;;) {
    const selected = await prompt.selectMany({ message: "Select at least one project host", options: choices, initialValues: choices });
    if (selected.length) return ManifestSchema.shape.hosts.parse(selected);
  }
}

export async function chooseManifest(hosts: Manifest["hosts"], prompt?: Prompt, preparingManifest = true) {
  const manifest = defaultManifest(hosts);
  if (!prompt) return manifest;
  manifest.instructions = await prompt.askText("Shared project instructions", { initial: manifest.instructions });
  manifest.policy = ManifestSchema.shape.policy.parse(await prompt.selectOne({
    message: "Project permission policy", initialValue: manifest.policy, options: ["inherit", "standard", "strict"]
  }));
  const options: Option[] = [{ value: "ecc", label: "ECC standalone", description: "Install the common rule pack" }];
  if (preparingManifest && hosts.includes("claude")) {
    options.push({ value: "gstack", label: "gstack", description: "Run prepare-gstack after init to build the runtime" });
  }
  for (const skill of OPTIONAL_SKILLS) options.push({
    value: "skill:" + skill.value, label: skill.label, description: skill.description
  });
  const packs = await prompt.selectMany({ message: "Select optional packs", initialValues: [], options });
  if (packs.includes("ecc")) manifest.packs.ecc = { delivery: "standalone", rules: ["common"], allAgents: false };
  if (packs.includes("gstack")) manifest.packs.gstack = true;
  manifest.packs.skills = packs.filter(pack => pack.startsWith("skill:")).map(pack => pack.slice(5));
  return manifest;
}

export async function chooseConflict(prompt: Prompt, review: ConflictReview): Promise<Choice> {
  for (;;) {
    const choice = await prompt.selectOne({
      message: review.path + "\n" + review.reason,
      initialValue: "keep",
      options: [
        { value: "keep", label: "Keep current file" },
        { value: "backup", label: "Replace with backup" },
        { value: "diff", label: "Inspect private diff" }
      ]
    });
    if (choice === "keep" || choice === "backup") return choice;
    console.error(describeDiff(review.before, review.after));
  }
}
