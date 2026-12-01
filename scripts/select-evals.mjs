import { execFileSync } from "node:child_process";

function gitFiles(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8" });
  } catch (error) {
    throw new Error(`Cannot inspect changed files with git ${args.join(" ")}: ${error.message}`);
  }
}

function baseRef() {
  for (const ref of ["origin/main", "main", "HEAD"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", ref], { stdio: "ignore" });
      return ref;
    } catch {}
  }
  throw new Error("Cannot select evals: no usable base ref (origin/main, main, or HEAD).");
}

const tracked = gitFiles(["diff", "--name-only", "--no-renames", baseRef()]);
const untracked = gitFiles(["ls-files", "--others", "--exclude-standard"]);
const changed = [...tracked.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean);
const uiSources = changed.filter((file) => file === "src/ui/mcp-interaction.mjs" || file.includes("SKILL.md") || file.includes("prompt"));
const workflowSources = changed.filter((file) => file === ".claude.example/CLAUDE.md" || file.startsWith(".claude.example/rules/") || ["src/ecc/ecc-transforms.mjs", "src/ecc/ecc-workflows.mjs"].includes(file));
const promptSources = [...new Set([...uiSources, ...workflowSources])].sort();
const suites = [
  ...(uiSources.length ? ["test/setup/setup-contract.test.mjs", "test/setup/mcp-and-settings.test.mjs"] : []),
  ...(workflowSources.length ? ["test/ecc/ecc-standalone-workflows.test.mjs"] : [])
];
console.log(JSON.stringify({ promptSources, suites }));
