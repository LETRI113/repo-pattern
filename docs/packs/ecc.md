# ECC for Claude Code and Codex

ECC supplies stack-specific rules, skills, commands and agent definitions. The bundled pin is `4adeee6732a12d1540f49a4d50a38ce8c97f9a53` from Affaan Mustafa’s ECC repository, distributed under the MIT License. A project can also use its own instructions, skills and roles by omitting `packs.ecc` from the manifest. [Upstream tree](https://github.com/affaan-m/ECC/tree/4adeee6732a12d1540f49a4d50a38ce8c97f9a53) · [License](https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/LICENSE)

## Select the pack

Set the following `ecc` entry inside `packs` in `repo-pattern.config.json`.

```json
{
  "ecc": {
    "delivery": "standalone",
    "rules": [],
    "allAgents": false
  }
}
```

An empty `rules` array detects the project stack. An explicit list such as `["python"]` selects those rules and the common pack. Agent and command selection follows the stack. Set `allAgents` to `true` to request every agent. Set `rulesEnabled` to `false` to remove managed standalone rules and workflows. Run `repo-pattern plan` to review the resulting files and conflicts before applying.

| Host | Files and configuration |
| --- | --- |
| Claude Code, standalone | Selected rules under `.claude/rules/ecc/`, agents under `.claude/agents/`, command files under `.claude/commands/` and skills under `.claude/skills/`. If upstream provides a command and skill with the same slash name, the skill supplies the workflow. |
| Claude Code, plugin | Set `delivery` to `"plugin"` to register the pinned marketplace and enable `ecc@ecc`. The host manages plugin activation. |
| Codex | The adapter references selected rule files from shared instructions and installs compatible skills under `.agents/skills/` and roles under `.codex/agents/`. Claude plugin delivery still permits Codex file delivery. Inspect the plan or doctor findings for definitions that require a native mapping. |

## Review a pin change

Normal refresh uses the shared lock. To inspect another revision, run `repo-pattern update ecc --revision <full-commit-sha> --dry-run`. Review the upstream file changes and the workspace operations. Run the update again to confirm. Offline replay requires the selected commit and blobs in the project cache. [Source verification](sources.md) · [Claude Code](../hosts/claude-code.md) · [Codex](../hosts/codex.md)
