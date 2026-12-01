# Phase 0 regression evidence

Twelve assertions covering H-1 through H-11 failed against the fork integration base and passed against the hotfix working tree on 2026-11-30. Seven are existing repository tests. Five additional local checks isolate pin validation, package version selection, ownership preflight and rollback. The ECC suite also exercised the completed rollback and recovery paths on the hotfix. [Review and acceptance criteria](2026-11-30-full-review-and-multi-agent-replatform-plan.md)

The base was a disposable extraction of `git archive e1ffe9abd0251c50c8bda33ff1d088fea856adbb`. Its production files came from that commit. The seven repository tests were copied from `feat/workspace-replatform` so both runs asserted the same behavior. Both trees used the installed dependency directory, macOS 27.0.1 arm64, Node 26.12.1 and Apple Git 2.50.1. Temporary home and fixture directories kept Git configuration and workspace files local to these runs. Git permitted file transport only. All credentials used by fixtures were dummy values.

| Finding | Fixture and observation on the original checkout | Observation on the hotfix |
| --- | --- | --- |
| H-1 | A linked worktree had no Claude settings. Its shared managed hook made a real local commit exit 1. | The commit succeeded and its co-author trailer survived. |
| H-2 | A harmless multiline Bash tool input produced a top-level allow decision. The returned input lost its description and timeout. | The executable hook returned the nested PreToolUse object with the complete replacement input. It left the decision to the host. |
| H-3 | Read-only source validation accepted a local fixture whose HEAD had advanced one empty commit beyond the requested revision. | Validation rejected the revision mismatch. The separate pinned-source tests also verified the selected command and skill bytes offline. |
| H-4 | Zero of seven server definitions specified an exact entry-package version. MCP value generation substituted the dummy Context7 key into shared configuration. | All seven definitions selected an exact version. The generated value preserved the environment-variable reference. |
| H-5 | Provisioning appended the general-purpose `bin/` pattern to an existing project ignore file. | The original user rule stayed present and all seven unrelated patterns in the regression assertion stayed absent. |
| H-6 | A cleanup dry run accepted a lock containing a skill name with a space. | The dry run rejected the invalid name. The existing ownership test also verified that a symlinked parent stops cleanup before backup. |
| H-7 | During a second sync, the first skill moved to a separate fixture directory and the second move reported an I/O failure. Rollback failed to call the inverse for the first move. Its bytes remained available in the separate fixture directory. | Rollback called the inverse and restored the original skill bytes. The existing transaction test independently exercised the ordinary backup directory and retained a backup after an injected restoration failure. |
| H-8 | A pre-existing empty skill directory had the same name as a selected ECC skill. Sync reached an injected stop at the first rename. | Sync raised the ownership conflict before the first rename. The repository test also preserved a pre-existing descriptor and workflow file byte-for-byte. |
| H-9 | After provisioning rejected an invalid pack on an empty target, the target still contained `.claude` and `.repo-pattern`. | The target directory was empty and the audit classified it as `EMPTY`. |
| H-10 | After adding an unowned command, audit still marked the command inventory as managed. The assertion stopped the baseline run before a refresh. | Audit identified the extra entry. Refresh and cleanup both reported a conflict, preserving both commands and the original lock. |
| H-11 | Two settings updates left the original two denies unchanged while three required denies remained missing. | The result contained the union exactly once, including `ExitWorktree`. The custom ask rule and additional directory also survived. |

## Commands and observations

The seven checked-in regressions returned 7 failures on the original and 7 passes on the hotfix.

```sh
node --test --test-name-pattern 'shared linked-worktree|generated attribution hook executes|MCP server selection and persistence|an invalid standalone pack|base setup keeps|upgrading an existing policy|audit, rules and clear' \
  test/setup/workspace-review.test.mjs test/setup/mcp-and-settings.test.mjs \
  test/setup/mcp-attribution-contract.test.mjs test/setup/commit-msg-hook-composition.test.mjs \
  test/ecc/workflow-ownership.test.mjs
```

The five local assertions used `validateEccAgentSource`, `readMcpConfig`, `clearEccRules` and `applyEccRules`. The rollback fixture redirected the first backup to a separate temporary directory so the original bytes stayed recoverable on both implementations. The collision fixture halted before any rename. Local evidence for this execution is in `/private/tmp/kwork-phase0-evidence.hqnNqi/`, including `preflight.mjs`, `red.log`, `green.log`, `preflight-red.log`, `preflight-green.log` and `ecc-green.log`. The temporary files last for the lifetime of that host's temporary storage.

The checked-in ECC command below passed all eight tests on the hotfix. These cases include offline source integrity, detached revision installation, ownership checks before cleanup, rollback after an interrupted promotion and backup retention after a restoration failure.

```sh
node --test test/ecc/pinned-source.test.mjs test/ecc/workflow-ownership.test.mjs
```

These measurements cover the local filesystem, Git, hook subprocess contracts and generated settings. Actual permission prompting in an authenticated Claude session, hosted CI results on Linux and Windows, and released-package provenance have separate acceptance gates.
