export function transformStandaloneAgentsRule(content) {
  let updated = content.replace(
    /ECC agents come either from the `ecc@ecc` plugin[\s\S]*?They are invoked through the Agent tool with that `subagent_type`:/,
    "ECC agents are installed locally in `.claude/agents/` using bare names (`<name>`). Invoke them without the `ecc:` plugin prefix:"
  );
  updated = updated
    .replaceAll("`ecc:planner`", "`planner`")
    .replaceAll('"ecc:planner"', '"planner"')
    .replace(/\*\*ecc:([a-z0-9-]+)\*\*/g, "**$1**")
    .replace(/^\| ecc:([a-z0-9-]+) \|/gm, "| $1 |")
    .replace(/^For the full roster[^\n]*\n?/gm, "");
  if (updated.includes("## Immediate Agent Usage") && !updated.includes("Inline First")) {
    updated = updated.replace(
      "## Immediate Agent Usage",
      "## Immediate Agent Usage\n\n> Follow `.claude/rules/workflow.md` (**Inline First**): handle direct lookups, small edits, and localized checks inline; delegate below for multi-file or complex tasks."
    );
  }
  return updated;
}

export function transformStandaloneWebRule(content, selectedRules = []) {
  const dropPatterns = new Set();
  if (selectedRules.includes("react") || selectedRules.includes("typescript")) {
    dropPatterns.add("**/*.tsx");
    dropPatterns.add("**/*.jsx");
  }
  if (selectedRules.includes("vue") || selectedRules.includes("nuxt")) {
    dropPatterns.add("**/*.vue");
  }
  if (dropPatterns.size === 0 || !content.startsWith("---")) return content;
  return content.replace(/^(---\r?\n[\s\S]*?\r?\n---)/, (frontmatter) => {
    const lines = frontmatter.split(/\r?\n/);
    const filtered = lines.filter((line) => {
      const match = line.match(/^\s*-\s*["']?([^"']+)["']?\s*$/);
      return !match || !dropPatterns.has(match[1]);
    });
    const remainingPaths = filtered.filter((line) => /^\s*-\s+/.test(line));
    return remainingPaths.length > 0 ? filtered.join("\n") : frontmatter;
  });
}

export function transformStandaloneRule(rulePack, fileName, content, selectedRules = []) {
  if (rulePack === "common" && fileName === "agents.md") {
    return transformStandaloneAgentsRule(content);
  }
  if (rulePack === "common" && fileName === "development-workflow.md" && !content.includes("Inline First")) {
    return content.replace(
      /^# Development Workflow\r?\n/,
      "# Development Workflow\n\n> Scope: Apply the multi-step pipeline below to non-trivial or multi-file features; for small single-file fixes, stay **Inline First** per `.claude/rules/workflow.md`.\n"
    );
  }
  if (rulePack === "web") {
    return transformStandaloneWebRule(content, selectedRules);
  }
  return content;
}

export function transformStandaloneCommand(fileName, content, { agents = [], commands = [] } = {}) {
  let updated = content;
  const agentSet = new Set(agents);
  const commandSet = new Set(commands);
  if (fileName === "prp-implement.md") {
    updated = updated.replace(/^\| In a git worktree for this feature \| Use the worktree \|\r?\n?/gm, "");
  }
  if (fileName === "review-pr.md") {
    for (const optionalAgent of ["comment-analyzer", "code-simplifier"]) {
      if (!agentSet.has(`${optionalAgent}.md`)) {
        updated = updated
          .replace(new RegExp(`^[ \\t]*-[ \\t]+\`${optionalAgent}\`\\r?\\n?`, "gm"), "")
          .replace(new RegExp(`,[ \\t]*${optionalAgent}`, "g"), "");
      }
    }
    if (!commandSet.has("orch-review.md")) {
      updated = updated.replace(/;\s*for the adversarially-verified Workflow pass use \/orch-review, and\s*/g, "; ");
    }
  }
  if (fileName === "code-review.md" && !commandSet.has("orch-review.md")) {
    updated = updated.replace(/,\s*and for the adversarially-verified Workflow pass use \/orch-review(?=[.;\n])/g, "");
  }
  if (fileName === "plan.md") {
    if (!commandSet.has("multi-plan.md")) {
      updated = updated.replace(/\s*for a dual-model \([^)]+\) plan use \/multi-plan(?:, and)?/g, "");
    }
    if (!commandSet.has("plan-canvas.md")) {
      updated = updated.replace(/\s*for visual annotate-and-approve review of the resulting plan use \/plan-canvas/g, "");
    }
  }
  return updated;
}

export function transformStandaloneSkillFile(relativePath, content) {
  if (!relativePath.endsWith(".md")) return content;
  return content.replaceAll("rules/common/", ".claude/rules/ecc/common/");
}
