import { OPTIONAL_SKILLS } from "../../src/optional-skill-registry.mjs";
import type { Manifest } from "../core/model.ts";
import type { Output } from "../adapters/output.ts";
import { readPackTree } from "./git-tree.ts";

import { selectGitPin, type PackOptions } from "./selection.ts";

export async function renderOptionalSkills(root: string, manifest: Manifest, out: Output, options: PackOptions): Promise<Record<string, Record<string, unknown>>> {
  const enabledPlugins: Record<string, unknown> = {};
  const extraKnownMarketplaces: Record<string, unknown> = {};
  for (const name of [...manifest.packs.skills].sort()) {
    const skill = OPTIONAL_SKILLS.find(s => s.value === name);
    if (!skill) throw new Error(`Unknown optional skill pack: ${name}`);
    const pin = selectGitPin({ name: "skill:" + name, source: skill.source, revision: skill.revision }, options);
    out.result.sources.push(pin);
    const hosts = manifest.hosts.filter(host => host !== "claude" || !skill.plugin);
    if (skill.plugin && manifest.hosts.includes("claude")) {
      enabledPlugins[skill.plugin.name + "@" + skill.plugin.marketplace] = true;
      extraKnownMarketplaces[skill.plugin.marketplace] = { source: { source: "git", url: pin.source, ref: pin.revision } };
    }
    if (!hosts.length) continue;
    const prefix = skill.sourceDir || skill.sourceSubdir || "";
    const dest = (p: string) => {
      if (prefix && !p.startsWith(prefix + "/")) return null;
      const relative = prefix ? p.slice(prefix.length + 1) : p;
      if (skill.includePaths && !skill.includePaths.some(allowed => relative === allowed || relative.startsWith(allowed + "/"))) return null;
      if (skill.sourceDir && !skill.installedDirs.includes(relative.split("/")[0])) return null;
      return skill.sourceDir ? relative : skill.destName + "/" + relative;
    };
    const selection = JSON.stringify(["skill-v1", prefix, skill.includePaths, skill.sourceDir, skill.installedDirs]);
    const files = await readPackTree(root, ".repo-pattern/cache/skills/" + name, pin, p => dest(p) !== null,
      options.offline, options.rememberPack, selection, options.inspectTree);
    for (const dir of skill.installedDirs) {
      if (!files.some(f => dest(f.path) === dir + "/SKILL.md")) throw new Error(`Missing ${dir}/SKILL.md in pinned ${name}`);
    }
    for (const host of hosts) {
      for (const file of files) out.add((host === "claude" ? ".claude/" : ".agents/") + "skills/" + dest(file.path),
        "repo-pattern:skill:" + name, host, file.bytes, "file", file.mode);
    }
  }
  return Object.keys(enabledPlugins).length ? { enabledPlugins, extraKnownMarketplaces } : {};
}
