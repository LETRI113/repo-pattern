# repo-pattern

<p align="center">
<img alt="repo-pattern logo" src="assets/repo-pattern.svg" width="380">
<br>
<img alt="Repo Pattern" src="https://img.shields.io/badge/repo--pattern-ECC--first-blue">
<img alt="Claude Code" src="https://img.shields.io/badge/Claude%20Code-ready-black">
<img alt="MCP Servers" src="https://img.shields.io/badge/MCP-servers-green">
<img alt="License" src="https://img.shields.io/badge/license-MIT-lightgrey">
</p>

**Set up project-local instructions, skills and tools for Claude Code and Codex.**

The fork is maintained at [huynhkhandev-cloud/kwork-pattern](https://github.com/huynhkhandev-cloud/kwork-pattern). It builds on [LETRI113/repo-pattern](https://github.com/LETRI113/repo-pattern) and the original [NegiKirin/repo-pattern](https://github.com/NegiKirin/repo-pattern).

`repo-pattern` initializes or migrates a project with explicitly selected MCP servers, **standalone ECC** rules/workflows/skills/agents (default) or `plugin` / `gstack` pipelines, non-worktree guardrails, and gitignored machine-local configuration.

### Standalone ECC features

- **Multi-stack Standalone ECC by default (`--ecc-mode standalone`):** auto-detects project languages/frameworks (JS/TS, React/Next/Vue/Nuxt/Angular, Python/FastAPI/Django/PyTorch/RAG, Go, Rust, Java/Kotlin, Dart/Flutter, C++, C#/F#, PHP, Ruby, Swift, Perl, ArkTS) and syncs stack-matched ECC rules (`.claude/rules/ecc/`), workflows (`.claude/commands/`), supporting ECC skills (`.claude/skills/`), and curated stack agents (`.claude/agents/`), while keeping `enabledPlugins: {}`. Use `--rules python,typescript` to override packs manually or `--ecc-mode plugin` to opt back into upstream `ecc@ecc`.
- **Non-worktree guardrails:** adds `.claude/rules/workflow.md`, denies `EnterWorktree`/`ExitWorktree`/`Agent(claude)`/`Agent(fork)` in `.claude/settings.json`, and keeps the `sanitize-agent-input.mjs` hook that strips `isolation` and `effort`.
- **macOS `/var` temp symlink compatibility:** resolves macOS `/var` / `/tmp` / `/etc` ancestor symlinks cleanly without weakening workspace symlink checks.

## Quick start

```bash
npm install -g git+https://github.com/huynhkhandev-cloud/kwork-pattern.git
# or link locally:
npm link
repo-pattern setup
```

Interactive setup uses one Ink + React wizard. It starts with the Core MCP servers selected, groups MCP servers and optional skills for easier scanning, and allows an empty MCP selection. It prompts only for values required by the selected server definitions.

For scripts and CI, `--yes` defaults to Context7, Tavily, and GitNexus when no `--mcp` is supplied:

```bash
repo-pattern setup --target /path/to/project --yes
```

Use repeatable `--mcp` to choose an explicit ordered set. Repeated names are ignored after their first occurrence.

```bash
repo-pattern setup --target /path/to/project \
  --mcp context7 --mcp playwright --mcp shadcn-studio \
  --setup-pipeline ecc --yes
```

Migrate an existing project deliberately:

```bash
repo-pattern audit
repo-pattern setup --mcp context7 --mcp tavily --mcp gitnexus --migrate --yes
repo-pattern doctor
```

## Claude Code and Codex manifest workflow

The 1.2.8 branch includes the v2 manifest CLI alongside the existing Claude setup wizard. From this checkout, run `npm ci` to build the CLI, then `npm link`. Run the following commands in the target repository.

```sh
repo-pattern init --host claude,codex --yes
repo-pattern plan
repo-pattern apply
repo-pattern doctor --json
```

On a new project, `repo-pattern setup --host claude,codex` creates the manifest and applies the selected hosts in one transaction. Add `--dry-run` to preview both steps. Existing v1 workspaces use `migrate` to import their selections. Plain `setup` opens the 1.2.x wizard for new and v1 projects in this hotfix. The packaged CLI uses the manifest flow in 2.0.x for the one-minor deprecation window. Starting in 2.1 use `init` and `apply`. If a v2 workspace loses its manifest, the CLI checks its lock, local ledger and transaction directory and directs you to recovery.

Use `doctor --probe-hosts` to identify installed CLI versions. The default doctor reads workspace files. Use the [host acceptance fixture](docs/hosts/acceptance.md) to exercise discovery, invocation and prompts in a new session.

Edit `repo-pattern.config.json` to select ECC, optional skills, MCP servers or an explicit permission profile. The default keeps existing host policy. Review and commit the manifest, shared locks and instructions. Each workstation keeps its ownership ledger, backups and installed runtimes under ignored directories. The planner reconciles these records with the files on disk; the transaction journal supports recovery after interruption.

| Manifest command | Operation |
| --- | --- |
| `init` / `migrate` | Create a manifest for a new project or import v1 selections. |
| `plan` / `apply` | Preview or apply the selected hosts’ project files. |
| `doctor` | Check local files, locked sources, runtime integrity and pending transactions. |
| `update [pack]` | Review and accept a source revision change. |
| `recover` / `uninstall` | Recover an interrupted transaction or remove installed contributions. |

Use `--target <dir>` to select a workspace, `--host claude,codex` to select hosts, and `--offline` to require local source material. Manifest commands support `--dry-run` and `--json`. Exit codes are 0 for success, 1 for an invalid argument or operational error, 2 for a conflict, and 3 for doctor findings. Start an existing v1 project with the [migration guide](docs/migration/v1-to-v2.md). For host-specific support and tested versions, see [Claude Code](docs/hosts/claude-code.md), [Codex local](docs/hosts/codex.md) and [Codex cloud](docs/hosts/codex-cloud.md).

## Claude setup commands

| Command | Purpose |
|---|---|
| `repo-pattern setup` | Initialize or migrate a Claude Code setup. |
| `repo-pattern mcp --mcp <name>` | Regenerate `.mcp.json` from explicitly selected servers. |
| `repo-pattern audit` | Inspect current Claude Code/ECC state. |
| `repo-pattern doctor` | Validate the generated setup and report grouped status and repair guidance. Use `repo-pattern doctor --target <path> --verbose` to include successful checks. |
| `repo-pattern rules` | Apply or refresh project-local ECC rules. |
| `repo-pattern cleanup` | Archive old local Claude runtime surfaces. |

Common options:

```bash
--target /path/to/project
--mcp context7             # repeat for each selected server
--setup-pipeline ecc       # ecc (default), gstack, both, or none
--ecc-mode standalone      # standalone (default) or plugin
--rules python,typescript  # manually choose ECC packs (rules + workflows + skills + agents)
--all-agents               # sync all upstream ECC agents instead of stack-matched roster
--with-plan-tune-hooks     # requires gstack or both
--with-rules               # install auto-detected ECC rules for gstack or none
--with-skill ui-ux-pro-max
--with-skills nextjs-pattern,fastapi-pattern
--migrate
--force
--dry-run
--yes
```

## MCP servers

Interactive server groups:

- **Core / Must have:** `context7`, `tavily`, `gitnexus`
- **Development tools:** `chrome-devtools`, `playwright`
- **UI / shadcn:** `shadcn`, `shadcn-studio`

| MCP server | Description |
|---|---|
| `chrome-devtools` | Debug frontend runtime behavior, console, network, and performance. |
| `context7` | Look up current documentation. Requires `CONTEXT7_API_KEY`. |
| `gitnexus` | Explore the code knowledge graph, assess change impact, and trace flows. |
| `playwright` | Automate browser interaction and end-to-end testing. |
| `shadcn` | Browse shadcn/ui components and generate UI. |
| `shadcn-studio` | Use shadcn/ui Studio component design and generation. |
| `tavily` | Search the web and extract content. Requires `TAVILY_API_KEY`. |

`CONTEXT7_API_KEY` and `TAVILY_API_KEY` must be exported for the host. The generated `.mcp.json` retains per-server environment references. `ANTHROPIC_AUTH_TOKEN` remains in gitignored `.claude/settings.local.json` and is never substituted into MCP configuration or setup locks.

## What it creates

```text
target-project/
├── CLAUDE.md                     # created empty if missing
├── .claude/
│   ├── CLAUDE.md
│   ├── settings.json             # generated, gitignored (denies EnterWorktree/ExitWorktree)
│   ├── settings.local.json       # local provider settings, gitignored
│   ├── hooks/remove-generated-attribution.mjs
│   ├── hooks/sanitize-agent-input.mjs # installed by setup
│   ├── rules/workflow.md         # standalone non-worktree & subagent guardrails
│   ├── rules/ecc/                # when ECC rules are applied
│   ├── commands/                 # curated ECC slash workflows (standalone mode)
│   ├── agents/                   # when ECC rules are applied
│   └── skills/                   # ECC workflow skills, optional skills, and gstack
├── .mcp.json                     # generated, gitignored
└── .repo-pattern/
    ├── .gitignore
    ├── .repo-pattern.json
    └── .repo-pattern.lock.json
```

## Safety defaults

- `.claude/`, `.mcp.json`, and `.repo-pattern` state are generated locally and gitignored.
- Existing root `CLAUDE.md` is preserved.
- Setup adds ignore rules for its generated Claude configuration, MCP file and runtime directory. The project controls language, build and editor ignores.
- ECC rule application atomically replaces only repo-pattern-managed `.claude/rules/ecc/` and `.claude/agents/`.
- Optional external skills are opt-in through `--with-skill`, `--with-skills`, or interactive setup.
- gstack requires Git and Bun v1.4.2+ on `PATH`; repo-pattern never downloads Bun. Its gstack pipeline runs upstream `setup --local` with project-local state and an isolated installer home; it does not enable team mode or install OS packages.
- On a Git worktree, `setup --with-commit-msg-hook` installs a local, bypassable `commit-msg` hook that removes exact Claude co-author trailers only when attribution mode is `off`; existing hooks are composed safely or left untouched on conflicts.

## Learn more

Full setup details live in [docs/repo-pattern/setup-guide.md](docs/repo-pattern/setup-guide.md). See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and [docs/architecture.md](docs/architecture.md) for module boundaries. Third-party license notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
