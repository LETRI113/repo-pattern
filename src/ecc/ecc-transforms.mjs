const WORKFLOW_PATH = "`.claude/rules/workflow.md`";
const WORKFLOW_NOTE = `> Use ${WORKFLOW_PATH} to decide when the guidance below applies.`;

const OLD_AGENT_NOTE = "> Follow `.claude/rules/workflow.md` (**Inline First**): handle direct lookups, small edits, and localized checks inline; delegate below for multi-file or complex tasks.";
const OLD_DEVELOPMENT_NOTE = "> Scope: Apply the multi-step pipeline below to non-trivial or multi-file features; for small single-file fixes, stay **Inline First** per `.claude/rules/workflow.md`.";

function referenceWorkspaceWorkflow(content, headingPattern, previousNote) {
  const heading = headingPattern.exec(content);
  if (!heading) return content;

  const sectionEnd = heading.index + heading[0].length;
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const afterHeading = content.slice(sectionEnd).replace(/^(?:\r?\n)+/, "");
  const [firstLine] = afterHeading.split(/\r?\n/, 1);
  if (firstLine === WORKFLOW_NOTE) return content;

  const body = firstLine === previousNote
    ? afterHeading.slice(previousNote.length).replace(/^(?:\r?\n)+/, "")
    : afterHeading;
  return [content.slice(0, sectionEnd), "", WORKFLOW_NOTE, "", body].join(newline);
}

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
  return referenceWorkspaceWorkflow(updated, /^## Immediate Agent Usage(?=\r?$)/m, OLD_AGENT_NOTE);
}

export function transformStandaloneRule(rulePack, fileName, content) {
  if (rulePack === "common" && fileName === "agents.md") {
    return transformStandaloneAgentsRule(content);
  }
  if (rulePack === "common" && fileName === "development-workflow.md") {
    return referenceWorkspaceWorkflow(content, /^# Development Workflow(?=\r?$)/m, OLD_DEVELOPMENT_NOTE);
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
  if (fileName === "code-review.md") {
    updated = updated
      .replace("runs validation, posts review.", "runs validation and reports findings to the user.")
      .replace(/^Post the review to GitHub:$/m, "Return the report in chat by default. Run the GitHub publication steps below only when the user explicitly requests posting the review. Otherwise continue to the output phase.");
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
