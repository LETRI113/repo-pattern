# Workspace Workflow Guardrails

- **Inline First, Max 4 Subagents, No Isolation:** Handle direct lookups, edits, tests, and localized reviews inline. Only spawn subagents for genuinely independent multi-file tasks with non-overlapping scopes, **never launch more than 4 concurrent subagents at once** (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=4`), and **never use git worktrees or `isolation` (`EnterWorktree` or `Agent` `isolation: "worktree" | "remote"`)**.
- **Verification & Security:** Run targeted checks before claiming work is done, and never commit secrets or weaken security invariants.
