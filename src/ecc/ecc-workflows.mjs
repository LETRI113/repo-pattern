import fs from "node:fs/promises";
import path from "node:path";
import { ensureDir, exists } from "../shared/fs-utils.mjs";
import { inspectRegularTree } from "./ecc-agent-manifest.mjs";
import { transformStandaloneAgentsRule, transformStandaloneCommand, transformStandaloneRule, transformStandaloneSkillFile } from "./ecc-transforms.mjs";

export { transformStandaloneAgentsRule, transformStandaloneCommand, transformStandaloneRule, transformStandaloneSkillFile };

const COMMON_BUNDLE = {
  commands: [
    "build-fix.md", "checkpoint.md", "code-review.md", "feature-dev.md",
    "plan.md", "pr.md", "refactor-clean.md", "resume-session.md",
    "review-pr.md", "save-session.md", "test-coverage.md", "update-docs.md"
  ],
  skills: [
    "coding-standards", "e2e-testing", "security-review", "tdd-workflow", "verification-loop"
  ],
  agents: [
    "architect.md", "build-error-resolver.md", "code-architect.md",
    "code-explorer.md", "code-reviewer.md", "doc-updater.md", "e2e-runner.md",
    "performance-optimizer.md", "planner.md", "pr-test-analyzer.md",
    "refactor-cleaner.md", "security-reviewer.md", "silent-failure-hunter.md",
    "tdd-guide.md", "type-design-analyzer.md"
  ]
};

const FULL_COMMON_EXTRAS = {
  commands: [
    "aside.md", "database-migration.md", "feature-development.md",
    "gan-build.md", "gan-design.md", "learn-eval.md", "learn.md",
    "orch-add-feature.md", "orch-build-mvp.md", "orch-change-feature.md",
    "orch-fix-defect.md", "orch-refine-code.md", "plan-prd.md",
    "prp-commit.md", "prp-implement.md", "prp-plan.md", "prp-pr.md", "prp-prd.md",
    "update-codemaps.md"
  ],
  skills: [
    "api-design", "backend-patterns", "database-migrations", "docker-patterns",
    "orch-add-feature", "orch-build-mvp", "orch-change-feature",
    "orch-fix-defect", "orch-pipeline", "orch-refine-code", "postgres-patterns"
  ],
  agents: ["database-reviewer.md", "gan-evaluator.md", "gan-generator.md", "gan-planner.md"]
};

const DOMAIN_BUNDLES = {
  backend: { skills: ["api-design", "backend-patterns"] },
  database: {
    commands: ["database-migration.md"],
    agents: ["database-reviewer.md"],
    skills: ["database-migrations", "postgres-patterns"]
  },
  docker: { skills: ["docker-patterns"] }
};

const PYTHON_SUB_BUNDLES = {
  fastapi: {
    commands: ["fastapi-review.md"],
    agents: ["fastapi-reviewer.md"],
    skills: ["fastapi-patterns"]
  },
  django: {
    agents: ["django-reviewer.md", "django-build-resolver.md"],
    skills: ["django-patterns", "django-security", "django-tdd", "django-verification"]
  },
  pytorch: {
    agents: ["pytorch-build-resolver.md", "mle-reviewer.md"],
    skills: ["pytorch-patterns", "mle-workflow"]
  },
  ai: {
    agents: ["rag-pipeline-reviewer.md"],
    skills: ["ai-first-engineering", "ai-regression-testing"]
  }
};

