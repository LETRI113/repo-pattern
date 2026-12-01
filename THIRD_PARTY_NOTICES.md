# Third-party notices

## ECC

ECC (Everything Claude Code) is distributed under the MIT License. Copyright (c) 2026 Affaan Mustafa. The standalone pack reads selected rules, agent definitions, commands and skill files from a pinned Git tree. The Claude plugin option registers the ECC marketplace at the selected revision. [Pinned license](https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/LICENSE) · [ECC delivery and host mappings](docs/packs/ecc.md)

## gstack

gstack is distributed under the MIT License. Copyright (c) 2026 Garry Tan. The v1 gstack pipeline and v2 `prepare-gstack` run the pinned upstream installer with `--local` and an isolated installer home. In v2 each clone prepares a private runtime. Applying the manifest installs its Claude skill files in the project. [Pinned license](https://github.com/garrytan/gstack/blob/237371474bda407ccd2344f696b9508c55006c2d/LICENSE) · [gstack preparation and installed files](docs/packs/gstack.md)

## Karpathy-inspired guidelines

repo-pattern includes Claude Code behavioral guidelines from `multica-ai/andrej-karpathy-skills` in `.claude/CLAUDE.md`.

- Source: https://github.com/multica-ai/andrej-karpathy-skills
- License: MIT

## Optional external skills

The manifest selects optional skills by catalog ID. For file-based delivery, the adapters copy the selected upstream files to `.claude/skills/` or `.agents/skills/`. Claude registers the catalog’s plugin entries through their pinned marketplaces. The vendored Herdr integration script has its own attribution below. [Catalog, revisions and delivery methods](docs/packs/optional-skills.md)

### taste-skill

- Source: https://github.com/Leonxlnx/taste-skill/
- License: MIT
- Copyright (c) 2026 Leonxlnx

### document-specialist-skill

- Source: https://github.com/SpillwaveSolutions/document-specialist-skill/
- License: NOASSERTION — no license was declared in the visible repository metadata during review on 2026-07-06. Use only when you accept that upstream source.

### ui-ux-pro-max

- Source: https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/
- License: MIT
- Copyright (c) 2024 Next Level Builder

### impeccable

- Source: https://github.com/pbakaus/impeccable/
- License: Apache-2.0
- Copyright 2025 Paul Bakaus

### huashu-design

- Source: https://github.com/alchaincyf/huashu-design/
- License: MIT
- Copyright (c) 2026 alchaincyf (花叔 · 花生)

### nextjs-pattern

- Source: https://github.com/NegiKirin/nextjs-pattern/
- License: MIT

### fastapi-pattern

- Source: https://github.com/NegiKirin/fastapi-pattern/
- License: MIT

### Herdr

- Source: https://github.com/ogulcancelik/herdr/
- License: AGPL-3.0-or-later or commercial
- Copyright (c) 2025 Ogulcan Celik and contributors

The optional skill retains its existing AGPL-3.0-or-later revision. Separately,
repo-pattern vendors the unmodified Claude integration script (version 9) from
revision `c5051933f812a07e8014cd11dde2e2caac3af84c`, whose upstream license is
Apache-2.0:

- Script: https://github.com/ogulcancelik/herdr/blob/c5051933f812a07e8014cd11dde2e2caac3af84c/src/integration/assets/claude/herdr-agent-state.sh
- License: https://github.com/ogulcancelik/herdr/blob/c5051933f812a07e8014cd11dde2e2caac3af84c/LICENSE
- Repository-owned copies: `src/vendor/herdr/herdr-agent-state.sh` and `src/vendor/herdr/LICENSE`.
- Verified on 2026-10-03 against the authoritative upstream files; both copies are byte-identical. No root upstream `NOTICE` file exists at that revision.

Fresh setup selecting Herdr copies the script to `.claude/hooks/herdr-agent-state.sh`
and merges one `SessionStart` command into project `.claude/settings.json` using
`$CLAUDE_PROJECT_DIR`. It does not run Herdr's installer, install the binary,
modify user settings, or migrate existing projects. The runtime requires a POSIX
shell and `python3`; missing Python, execution outside Herdr, subagent events,
and unavailable sockets are harmless no-ops. The integration reports the main
session through `pane.report_agent_session` only when Herdr supplies its environment.
Dry-run previews the script copy and hook merge without writing either.
