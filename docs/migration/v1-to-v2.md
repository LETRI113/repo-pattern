# Migrate a local v1 workspace to a v2 manifest

Run the installed CLI from the project root. Migration reads the existing v1 configuration and lock from either the root or the nested `.repo-pattern/` layout. If both copies exist and disagree, compare the named files and resolve the discrepancy first. The old template already used `version: "2.0.0"`. The new manifest uses `schemaVersion: 2`.

## Setup across package versions

In 1.2.8, plain `repo-pattern setup` on a new project opens the v1 wizard. Use `setup --host claude,codex` to initialize and apply a v2 manifest.

With a 2.0.x package, `setup` is a deprecated alias for transactional initialization and apply. It applies the existing manifest when one is present. A v1 workspace receives a migration diagnostic. V1-specific setup flags, including `--setup-pipeline` and `--with-commit-msg-hook`, produce an argument error before any changes. Put pack selections in the manifest and use `repo-pattern install-git-hook` for the optional Git hook.

Use `repo-pattern init` then `repo-pattern apply` for new automation. In an initialized project use `repo-pattern apply`. The compatibility alias ends in 2.1.

## Preview and import

```sh
repo-pattern migrate --host claude,codex --dry-run
repo-pattern migrate --host claude,codex
repo-pattern plan --json
```

Migration creates `repo-pattern.config.json` and adjusts Git ignore rules for shared and private state. It preserves the v1 metadata and existing host files. The importer carries across the selected workflow, delivery mode, rule selection, disabled rules, optional skills and servers. An automatic rule profile continues to follow the project stack. When v1 records exact Git revisions for ECC or selected optional skills, migration writes them to the shared lock in the same transaction as the manifest. Conflicting revisions or unexpected repository URLs stop the import. A subsequent migration preserves an existing v2 lock, including updates reviewed since the first import. It starts with inherited host permissions. Check the manifest before applying. An existing v1-managed attribution hook set to `off` carries over when the effective Claude commit and PR attribution fields are both empty. Custom attribution and host permissions stay under the existing host settings. If local plugin activation, a local marketplace source or a local scalar permission conflicts with a requested manifest setting, the plan identifies the key in `.claude/settings.local.json`. Reconcile that key while preserving unrelated settings and credentials. Credentials come from the host environment. Keep provider tokens in a local secret store or the existing private host settings.

For a repository with the v1-generated wildcard metadata ignore, migration opens the known root and nested exceptions needed to share the lock and instructions. Migration appends these rules after the effective v1 exclusions and preserves the original bytes and newline style in both ignore files. Other project ignore rules that exclude shared files require review. Inspect both levels with Git.

```sh
git check-ignore -v --no-index .repo-pattern/lock.json AGENTS.md CLAUDE.md
git check-ignore -v --no-index .repo-pattern/state/ledger.json .claude/settings.local.json
```

## Apply and verify

```sh
repo-pattern apply
repo-pattern doctor --json
repo-pattern plan
```

The first apply records ownership of its changes in the private ledger. Identical pre-existing files can satisfy a plan without becoming owned. For shared Markdown the CLI owns its marked block. For native project settings it tracks the values it contributes. A conflicting file stops the transaction. Review the file and either reconcile it or use `--on-conflict=backup` after inspecting the complete plan. The latter authorizes replacement of conflicting files and saves their previous bytes under `.repo-pattern/state/backups/`.

Review the manifest, `.repo-pattern/lock.json`, per-server npm locks and shared instructions for version control. A fresh clone restores project-local state with `repo-pattern apply`. For offline use, provide the pinned Git objects and npm artifacts or verified runtime required by the selected packs. The gstack runtime has a separate preparation step. [gstack installation](../packs/gstack.md) · [MCP dependency locks](../packs/npm-runtimes.md)

## Refresh, recover or remove

If a v2 lock or local ledger survives but the manifest is missing, restore `repo-pattern.config.json` from version control or backup. After an interrupted operation, run `repo-pattern recover --dry-run` and inspect the pending transaction first. Both `init` and `setup` check the existing state before offering to create a manifest.

- Edit `packs.ecc.delivery` to switch between standalone and plugin delivery. Set `rulesEnabled` to `false` to remove managed standalone rules and workflows. Preview the resulting changes with `plan`.
- Regular refreshes use the project lock. To review a bundled source update, run `repo-pattern update ecc --dry-run`. To review a particular Git commit, add `--revision <full-commit-sha>`. Apply the same command with `--yes` after reviewing the revisions and selected files.
- If an operation was interrupted, run `repo-pattern recover --dry-run` followed by `repo-pattern recover`. A conflicting user edit leaves the backup in the reported transaction directory. Preserve that directory while resolving the file.
- On a shared workspace, `recover --dry-run` lists foreign writer claims by ID. Confirm on the machine that created the claim that the original process has stopped. Run `repo-pattern recover --release-claim <claim-id>` for that exact claim, then run `repo-pattern recover` to process the journal. A foreign claim can belong to a running process regardless of its age.
- Preview removal with `repo-pattern uninstall --dry-run`. Uninstall removes ledger-owned outputs and restores saved originals when the current files allow it. The manifest, shared locks and reusable runtime caches remain available for reinstall.

To remove the opt-in Git hook, run `repo-pattern remove-git-hook`. The wrapper checks the preserved project hook against its installation fingerprint before each commit. If removal is interrupted, rerun the command. It verifies the recorded backup before completing the restoration.