const STACK_BUNDLES = {
  typescript: {
    agents: ["typescript-reviewer.md"],
    skills: ["typescript-patterns"]
  },
  react: {
    commands: ["react-build.md", "react-review.md", "react-test.md"],
    agents: ["react-build-resolver.md", "react-reviewer.md", "a11y-architect.md"],
    skills: ["react-patterns", "react-testing", "react-performance", "frontend-patterns", "frontend-a11y", "accessibility"]
  },
  web: {
    agents: ["a11y-architect.md"],
    skills: ["frontend-patterns", "frontend-a11y", "accessibility"]
  },
  "react-native": {
    commands: ["react-build.md", "react-review.md", "react-test.md"],
    agents: ["react-build-resolver.md", "react-reviewer.md"],
    skills: ["react-native-patterns", "react-patterns", "react-testing"]
  },
  vue: {
    commands: ["vue-review.md"],
    agents: ["vue-reviewer.md"],
    skills: ["vue-patterns", "ui-to-vue"]
  },
  nuxt: {
    commands: ["vue-review.md"],
    agents: ["vue-reviewer.md"],
    skills: ["nuxt4-patterns", "vue-patterns", "ui-to-vue"]
  },
  angular: { skills: ["angular-developer"] },
  python: {
    commands: ["python-review.md"],
    agents: ["python-reviewer.md"],
    skills: ["python-patterns", "python-testing"]
  },
  golang: {
    commands: ["go-build.md", "go-review.md", "go-test.md"],
    agents: ["go-build-resolver.md", "go-reviewer.md"],
    skills: ["golang-patterns", "golang-testing"]
  },
  rust: {
    commands: ["rust-build.md", "rust-review.md", "rust-test.md"],
    agents: ["rust-build-resolver.md", "rust-reviewer.md"],
    skills: ["rust-patterns", "rust-testing"]
  },
  java: {
    commands: ["gradle-build.md"],
    agents: ["java-build-resolver.md", "java-reviewer.md"],
    skills: ["java-coding-standards", "springboot-security", "springboot-tdd", "springboot-verification"]
  },
  kotlin: {
    commands: ["kotlin-build.md", "kotlin-review.md", "kotlin-test.md", "gradle-build.md"],
    agents: ["kotlin-build-resolver.md", "kotlin-reviewer.md"],
    skills: ["kotlin-patterns", "kotlin-testing", "kotlin-coroutines-flows", "kotlin-ktor-patterns"]
  },
  dart: {
    commands: ["flutter-build.md", "flutter-review.md", "flutter-test.md"],
    agents: ["dart-build-resolver.md", "flutter-reviewer.md"],
    skills: ["dart-flutter-patterns", "flutter-dart-code-review"]
  },
  cpp: {
    commands: ["cpp-build.md", "cpp-review.md", "cpp-test.md"],
    agents: ["cpp-build-resolver.md", "cpp-reviewer.md"],
    skills: ["cpp-coding-standards", "cpp-testing"]
  },
  csharp: { agents: ["csharp-reviewer.md"], skills: ["csharp-testing"] },
  fsharp: { agents: ["fsharp-reviewer.md"], skills: ["fsharp-testing"] },
  php: { agents: ["php-reviewer.md"], skills: ["laravel-security", "laravel-tdd", "laravel-verification"] },
  ruby: { agents: ["ruby-reviewer.md"], skills: ["rails-patterns", "rails-security"] },
  swift: {
    agents: ["swift-build-resolver.md", "swift-reviewer.md"],
    skills: ["swiftui-patterns", "swift-concurrency-6-2", "swift-actor-persistence", "swift-protocol-di-testing"]
  },
  perl: { skills: ["perl-patterns", "perl-security", "perl-testing"] },
  arkts: { agents: ["harmonyos-app-resolver.md"] }
};

function mergeBundle(target, bundle) {
  if (!bundle) return;
  for (const cmd of bundle.commands || []) target.commands.add(cmd);
  for (const sk of bundle.skills || []) target.skills.add(sk);
  for (const ag of bundle.agents || []) target.agents.add(ag);
}

export function selectEccWorkflowBundle(selectedRules = ["common", "typescript", "react", "web"], { domains = null, allWorkflows = false } = {}) {
  const rules = new Set(["common", ...(selectedRules || [])]);
  const bundle = {
    commands: new Set(COMMON_BUNDLE.commands),
    skills: new Set(COMMON_BUNDLE.skills),
    agents: new Set(COMMON_BUNDLE.agents)
  };
  if (allWorkflows) mergeBundle(bundle, FULL_COMMON_EXTRAS);
  for (const rule of rules) mergeBundle(bundle, STACK_BUNDLES[rule]);

  if (domains?.hasBackend) mergeBundle(bundle, DOMAIN_BUNDLES.backend);
  if (domains?.hasDatabase) mergeBundle(bundle, DOMAIN_BUNDLES.database);
  if (domains?.hasDocker) mergeBundle(bundle, DOMAIN_BUNDLES.docker);

  if (rules.has("python")) {
    const pyFrameworks = allWorkflows ? Object.keys(PYTHON_SUB_BUNDLES) : (domains?.pythonFrameworks || []);
    for (const fw of pyFrameworks) mergeBundle(bundle, PYTHON_SUB_BUNDLES[fw]);
  }
  return {
    commands: [...bundle.commands].sort(),
    skills: [...bundle.skills].sort(),
    agents: [...bundle.agents].sort()
  };
}

const DEFAULT_JS_BUNDLE = selectEccWorkflowBundle(["common", "typescript", "react", "web"]);
export const CURATED_ECC_COMMANDS = DEFAULT_JS_BUNDLE.commands;
export const CURATED_ECC_SKILLS = DEFAULT_JS_BUNDLE.skills;
export const CURATED_ECC_AGENTS = DEFAULT_JS_BUNDLE.agents;

