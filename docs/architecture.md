# Architecture

## Module map

```text
bin/repo-pattern.mjs       routes legacy and manifest commands
packages/cli/              manifest CLI, v1 import and project metadata
packages/core/             schemas, planner, ownership, safe filesystem writes, journal and recovery
packages/adapters/         Claude and Codex rendering and read-only diagnostics
packages/packs/            pinned Git sources, npm runtimes and gstack integration
schemas/                   published manifest, lock and ledger schemas
src/                       runtime implementation
  cli.mjs                  parsing, dispatch, package-root resolution, exit handling
  setup/                   setup orchestration, provisioning, settings, permissions
  ecc/                     ECC rules, source, manifests, and synchronization
  gstack/                  gstack setup, runtime, upstream, and documents
  ui/                      prompts, wizard, interaction, and progress adapters
    mcp-interaction.mjs    interactive MCP configuration prompts and validation
    reports.mjs            doctor/report presentation and terminal-safe formatting
  shared/                  filesystem and Git progress primitives
  vendor/                  vendored runtime assets and licenses
  audit.mjs, doctor.mjs,
  cleanup.mjs, mcp.mjs,
  skills.mjs, herdr.mjs,
  project-detect.mjs       runtime feature modules
test/                      native node:test contract tests and fixtures
scripts/                   coverage and module-check tooling; migrated tests live under test/
```

The npm package ships `bin/repo-pattern.mjs`, the bundled manifest CLI at `dist/v2.mjs`, the JSON schemas, `src/`, the required `.claude.example/` templates, `mcp/servers/`, `.repo-pattern.example.json`, runtime documentation, README, and licenses. The explicit `package.json` `files` allowlist excludes tests, fixtures, development scripts, internal plans, and CI workflows. `src/vendor/` is runtime content and retains its vendored license.

## Dependency direction

The executable loads `src/cli.mjs` for the v1 wizard and `dist/v2.mjs` for manifest commands. Both locate packaged templates relative to the installed executable. In a manifest project, `setup` uses the same planner and transaction as `apply`, and `doctor` checks the v2 ledger. On a fresh project an explicit host selection on `setup` includes manifest creation in that transaction.

The host registry in `packages/adapters/hosts.ts` connects each local client to its detection, project capabilities, verification and rendering functions. The resolver reads native settings and template assets before rendering. Each host renderer takes these inputs and returns desired files. JSON and TOML changes use the shared ownership planner so the same merge rules govern apply, recovery planning and uninstall.

The manifest describes the requested hosts and packs. Adapters render prospective file contents from selected pins. The planner compares desired bytes, current files and local ownership, then passes approved file changes to a journaled transaction. The shareable lock records source identity. The private ledger records the contributions and backups needed to reverse a local installation. A separate preparation step builds gstack at a stable private location before its publications enter the workspace transaction.

The transaction checks each planned file’s content and mode again after runtime staging. It records the identity of each parent directory it creates. During rollback it removes a matching empty directory and preserves one created or replaced by another writer. Older journals that list a directory by name alone leave that directory in place. The transaction syncs staged files, journal records and affected directories. On Linux and macOS, a directory sync error stops the transaction. On Windows, staged runtime files are opened with write access for flushing. Node can reject opening or syncing a directory on Windows, so directory persistence after a power loss depends on the filesystem. The crash fixtures exercise recovery after process termination. [Windows file flush requirements](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers)

Feature modules own execution and receive output or progress adapters where presentation is required. `src/ui/` owns Ink, React, prompts, wizard behavior, TTY decisions, and progress rendering. Setup and provisioning do not import Ink or React, inspect TTY state, ask questions, or create renderers. Provisioning executes resolved selections and owns backup, rollback, recovery, and result boundaries.

`src/shared/` stays below application and feature modules. ECC and gstack are independent feature groups; neither imports the other. Runtime modules may use templates, MCP definitions, and vendored assets through package-root paths. Tests and scripts exercise the runtime but are not runtime dependencies and are not packaged.

## Verification

Run focused native tests while iterating:

```bash
node --test --test-concurrency=1 test/cli/cli-contract.test.mjs
node --test --test-concurrency=1 test/setup/setup-contract.test.mjs
node --test --test-concurrency=1 test/ecc/ecc-contract.test.mjs
node --test --test-concurrency=1 test/gstack/gstack-contract.test.mjs
node --test --test-concurrency=1 test/ui/ui-contract.test.mjs
node --test --test-concurrency=1 test/shared/shared-contract.test.mjs
```

Run the repository gates before submitting:

```bash
npm test
npm run test:coverage
npm run check:module-limits
```

Coverage includes every JavaScript runtime file under `src/` and `bin/`, including unloaded files. The minimum is 80% for functions and branches. Changed-line coverage remains diagnostic output. Do not use ignore pragmas or weaken validators.

Package verification requires a real `npm pack`, installation outside the checkout, execution from a different working directory, help/version checks, fixture-backed offline setup, runtime template/MCP/vendor resolution, and archive inspection. `npm pack --dry-run` alone is insufficient.

## CI and evidence boundaries

See the [development guide](development.md) for the operating-system and Node matrix, validation commands and release gates. Source selection tests use local Git fixtures and verified object IDs. Package smoke tests run an installed tarball in a temporary project. The [host guides](hosts/codex.md) record the environment and observations for native discovery checks.
