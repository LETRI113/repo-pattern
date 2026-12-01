# repo-pattern: Full Code Review and Multi-Agent Replatform Plan

| Field | Value |
| --- | --- |
| Fork maintained here | [huynhkhandev-cloud/kwork-pattern](https://github.com/huynhkhandev-cloud/kwork-pattern) · [GitHub profile](https://github.com/huynhkhandev-cloud) · [Issues](https://github.com/huynhkhandev-cloud/kwork-pattern/issues) |
| Inherited package identity | `@letri113/repo-pattern` v1.2.7 in `package.json`; installed executable `repo-pattern` |
| Branch reviewed | [develop at e1ffe9a](https://github.com/huynhkhandev-cloud/kwork-pattern/commit/e1ffe9abd0251c50c8bda33ff1d088fea856adbb). Remote HEAD resolved to this commit on 2026-11-30. |
| Review date | 2026-11-30 |
| Scope | Whole codebase (not a diff review) |
| Sources | Reviewer A: Claude Code full-code pass. Reviewer B: the owner's manual review, with reproduced scenarios |
| Research update | 2026-11-30. Host contracts below come from vendor documentation. Runtime smoke tests and release gates are proposed work. |

This document has two parts:

1. **Part I: Consolidated review.** All findings from both reviews, deduplicated and ranked by severity.
2. **Part II: Replatform plan.** How to rebuild repo-pattern as a professional, host-agnostic setup tool for **Claude Code**, **Codex CLI**, and **Codex** (IDE extension and cloud).

---

# Part I: Consolidated Review

## 1. Summary

The codebase takes file safety seriously:

- symlink rejection (`O_NOFOLLOW`, `lstat` parent chains)
- atomic temp-plus-rename writes with mode `0600`
- refusal to write tracked files
- snapshots and rollback
- sha256 publication manifests
- commit-pinned gstack and optional skills

The weak points are structural:

1. **Ownership is inferred, not recorded.** A file counts as "ours" when its name appears in a list. Nothing compares a recorded hash or lock entry against what is on disk. This causes user files to be overwritten or deleted, and lets `doctor` report PASS on drifted workspaces.
2. **Transactions are partial.** Several independent snapshot and rollback mechanisms exist (provision, ECC sync, skill promotion, gstack upstream). Each covers a different subset of paths, so failures in between leave half-applied state.
3. **Mode transitions are not modelled.** `standalone` ↔ `plugin` and rule mode `none` are handled by scattered conditionals. Different commands disagree on the default value.
4. **Supply chain is inconsistent.** gstack and the optional skills are pinned to a commit. ECC and every MCP server are not.

Most findings below are symptoms of these four causes. Part II fixes the causes rather than patching each symptom.

### Test status at review time

- `node --test` produced **3 failures**, all `Bun prerequisite failed` because Bun is not installed locally:
  - `provision-and-pipelines` (2 tests)
  - `interactive provision presentation` (1 test)
- Reviewer B separately recorded 135/140 passing with `npm test` on macOS, including 18/18 ECC tests. The runs had different commands and environment failures (Bun and sandbox restrictions). Keep both observations with their respective commands. The extra workspace fixtures exposed failures outside the passing ECC suite.

### Severity scale

| Level | Meaning |
| --- | --- |
| **High** | Data loss, blocked user workflow, security or supply-chain exposure, or a feature that silently does not work. Fix before the next release. |
| **Medium** | Incorrect state, false health reports, or inconsistent behaviour under realistic conditions. |
| **Low** | Hardening, consistency, developer experience. |

Source tags: **[A]** = reviewer A, **[B]** = reviewer B (reproduced), **[A+B]** = found by both.

---

## 2. High severity

### H-1. Managed commit-msg hook blocks every commit when `.claude/settings.json` is absent [A]

- **Location:** `.claude.example/hooks/clean-commit-attribution.cjs:44-55`, `:130-137`
- **Problem:** `readManagedMode` throws when `.claude/settings.json` is missing or has no managed entry, and the hook then exits 1.
- **Why it happens:**
  - The hook is installed in the shared `.git/hooks`, which every worktree uses.
  - `.claude/` is gitignored, so it does not exist in other worktrees.
- **Impact:** every commit fails in a `git worktree add` checkout, in a fresh clone that reuses hooks, or after a user deletes `.claude/`.
- **Fix:** when no settings or managed mode can be found, skip the cleanup and exit 0. Only a malformed managed entry should fail, and even that should warn rather than block.

### H-2. Attribution PreToolUse hook emits the wrong output shape and would auto-approve commands [A]

- **Location:** `.claude.example/hooks/remove-generated-attribution.mjs:95`, `:101`. The test `test/setup/mcp-attribution-contract.test.mjs:256,263,289` locks the wrong shape in.
- **Problem:** the hook writes `permissionDecision` and `updatedInput` at the top level. Claude Code reads them only inside `hookSpecificOutput: { hookEventName: "PreToolUse", ... }`, which is the shape `sanitize-agent-input.mjs` already uses. As written, the command rewrite and the deny are most likely ignored.
- **Second problem:** once the shape is fixed, `permissionDecision: "allow"` would skip the user's permission prompt for any Bash command that contains an attribution line.
- **Fix:**
  - Put `hookEventName: "PreToolUse"` and the **complete** replacement tool input inside `hookSpecificOutput`. Copy unchanged Bash fields, including description and timeout. Let the host evaluate the new command. Auto mode may deny a changed input for re-review.
  - Keep file arguments read-only before approval (M-2). Where an operation must be denied, return the nested `permissionDecision: "deny"` and `permissionDecisionReason`.
  - Add a contract fixture with extra input fields and a real-host smoke under a policy that prompts. Assert both that the fields survive and that the hook never grants permission. [Anthropic PreToolUse contract](https://code.claude.com/docs/en/hooks#pretooluse-decision-control)

### H-3. ECC source is unpinned, and only part of what is installed is verified [A+B]

- **Locations:**
  - `src/ecc/ecc-source.mjs:42` (`git pull --ff-only`)
  - `src/ecc/ecc-source.mjs:64` (`clone --depth 1` of HEAD)
  - `src/ecc/ecc-source.mjs:~107` (`assertEccSourceMatchesHead`)
  - `src/ecc/ecc-sync-transaction.mjs:114-115`
- **Problem:**
  - ECC rules, agents, commands and skills are copied into `.claude/` and become agent instructions, but they come from whatever HEAD upstream has right now. gstack (`GSTACK_UPSTREAM_COMMIT`) and optional skills (`revision`) are pinned, so ECC is the outlier.
  - When the pull fails, setup can continue with the existing cache. The non-silent path warns, but using that cache does not require an explicit offline choice.
  - `assertEccSourceMatchesHead` checks only `rules` and `agents`. Standalone mode also installs `commands`, `.claude/commands` and `skills`, so a locally modified cached workflow or skill script is installed even though the "Git source" check passes. [B]
- **Fix:**
  - Pin an `ECC_REVISION` and use `fetch <sha>` plus `checkout --detach`, as `skills.mjs` already does.
  - Verify every selected file against the pinned tree (for example `git ls-tree` blob hashes) before writing it.
  - In offline mode, require the exact pinned objects and verify them before staging. A different revision or an incomplete cache is an error in either mode.

### H-4. MCP servers run unpinned packages with secrets in their environment [A]

- **Location:** `mcp/servers/*.json`
- **Problem:**
  - `npx -y` runs `chrome-devtools-mcp@latest`, `tavily-mcp@latest`, `shadcn@latest`, `@upstash/context7-mcp`, `@playwright/mcp`, `shadcn-studio-mcp`, and `@duytransipher/gitnexus`.
  - `@duytransipher/gitnexus` is a third-party fork scope.
  - `generateMcp` can materialize `CONTEXT7_API_KEY` and `TAVILY_API_KEY` in one gitignored `.mcp.json`. The templates put each key under its own server's `env`. The file itself exposes its saved values to any process that can read it. Actual child-process inheritance depends on the host.
- **Fix:**
  - Pin exact versions.
  - Document the provenance of every non-official scope, or replace it with the upstream package.
  - Prefer env-var references over writing literal secrets where the host supports it.

### H-5. Provisioning appends over-broad `.gitignore` rules to the user's repo [A]

- **Location:** `src/setup/provision.mjs:19-77`, `:329`
- **Problem:** setup appends `CLAUDE.md`, `AGENTS.md`, `bin/`, `build/`, `dist/`, `target/` (listed twice), `*.db` and `*.sqlite` to the target `.gitignore`.
  - `bin/` hides new executables in Node packages, including this repository's own layout.
  - `CLAUDE.md` and `AGENTS.md` are normally committed, team-shared instructions.
- **Fix:** append only paths the tool generates (`.mcp.json`, `.repo-pattern-runtime/`, `.claude/settings.local.json`, and so on). Language templates should be opt-in.

### H-6. `clearEccRules` deletes paths taken from the lock without containment checks [B]

- **Location:** `src/ecc/rules.mjs:73-74`
- **Problem:** names in `lock.ecc.appliedSkills` are joined into `.claude/skills/<name>`, backed up, then removed recursively. If the lock is corrupted (for example `../../x`) or `.claude/skills` is a symlink, the target can be outside the project.
- **Fix:**
  - Before the first operation, validate every name against `^[a-z0-9][a-z0-9_-]*$`.
  - Confirm each resolved path stays inside the real `.claude/skills`.
  - Reject symlinked parents.
  - Share this validator with the sync path.

### H-7. Skill promotion journal is recorded only after all renames finish [B]

- **Location:** `src/ecc/ecc-sync-transaction.mjs:229-231`
- **Problem:** `skillTx` receives the list of moved directories only after `promoteManagedSkills` returns.
- **Reproduced:** when the second rename fails, the catch block sees an empty list, so the first skill is not restored, and `finally` deletes the temporary backup.
- **Fix:** append to the journal after each successful rename. Keep the backup directory whenever restoration fails, and print its path.

### H-8. Existing user skills are taken over when their name matches an ECC skill [B]

- **Location:** `src/ecc/ecc-workflows.mjs:259-265`
- **Problem:** on the first `repo-pattern rules`, a pre-existing user skill such as `tdd-workflow` is treated as ECC-managed because its name appears in `newSkills`. It is replaced, and its temporary backup is deleted. The durable backup only covers skills from the previous lock.
- **Fix:** if a destination exists and is not owned in the lock, report a conflict and do not adopt it.

### H-9. Provision rollback misses `rules/workflow.md` and `commands` [B]

- **Location:** `src/setup/provision.mjs:342-346`, `snapshotProvisionState` (`:182-222`)
- **Problem:** the snapshot does not include `.claude/rules/workflow.md` or `.claude/commands`.
- **Reproduced:**
  - On an empty target, an invalid rule pack makes setup fail but leaves `workflow.md` behind. The next audit then classifies the target as `LEGACY_VENDOR` and demands `--migrate`.
  - If an optional skill fails after ECC sync, `.claude/commands` is not restored together with the lock.
- **Related [A]:** `setupGstack` (`:412`) runs after the snapshot is removed, so a gstack failure leaves the workspace changes in place while reporting "Rollback: completed".
- **Fix:** one outer transaction that owns every path any step may write (Part II §3.2), including the final lock and post-provision verification.

### H-10. Unmanaged slash commands are deleted while `doctor` passes [B]

- **Location:** `src/audit.mjs:105`
- **Problem:** `hasManagedEccWorkflows` checks only that the lock is non-empty. It does not compare the directory contents.
- **Reproduced:** a user-added `.claude/commands/custom.md` passes `doctor`, then `repo-pattern rules` drops it when it replaces the whole directory.
- **Fix:** diff the on-disk files against `appliedCommands`. Preserve any command that is not in the lock, or stop with a conflict.

### H-11. Required permission denies are never merged into existing settings [B]

- **Location:** `.claude.example/settings.example.json:12-13`, `src/setup/settings.mjs` (`writeClaudeSettings`)
- **Problem:** settings are merged as `{ ...template, ...current }`, so an existing `permissions` object replaces the template's whole object.
- **Reproduced:** settings written by an earlier version never get `EnterWorktree` and `ExitWorktree` added to `deny`.
- **Fix:** deep-merge a required policy set into `permissions.deny` (set union) and keep project-specific rules.

---

## 3. Medium severity

### M-1. The commit-msg hook writes into whatever `core.hooksPath` points at [A]

- **Location:** `src/setup/commit-msg-hook.mjs:83-98`, `:101-167`
- **Problem:** `core.hooksPath=.githooks` (a tracked directory) passes the "inside toplevel" check, so a tracked hook file is rewritten. The hook is also installed without asking.
- **Fix:**
  - Refuse when the hook file is tracked.
  - Make installation opt-in, or ask first.
  - Show the effective hooks path in the summary.

### M-2. The attribution hook mutates referenced files before the command is approved [A]

- **Location:** `remove-generated-attribution.mjs:93`, `:27-38`
- **Problem:** `--body-file` and `-F` files are rewritten during PreToolUse, even if the user then denies the command. Paths can expand `~`, so they can be outside the project.
- **Fix:** restrict rewrites to `CLAUDE_PROJECT_DIR`, or move the cleanup to a git `commit-msg` hook or a PostToolUse step.

### M-3. Switching from standalone to plugin leaves standalone resources behind [B]

- **Location:** `src/ecc/ecc-sync-transaction.mjs:249`
- **Problem:** the plugin branch keeps `workflowsSyncedBy`, `appliedCommands` and `appliedSkills` from the old lock but does not remove the matching files. `doctor` still passes.
- **Fix:** model mode transitions explicitly. Uninstall the managed standalone resources and update the lock in the same transaction.

### M-4. Standalone ECC with rule mode `none` ends in "Doctor failed" [B]

- **Location:** `src/doctor.mjs:172-173`
- **Problem:** provisioning calls `clearEccRules`, but the lock still says `installMode: standalone`, and `doctor` requires the `workflow.md` that was just removed.
- **Fix:** define a valid end state for this combination, or remove the option from the wizard in standalone mode.

### M-5. Locked ECC skills go unchecked when no optional skills are selected [B]

- **Location:** `src/doctor.mjs:192-193`
- **Problem:** `runtime.localSkills=false` is set by `applyOptionalSkills` and causes `doctor` to skip lock verification.
- **Reproduced:** a deleted locked skill still passes.
- **Fix:** verify each locked skill (including `SKILL.md`) independently of the optional-skill flag.

### M-6. `rules --ecc-mode` changes mode without reconciling plugin settings [B]

- **Location:** `src/cli.mjs:219-222`
- **Problem:** `reconcileLocalPluginSettings` is never called, so `ecc@ecc` stays enabled after switching to standalone, and switching to plugin does not enable it.
- **Fix:** allow mode changes only in `setup`, or route both commands through one shared transition function.

### M-7. `rules` ignores the legacy root `.repo-pattern.json` [B]

- **Location:** `src/cli.mjs:218`
- **Problem:** `rules` reads only `.repo-pattern/.repo-pattern.json`. A legacy plugin-mode workspace that has its config at the root gets switched to standalone on refresh.
- **Fix:** use `readRepoConfig`.

### M-8. Old commands are not cleaned when the new source has none [B]

- **Location:** `src/ecc/ecc-sync-transaction.mjs:177-179`
- **Problem:** if there are no commands to stage, the lock is still written with `appliedCommands: []`, but the old files remain.
- **Reproduced:** `plan.md` stayed on disk, and the audit flipped to `LEGACY_VENDOR` right after a successful refresh.

### M-9. A user's existing `workflow.md` is overwritten on the first `rules` run [B]

- **Location:** `src/ecc/ecc-sync-transaction.mjs:187-188`
- **Problem:** the file is not in the durable backup list, so the user's version cannot be recovered.
- **Fix:** ownership check plus a durable backup.

### M-10. Retry silently changes the ECC mode [B]

- **Location:** `src/setup/setup.mjs:38`
- **Problem:** `setupRetryOptions` drops `eccMode` when it is `plugin`, but the CLI default is now `standalone`, so Retry runs a different mode. Related [A]: `setupProject` and `provisionProject` default to `plugin` while the CLI passes `standalone`.
- **Fix:** persist the resolved mode in every case, and define a single default constant.

### M-11. An empty curated match installs everything [B]

- **Location:** `src/ecc/ecc-workflows.mjs:163-164`
- **Problem:** `selectCuratedEntries` returns all entries when nothing matches. For example, a Python project receives `rust-reviewer`.
- **Fix:** return the empty match and report that the cache is incompatible.

### M-12. React-specific tools are installed for Vue, Nuxt and Angular projects [B]

- **Location:** `src/ecc/ecc-workflows.mjs:43-45`
- **Problem:** the `web` pack carries `react-build`, `react-review` and `react-test`.
- **Fix:** move React items into the `react` and `react-native` bundles.

### M-13. Hook audit checks file names, not configured hooks [B]

- **Location:** `src/ui/reports.mjs:75`
- **Problem:** `hasOnlyGeneratedAttributionHookFile` passes even when `sanitize-agent-input.mjs` is missing but still referenced in `PreToolUse`.
- **Fix:** resolve each configured hook command to its file and check that the file exists.

### M-14. Inconsistent symlink and atomicity guarantees in `fs-utils` [A]

- **Location:** `src/shared/fs-utils.mjs:276-291` (`appendGitignoreLine`), `writeJson`, `writeIfMissing`, `replaceFile`, and `copyRecursiveWithProgress` (`:~242`)
- **Problem:**
  - These helpers write directly, without symlink protection and without atomic rename.
  - `copyRecursiveWithProgress` recreates symlinks with `fs.symlink(readlink)` and never validates the link target.
  - On darwin, `assertCopyDestinationIsNotSymlink` exempts `/var`, `/tmp` and `/etc`.
- **Fix:** route every write through one safe-write primitive.

### M-15. Malformed `settings.hooks` crashes `gstack upgrade` [A]

- **Location:** `src/cli.mjs:206`
- **Problem:** `entries.some` throws when a hooks value is not an array.
- **Fix:** guard with `Array.isArray(entries)`.

---

## 4. Low severity

| ID | Location | Finding |
| --- | --- | --- |
| L-1 | `test/*` | Bun-dependent tests fail without a skip guard or a prerequisite check. |
| L-2 | `src/shared/fs-utils.mjs` (`readJson`) | Non-atomic exists-then-read. Invalid JSON throws without naming the file. |
| L-3 | `src/shared/fs-utils.mjs` (`isTracked`) | Git errors are swallowed and `false` is returned, which fails open on the "tracked file" guard. |
| L-4 | `src/mcp.mjs:100` | Mutates the `settings` object (`settings.enabledMcpjsonServers = servers`) and reads settings without the parent symlink check. |
| L-5 | `src/gstack/gstack-upstream.mjs:173` | Transaction directory `.gstack-upstream-transaction-*` is created inside the target and survives a crash. It is not gitignored. |
| L-6 | `src/gstack/gstack.mjs:336` | The dry-run output does not match the commands actually run (the `fetch <sha>` step is missing). |
| L-7 | `src/ui/setup-interaction.mjs` | Model IDs and the custom attribution default are hard-coded. |
| L-8 | `src/cli.mjs` | `--rules` values are not validated at the CLI boundary. Errors print only `message` unless `DEBUG` is set. |
| L-9 | `src/setup/settings.mjs:137,151,217` | Three settings paths independently request the same `.claude/` ignore rule. Provisioning, ECC, skills and gstack also request it. |

## 5. What is done well (keep in the rewrite)

- The gstack `setup` runs with a minimal env: only `PATH`, an isolated `HOME`, and no inherited secrets. The whole process group is killed on timeout.
- `setUserBypassPermission` never overwrites an existing `~/.claude/settings.json`, and it creates the file with `link()` for an atomic, exclusive write.
- The sha256 publication manifest for gstack upstream output, with symlink-escape checks.
- gstack and optional skills are commit-pinned and checked with `verifyRevision`.
- `O_NOFOLLOW` snapshot reads, and tracked-file refusal for settings and lock files.

---

# Part II: Replatform Plan for Claude Code, Codex CLI and Codex

## 1. Goals

1. **One source, many hosts.** A single project manifest describes the instructions, rules, skills, agents, commands, MCP servers, hooks and permission policy. Host adapters render it for:
   - Claude Code (CLI, desktop and IDE)
   - Codex CLI
   - Codex (IDE extension and cloud tasks)
2. **Never lose user data.** Every file written has a recorded owner and hash. Nothing the user owns is changed without an explicit conflict decision.
3. **All-or-nothing apply.** One transaction engine with a write-ahead journal covers every step, including external installers.
4. **Reproducible and verifiable.** Every remote source is pinned and recorded in a lock. `doctor` checks reality against the lock, never against flags.
5. **Professional delivery:**
   - typed codebase
   - documented config schema
   - signed release tags and verifiable npm build provenance
   - cross-platform CI
   - semver and migration guides

### Non-goals (v2.0)

- No hosted service or telemetry by default.
- No automatic changes to user-scope config (`~/.claude`, `~/.codex`) without explicit consent. This continues the current bypass-permission behaviour.

## 2. Host capability matrix

The local adapter targets below reflect the official guides read on 2026-11-30. Record the client, version, execution location and fixture result in `docs/hosts/` when a host has been exercised. A rendered file proves configuration generation. A fresh host session establishes discovery and effective behavior.

| Capability | Claude Code project | Codex CLI and IDE with local execution | Evidence |
| --- | --- | --- | --- |
| Project instructions | Supports `CLAUDE.md`, `@AGENTS.md` imports and scoped rules. Direct `AGENTS.md` discovery depends on version (v2.1.277+) and the presence of Claude instruction files. | Combines instructions from root to working directory. At each level `AGENTS.override.md` takes precedence over `AGENTS.md`. Default combined project budget is 32 KiB. | [Claude instructions](https://code.claude.com/docs/en/memory#agents-md) · [Codex discovery](https://learn.chatgpt.com/docs/agent-configuration/agents-md) |
| Project settings and policy | Shared `.claude/settings.json`, private `.claude/settings.local.json`. Managed policy can constrain project choices. Rule precedence is deny, ask, allow. | `.codex/config.toml` applies in a trusted project. Approval and sandbox settings operate within administrator requirements. | [Claude settings](https://code.claude.com/docs/en/settings) · [Claude permissions](https://code.claude.com/docs/en/permissions) · [Codex config](https://learn.chatgpt.com/docs/config-file/config-basic) |
| MCP | Project servers in `.mcp.json` support environment-variable expansion. Project trust or server approval may still be needed. | `[mcp_servers.<id>]` supports stdio and HTTP. For a local stdio server use `env_vars` to request the specific variables it needs. | [Claude MCP](https://code.claude.com/docs/en/mcp) · [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp) |
| Skills and named workflows | Use `.claude/skills/<name>/SKILL.md` for new workflows. Existing `.claude/commands/*.md` also expose slash commands. Detect name collisions across both. | Use `.agents/skills/<name>/SKILL.md` for a repository workflow. Legacy custom prompts live in the user's Codex home and are deprecated. | [Claude skills](https://code.claude.com/docs/en/skills) · [Codex skills](https://learn.chatgpt.com/docs/build-skills) · [Custom prompts](https://learn.chatgpt.com/docs/custom-prompts) |
| Subagents | `.claude/agents/*.md` uses Markdown frontmatter. Check each role field when converting a standalone agent to plugin delivery. | Project agents use `.codex/agents/*.toml` with `name`, `description` and `developer_instructions`. Map roles explicitly and exercise one delegated task. | [Claude agents](https://code.claude.com/docs/en/sub-agents) · [Codex agents](https://learn.chatgpt.com/docs/agent-configuration/subagents) |
| Hooks | Event-specific JSON contracts in settings. H-2 describes the Bash rewrite contract. | Choose one project hook registration surface, `.codex/hooks.json` or inline `[hooks]`. A new or changed non-managed hook definition requires review and trust before execution. | [Claude events](https://code.claude.com/docs/en/hooks) · [Codex hooks and trust](https://learn.chatgpt.com/docs/hooks) |
| Attribution | `attribution.commit` and `attribution.pr` control separate outputs. | The proposed opt-in Git hook covers commits made through Git. PR descriptions require their own path and fixture. | [Claude attribution](https://code.claude.com/docs/en/settings-reference#attribution) · [Git hook scope](https://git-scm.com/docs/githooks) |

**Hosted Codex tasks.** Track hosted execution separately, including tasks delegated from the IDE. Use repository instructions plus the environment's setup and network controls. Current Cloud supports destination-scoped network secrets for HTTPS requests during setup and tasks. Legacy Cloud documents a different setup-secret lifetime. For each proposed skill, role, hook and MCP transport, record the cloud environment type and one observed result before marking it supported. A local CLI pass covers only that local client. [Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments) · [Legacy Cloud](https://learn.chatgpt.com/docs/environments/cloud-environment)

### Design consequences

- The manifest describes **intent** (for example "deny destructive git", "require approval for network"). Each adapter maps the intent to the closest native control. When a host has no equivalent, the adapter reports it as `unsupported` in `doctor` and never fakes it silently.
- `AGENTS.md` becomes the shared instruction surface.
  - Prefer a single `@AGENTS.md` import where Claude needs a bridge. Detect an existing import and preserve user-authored instructions. Test the root, a nested package, and an existing `CLAUDE.local.md` in fresh sessions.
  - Propose tracking shared instructions in Git by default (decision 1). The tool shows the diff and leaves the commit to the maintainer.
- Git-level behaviour, such as commit attribution cleanup, lives in one host-neutral git hook that works for every agent.

## 3. Target architecture

```text
repo-pattern/
├── packages/
│   ├── core/                 # host-agnostic engine (no host knowledge)
│   │   ├── manifest/         # schema (zod/JSON Schema), loader, validation
│   │   ├── sources/          # pinned fetchers: git(sha), npm(version), local
│   │   ├── ownership/        # ledger: path → {owner, sha256, source, version}
│   │   ├── transaction/      # journal, staging, commit, rollback, recovery
│   │   ├── fs/               # single safe-write primitive (no-follow, atomic, contained)
│   │   ├── plan/             # diff desired state vs disk → ordered operations
│   │   └── doctor/           # verify disk vs ledger, per-host capability report
│   ├── adapter-claude/       # renders manifest → .claude/*, CLAUDE.md, .mcp.json
│   ├── adapter-codex/        # renders manifest → AGENTS.md, .codex/config.toml, skills
│   ├── packs/                # ECC, gstack, optional skills as pack definitions
│   └── cli/                  # commands, TUI (Ink), non-interactive mode, JSON output
├── schemas/                  # published JSON Schema for repo-pattern.config
├── docs/                     # architecture, hosts/, packs/, development.md, migration/
└── test/                     # unit, contract (per adapter), e2e fixtures, golden files
```

### 3.1 Core concepts

- **Manifest (`repo-pattern.config.json`, committed).** The user's intent:
  - hosts
  - packs
  - rule selection
  - MCP servers (by name and pinned version)
  - policy level
  - attribution mode
  - It contains no secrets.
- **Lock (`.repo-pattern/lock.json`, committed).** The resolved sources (git sha, npm version, content hash) for every pack and MCP server. Committing it makes setups reproducible across the team.
- **Ledger (`.repo-pattern/state/ledger.json`, local).** Every file the tool wrote: path, owner (`repo-pattern:<pack>`), sha256 at write time, host. This is the only source of truth for ownership, and it replaces name-based inference (H-8, H-10, M-3, M-8, M-9).
- **Plan.** A pure function from (manifest, lock, ledger, disk) to an ordered list of operations (`create`, `update`, `delete`, `conflict`, `skip`). `--dry-run` prints the plan. `apply` executes it. Nothing else writes files.
- **Conflict policy.** A path that is on disk but not in the ledger, or whose hash differs from the ledger, is a **conflict**:
  - Interactive mode asks: keep / replace with backup / show diff.
  - Non-interactive mode fails unless `--on-conflict=backup` is set.

#### Migration and the first clean clone

1. Recognize both v1 layouts in `src/shared/fs-utils.mjs` (root or nested config and lock). Detect v1 by layout and schema together. The old `.repo-pattern.example.json` already contains `"version": "2.0.0"`. Use an explicit `schemaVersion` for each new document. If both old layouts exist and disagree, report the paths before writing.
2. Reconcile existing files against trusted source bytes where available. A v1 name list identifies candidates for inspection. Require an explicit adoption decision before recording ownership. After a fresh clone with no local ledger, an already-matching shared instruction may satisfy the plan as a read-only input. Uninstall must leave it in place.
3. Give shared files a smaller ownership boundary. For `AGENTS.md`, own only a uniquely marked block. For native config, track the individual keys or list entries contributed. Preserve surrounding text, TOML comments and unrelated hooks on apply and uninstall. Missing or duplicate block markers, or edits within a managed value, cause a conflict. Put the shared instructions in the plan once even when both adapters request them.
4. Inspect both ignore layers. The current root ignores `.repo-pattern/`, `AGENTS.md` and `CLAUDE.md`; v1 also creates `.repo-pattern/.gitignore` containing `*`. A negation for the lock cannot re-include a child of an excluded directory. Migrate known generated rules, and surface conflicting user rules. In a fixture, require `git check-ignore --no-index` to exit 1 for the shareable lock and instructions and 0 for local ledger, backups and secrets. Confirm the lock survives a clean clone. [Git ignore rules](https://git-scm.com/docs/gitignore)

### 3.2 Transaction engine (fixes H-6, H-7, H-9, M-14)

- **One transaction per command,** covering every path that any step in the plan touches. External installers (gstack `setup`, `git clone`) run inside staging directories and are promoted as plan operations.
- **Write-ahead journal** in `.repo-pattern/state/txn/<id>/journal.jsonl`. Each step is recorded *before* it runs and marked done *after* it succeeds:
  - backup
  - stage
  - rename
  - delete
- **Rollback** replays the journal in reverse. If rollback fails, the backup directory is kept and its path is printed.
- **Crash recovery.** Hold a per-workspace writer lock from planning preconditions through ledger commit. An unfinished transaction blocks new mutations and remains inspectable by `doctor` and `recover`. A durable commit marker distinguishes an applied transaction awaiting cleanup from one requiring rollback.
- **Safe-write primitive.** Every write goes through `safeWrite(root, relPath, bytes, mode)`:
  - containment check after `realpath`
  - no symlink in the parent chain
  - `O_NOFOLLOW`
  - temp file plus `rename`
  - `fsync` of the parent directory
  - Names taken from locks or manifests are validated with a strict slug regex before use.

Record preimage and staged hashes, file type, original mode where supported, and the backup location in the intent. Make staged bytes, backup and intent durable before the target mutation. Promote on the target filesystem, then persist the completion record. Recover a crash between rename and completion by inspecting the actual preimage or postimage. An unexpected third value can be a user's edit. Report a conflict and retain the backup. Publish the new ledger within the same transaction. Define and test the available directory-sync guarantees on each supported OS. [Node filesystem API](https://nodejs.org/api/fs.html) · [SQLite's analysis of journal ordering and crash testing](https://www.sqlite.org/atomiccommit.html)

Exercise two writers, a late user edit, rollback failure, and a second recovery after an interrupted recovery. Check file bytes, existence, modes and retained backups in fresh processes. Use an isolated installer with declared outputs. An installer that writes outside staging needs a separate reversible integration before the command can claim all-or-nothing apply.

### 3.3 Supply chain (fixes H-3, H-4)

- Every git source is fetched by **full commit sha**. Every npm or MCP package is fetched by an **exact version** (no `@latest`, no unpinned `npx -y`).
- For ECC, enumerate the pinned tree with `git ls-tree -r -z`, select approved regular-file modes and read the blobs by object ID with `git cat-file`. Stage precisely those bytes from rules, agents, either commands source and selected skills. This also excludes untracked cache files. Test a dirty checkout, an unexpected entry type and an offline cache missing one selected object. [Git tree entries](https://git-scm.com/docs/git-ls-tree) · [Git object contents](https://git-scm.com/docs/git-cat-file)
- For an npm-backed MCP server, record the exact entry package and the lockfile for its transitive tree, including artifact integrity. Install the reviewed tree into an isolated runtime with `npm ci` and launch its local binary. Test a cold install, offline replay from a populated cache and a missing integrity-checked artifact. A tool invocation that resolves new dependencies at startup fails the reproducibility gate. [npm lockfile](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/) · [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci/)
- `repo-pattern update [pack]` is the only command that moves a pin. It shows the upstream changes (commit range and file list) and needs confirmation.
- Third-party scopes have a provenance entry in `docs/packs/<pack>.md`: owner, license, reason, and an alternative.
- Secrets:
  - Never written to committed files.
  - Claude: `.mcp.json` gets env-var references where supported, and literals go only into gitignored local files with mode 0600.
  - Codex stdio servers use an explicit `env_vars` list per server. Use sentinel values to check the expected recipient, generated files, plan/doctor JSON, logs and package tarball. [Codex config reference](https://learn.chatgpt.com/docs/config-file/config-reference)

### 3.4 Host adapters

Each adapter implements one interface:

```ts
interface HostAdapter {
  id: "claude" | "codex";
  detect(root: string): Promise<HostDetection>;        // installed? version? project trusted?
  capabilities(host: HostDetection): CapabilitySet;       // version, surface and execution location
  render(manifest: ResolvedManifest): DesiredFile[];      // pure; no I/O
  mergeNativeConfig(current: unknown, desired: unknown): unknown; // structural deep-merge, set-union for policy lists
  verify(root: string, ledger: Ledger): Promise<DoctorFinding[]>;
}
```

- **`mergeNativeConfig`** must deep-merge required policy into existing config: set union for `permissions.deny/ask/allow` and per-key merge for `hooks`. That fixes H-11.
- **Claude adapter** renders:
  - `CLAUDE.md` that imports `AGENTS.md`
  - `.claude/settings.json` with policy and hooks
  - `.claude/settings.local.json` with local env only
  - `.claude/skills`, `.claude/agents`, `.claude/commands` from packs
  - `.mcp.json`
- **Codex adapter** renders:
  - `AGENTS.md` sections, through a managed block with markers so user text outside the block is preserved
  - `.codex/config.toml` with `mcp_servers` and the approved policy mapping for the target version. Detect an existing `default_permissions` profile before proposing `sandbox_mode`. Codex documents these settings as mutually exclusive. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
  - `.agents/skills/<name>/SKILL.md` for reusable instructions and named workflows
  - `.codex/agents/*.toml` for mapped roles and one hook registration per supported event
- **Codex cloud.** Record the environment checklist in `docs/hosts/codex-cloud.md`. A generated setup script remains an open delivery choice (§7).

### 3.5 Packs (ECC, gstack, optional skills)

Each pack declares:

- its source pin
- the items it provides (rules, agents, commands, skills, hooks, MCP)
- the hosts each item supports
- its stack selectors

Selection is exact: an empty match produces an empty set and a warning, never "install everything" (M-11). Stack selectors are explicit per framework (M-12).

Mode `standalone` versus `plugin` becomes a pack **delivery** attribute that is resolved in the plan. A mode change is then a normal plan diff: uninstall the ledger-owned files and enable or disable the plugin, all in one transaction (M-3, M-6).

### 3.6 Git integration (fixes H-1, M-1, M-2)

- There is one host-neutral `commit-msg` hook, and it is **opt-in**.
- Resolve the project root for the current worktree and read its tracked `.repo-pattern/lock.json`. Older branches can lack this file. In that case exit 0 and preserve the message bytes.
- It is never installed into a tracked hooks directory. For husky, lefthook or `core.hooksPath`, the tool prints integration instructions instead.
- PreToolUse hooks rewrite only the command text. File content is cleaned by the git hook at commit time, so files are never edited before approval.

### 3.7 CLI and UX

```text
repo-pattern init            # create manifest interactively (hosts, packs, policy)
repo-pattern plan            # show the diff of what apply would do (= dry-run)
repo-pattern apply           # execute the plan transactionally
repo-pattern doctor [--json] # ledger vs disk, lock vs sources, per-host capability report
repo-pattern update [pack]   # move pins, show upstream changes, confirm
repo-pattern recover         # resolve an interrupted transaction
repo-pattern migrate         # import v1 (.repo-pattern/.repo-pattern.json + lock) into v2
repo-pattern uninstall       # remove everything in the ledger, restore backups
```

- Global flags:
  - `--host claude,codex`
  - `--yes`
  - `--on-conflict=ask|backup|fail`
  - `--json`
  - `--offline`
  - `--verbose`
- Every command has a non-interactive mode with stable exit codes: 0 ok, 1 error, 2 conflicts, 3 doctor findings.
- The Ink TUI is a presentation layer over the same plan and events. It has no logic of its own.

## 4. Engineering standards

| Area | Standard |
| --- | --- |
| Language | Strict TypeScript and ESM, compiled with `tsc` and bundled with `tsup`. Keep v1's declared Node 20 compatibility in the hotfix. Node 20 is EOL. Propose Node 22 as the v2 floor and exercise the supported 22, 24 and 26 LTS lines at this review date. Recheck at release. [Node.js lifecycle](https://nodejs.org/en/about/previous-releases) |
| Validation | `zod` schemas for manifest, lock, ledger and host configs. JSON Schema is published for editor completion. |
| Structure | Files under 400 lines, functions under 50 lines, no shared mutable state, pure planners. |
| Tests | Unit (core, adapters), golden-file contract tests per host and version, e2e on temp git repos. Fault injection at every journal step (kill or throw between rename N and N+1). Coverage ≥ 80% on `core`. |
| Fixtures | Real-world layouts: husky, `core.hooksPath`, worktrees, monorepo with nested `AGENTS.md`, existing user skills, legacy v1 workspaces. |
| CI | Target Linux, macOS and Windows across supported Node lines. Bun-free jobs may skip only the named Bun integration cases with a reason. Require a Bun-equipped integration job that runs them. |
| Security | `npm audit` and OSV scan, lockfile-only installs, no `postinstall` scripts, a security-focused review gate on `fs/`, `transaction/`, `sources/` and hooks. |
| Release | Changesets, signed tags, changelog and migration guide. Bind npm trusted publishing to the fork and verify the published artifact's provenance when eligible. |
| Docs | `README.md` covers overview, architecture, security and license. `docs/development.md` covers setup, tests and release. `docs/hosts/*` and `docs/packs/*` each have one page. |

### Fork CI and release evidence

At the reviewed commit, `.github/workflows/ci.yml` runs on pull requests and pushes to `main`. Its matrix contains Ubuntu with Node 20/22/24. It checks the literal version `1.2.7` and expects a commit hook after default setup. `CONTRIBUTING.md` also lists macOS, and the remote default branch is `develop`. The inherited release workflow runs `npm publish` with `NPM_TOKEN` on a GitHub Release after validation.

| Before enabling the fork's release | Evidence to retain |
| --- | --- |
| Confirm package ownership. Keep historical authors, MIT notice and third-party pack URLs. Align the selected npm scope, package/lock names, fork repository URL, issue tracker and install example. | Resolve GitHub `origin` to `huynhkhandev-cloud/kwork-pattern`. Separately verify npm rights for the chosen package. Inspect `package/package.json` from the release tarball. Until a package is authorized, use the fork's Git install path. |
| Protect validation and release separately. Run validation on the integration branch and PRs, pin third-party Actions to reviewed full commit SHAs, and give validation jobs read-only permissions. Use a release-only hosted runner with `id-token: write` and an npm trusted-publisher binding to the exact owner, repository and workflow filename. | A PR can build and smoke-test a tarball without publish credentials. Verify tag, version, tarball digest and attestation against the fork commit on an authorized release. Check repository and package visibility first. npm's automatic provenance requires a public source repository and public package. [GitHub Actions guidance](https://docs.github.com/en/actions/reference/security/secure-use) · [npm trusted publishers](https://docs.npmjs.com/trusted-publishers/) |
| Install the packed CLI into a temporary directory outside the source tree on each supported OS. Derive expected versions from release metadata. Run a default setup and a separate explicit hook opt-in. | A clean Git target can run the installed binary. The default leaves the Git hook untouched. The opt-in test performs a local commit. Assert that runtime schemas, adapters and required assets ship, and that fixtures, credentials and recovery data stay out of the tarball. |

## 5. Delivery roadmap

### Phase 0: Verification and hotfix (1 week)

Goal: stop data loss in v1 while v2 is built.

- Ship **v1.2.8** with these fixes:
  - **H-1:** the hook no-ops when config is missing.
  - **H-2:** correct hook output shape, with no auto-allow.
  - **H-5:** trim the gitignore list.
  - **H-6:** slug and containment validation.
  - **H-7:** per-rename journal.
  - **H-8 and H-10:** conflict instead of takeover or deletion.
  - **H-9:** cover `workflow.md`, commands, the final lock and the late gstack/verification failure paths in provision rollback. Retain the snapshot when restoration fails.
  - **H-11:** set-union merge of denies.
  - **M-15:** validate hook arrays before inspecting them during upgrade.
- Pin ECC (H-3) and the MCP package versions (H-4).
- Write `docs/hosts/claude-code.md` and `docs/hosts/codex.md` by verifying each capability matrix cell against the official docs. Record the doc version and date.
- Add regression tests that reproduce every reviewer-B scenario before fixing it.

**Exit criteria:** all High findings have a failing-then-passing test, CI is green on 3 OSes, and the host docs are verified.

### Phase 1: Core engine (2–3 weeks)

- Manifest, lock and ledger schemas, with v1 import (`migrate`).
- `fs/safeWrite`, the transaction journal, `recover`, and fault-injection tests.
- The planner (desired vs. disk vs. ledger) with the conflict policy.
- `plan`, `apply`, `doctor` and `uninstall` wired to a no-op adapter.

**Exit criteria:** after recovery, each interrupted transaction restores the pre-run state or completes an already committed operation. A concurrent user edit yields a conflict with recoverable backups. Generic fixtures must detect a missing managed file, an unmanaged sibling and a dangling reference. Phase 2 repeats the checks through the native Claude adapter for M-5, M-13 and H-10.

### Phase 2: Claude adapter parity (2 weeks)

- Port the current behaviour (ECC, gstack, optional skills, MCP, attribution, permission policy) onto the engine.
- Model mode transitions (standalone ↔ plugin, rule mode `none`) as plan diffs (M-3, M-4, M-6).
- Golden-file contract tests against the documented Claude Code settings schema.

**Exit criteria:** a v1 workspace migrates with zero user-file changes, and every Part I finding is closed or explicitly obsolete.

### Phase 3: Codex adapter (2 weeks)

- `AGENTS.md` managed block, `.codex/config.toml` rendering (MCP, approval and sandbox from the policy level), and the skills directory.
- Shared instructions: `CLAUDE.md` imports `AGENTS.md`, verified on both hosts.
- Report the reason a capability is inactive, e.g. a project hook awaiting review or an agent field without a host equivalent.
- Document cloud setup, network policy and smoke results by environment. Implement the optional setup script if selected in §7.

**Exit criteria:**

- Run e2e on a sample repo with `--host claude,codex`.
- In a fresh Claude Code session and a fresh Codex CLI session, discover nested instructions, invoke a local skill and delegated role, and exercise a benign operation under the configured permission policy. Run the fixture from the IDE with local execution before claiming IDE parity.
- For a local test MCP server, complete the protocol handshake, list tools and call a read-only echo tool. Record protocol version, client version, trust state and outcome. Repeat in a hosted task before claiming hosted support. Keep `doctor` read-only by default and make a live probe explicit. [MCP lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)

### Phase 4: Hardening and release (1–2 weeks)

- A security review of `fs`, `transaction`, `sources` and the hooks. Dependency and provenance audit of the packs.
- A performance budget: `plan` under 1 s on a warm cache, and `apply` without network work beyond the pinned fetches.
- Documentation, migration guide, `CHANGELOG`, and **v2.0.0** with npm provenance.
- Deprecate the v1 commands with a forwarding shim (`setup` → `init` + `apply`) for one minor version.

## 6. Finding-to-design traceability

| Root cause | Findings closed | v2 mechanism |
| --- | --- | --- |
| Ownership inferred from names | H-8, H-10, M-3, M-5, M-8, M-9, M-13 | Ownership ledger plus conflict policy (§3.1) |
| Partial transactions | H-7, H-9, M-4 | Single journaled transaction (§3.2) |
| Unsafe path handling | H-6, M-14, L-4, L-5 | `safeWrite` plus slug validation (§3.2) |
| Unpinned or partially verified sources | H-3, H-4 | Pinned sources with full-tree verification (§3.3) |
| Shallow config merge | H-11, M-15 | `mergeNativeConfig` with set-union policy (§3.4) |
| Mode handling scattered | M-6, M-7, M-10, M-11, M-12 | Packs with delivery attribute, exact selection (§3.5) |
| Git hook coupling | H-1, H-2, M-1, M-2 | Host-neutral opt-in hook, lock-based config (§3.6) |
| Over-reach into user repo | H-5 | Committed `AGENTS.md`/`CLAUDE.md`, minimal ignores (§2) |
| Test gaps | L-1, all reproduced B scenarios | Fault injection, fixtures, 3-OS CI (§4) |

## 7. Open decisions

1. **Commit `AGENTS.md` and `CLAUDE.md` by default.** Recommended, but some users treat them as personal. Option: `instructions: "committed" | "local"` in the manifest.
2. **Monorepo vs single package.** A workspaces monorepo (`packages/*`) is recommended for adapter isolation. A single package with internal folders is simpler to publish.
3. **ECC delivery default for Claude.** The plugin is less disk churn. Standalone is reproducible and also works for Codex. Recommendation: standalone as the default, so one pack serves both hosts.
4. **Codex cloud scope for v2.0.** Documentation-only, or a generated setup script.
5. **Policy levels.** Name and define them (for example `strict`, `standard`, `trusted`) and their exact mapping per host. This needs sign-off before Phase 2.
6. **Fork release identity.** GitHub destination is `huynhkhandev-cloud/kwork-pattern`. Select a verified npm publishing scope and decide which protected branch supplies release tags before scheduling v1.2.8.

## 8. Parallel implementation and merge order

| Workstream | First change | Handoff and acceptance |
| --- | --- | --- |
| v1 filesystem and ECC | Build isolated regression fixtures for H-6 through H-10. Assign one integration owner to the shared ECC transaction and provision callers. | A failed upgrade or rollback keeps every unmanaged file and reports the retained backup when restoration fails. Provide before/after assertions for sync, cleanup and setup. |
| Hooks and settings | Resolve H-1, H-2, H-11 and M-15 against the host contracts in §2. | A real linked-worktree commit, an idempotent permission merge and a Bash hook fixture that preserves prompt behavior. |
| Sources and packaging | Resolve ECC bytes and npm dependency trees from reviewed pins. Keep GitHub fork metadata, package identity and pack origins distinct. | Give core a verified file manifest and integrity failures, and give release engineering an installed-tarball smoke result. |
| v2 core and adapters | Merge the plan, ledger and recovery contract first. Claude and Codex teams can then implement independent renderers against the same fixtures. | Integrate through the CLI with both hosts selected. Planning and ordinary diagnosis perform zero writes. After a successful apply, the next plan is empty. Uninstall preserves user text in shared files. |

For each handoff, record the finding IDs, fixture input, command, host/OS versions and observed result. A documented capability, a passing renderer test and a successful host run answer different questions. Keep these evidence fields separate in the phase exit report.