export function selectCuratedEntries(availableRelativePaths, curatedNames) {
  const curatedSet = new Set(curatedNames);
  const matched = availableRelativePaths.filter((entry) => curatedSet.has(entry));
  return matched.length > 0 ? matched : availableRelativePaths;
}

export async function collectStandaloneCommandSources(eccCache, selectedCommands = CURATED_ECC_COMMANDS) {
  const commandMap = new Map();
  for (const dir of [path.join(eccCache, "commands"), path.join(eccCache, ".claude", "commands")]) {
    if (!exists(dir)) continue;
    for (const file of await inspectRegularTree(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      if (!commandMap.has(rel)) commandMap.set(rel, file);
    }
  }
  const available = [...commandMap.keys()].sort();
  const selected = new Set(selectedCommands);
  return available.filter((name) => selected.has(name)).map((name) => ({ name, source: commandMap.get(name) }));
}

export async function collectStandaloneSkillSources(eccCache, selectedSkills = CURATED_ECC_SKILLS) {
  const skillsDir = path.join(eccCache, "skills");
  if (!exists(skillsDir)) return [];
  const entries = await fs.readdir(skillsDir, { withFileTypes: true });
  const dirNames = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const sources = [];
  for (const name of selectedSkills.filter((skill) => dirNames.has(skill))) {
    const source = path.join(skillsDir, name);
    await inspectRegularTree(source, { label: `ECC skill ${name}` });
    sources.push({ name, source });
  }
  return sources;
}

export async function copyCommandSources(commandSources, destinationDir, operations = {}) {
  await ensureDir(destinationDir);
  const copied = [];
  const installedCommands = commandSources.map(({ name }) => name);
  const installedAgents = operations.agents || [];
  for (const { name, source } of commandSources) {
    const target = path.join(destinationDir, name);
    await ensureDir(path.dirname(target));
    const content = transformStandaloneCommand(name, await fs.readFile(source, "utf8"), { agents: installedAgents, commands: installedCommands });
    await (operations.writeFile || fs.writeFile)(target, content, "utf8");
    copied.push(name);
  }
  return copied;
}

export async function copySkillSources(skillSources, destinationDir, operations = {}) {
  await ensureDir(destinationDir);
  const copied = [];
  for (const { name, source } of skillSources) {
    const skillDest = path.join(destinationDir, name);
    for (const file of await inspectRegularTree(source)) {
      const rel = path.relative(source, file);
      const target = path.join(skillDest, rel);
      await ensureDir(path.dirname(target));
      if (!operations.copyFile && rel.endsWith(".md")) {
        const raw = await fs.readFile(file, "utf8");
        const transformed = transformStandaloneSkillFile(rel, raw);
        await fs.writeFile(target, transformed, "utf8");
      } else {
        await (operations.copyFile || fs.copyFile)(file, target);
      }
    }
    copied.push(name);
  }
  return copied;
}

export async function assertSafeSkillDestinations(skillsDestination, previousSkills, incomingSkills = []) {
  const managed = new Set(previousSkills);
  for (const name of new Set([...managed, ...incomingSkills])) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error("Invalid managed ECC skill name.");
    const dest = path.join(skillsDestination, name);
    try {
      const stat = await fs.lstat(dest);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`.claude/skills/${name} must be a regular directory.`);
      if (!managed.has(name)) throw new Error(`ECC skill conflicts with project skill: ${name}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export async function promoteManagedSkills({ skillsDestination, skillsStage, skillsBackup, previousSkills = [], newSkills = [], movedSkills = [], promotedSkills = [], rename = fs.rename }) {
  await ensureDir(skillsDestination);
  const managedNames = [...new Set([...previousSkills, ...newSkills])];
  for (const name of managedNames) {
    const dest = path.join(skillsDestination, name);
    if (exists(dest)) {
      await rename(dest, path.join(skillsBackup, name));
      movedSkills.push(name);
    }
  }
  for (const name of newSkills) {
    await rename(path.join(skillsStage, name), path.join(skillsDestination, name));
    promotedSkills.push(name);
  }
  return { movedSkills, promotedSkills };
}

export async function rollbackManagedSkills({ skillsDestination, skillsBackup, movedSkills = [], promotedSkills = [] }) {
  for (const name of promotedSkills) await fs.rm(path.join(skillsDestination, name), { recursive: true, force: true });
  for (const name of movedSkills) {
    const backup = path.join(skillsBackup, name);
    if (exists(backup)) await fs.rename(backup, path.join(skillsDestination, name));
  }
}
