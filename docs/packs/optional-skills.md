# Optional skill packs

List the desired IDs under `packs.skills` in the manifest. Claude uses the pinned marketplace for entries marked **plugin**. Codex uses selected files from the same pinned Git source. The other entries use project-local skill directories. Each installed skill requires a `SKILL.md` descriptor.

| ID | Purpose | Claude delivery | Source and license recorded by the catalog |
| --- | --- | --- | --- |
| `taste` | UI and visual design | Plugin | [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill/tree/b17742737e796305d829b3ad39eda3add0d79060) · MIT |
| `ui-ux-pro-max` | UI and UX design workflows | Plugin | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/4baa399d00da806f83ed93652172f66943205153) · MIT |
| `impeccable` | Design quality checks | Plugin | [pbakaus/impeccable](https://github.com/pbakaus/impeccable/tree/88f52ac4e6a5ce99d39a0f5d89e7ac3a168910f5) · Apache-2.0 |
| `huashu-design` | Multimedia design workflows | Files | [alchaincyf/huashu-design](https://github.com/alchaincyf/huashu-design/tree/0e7ec8aca0058184c1a9e06e57697e84f68a3f0f) · MIT |
| `document-specialist` | Document editing and preparation | Files | [SpillwaveSolutions/document-specialist-skill](https://github.com/SpillwaveSolutions/document-specialist-skill/tree/4d50d302b9f40e8eafec72d78a86676cdd9511ac) · License undeclared |
| `nextjs-pattern` | Next.js project conventions | Files | [NegiKirin/nextjs-pattern](https://github.com/NegiKirin/nextjs-pattern/tree/d5b1ac4ea33f6054841ed9d8005ac587ab2a9a5d) · MIT |
| `fastapi-pattern` | FastAPI project conventions | Files | [NegiKirin/fastapi-pattern](https://github.com/NegiKirin/fastapi-pattern/tree/3abf484af46765c01a476b2ef61bb211b2b5bab8) · MIT |
| `herdr` | Herdr terminal workflow | Files | [ogulcancelik/herdr](https://github.com/ogulcancelik/herdr/tree/9450b168c727e9e4cbee95e6edf4f11cfe6f2154) · AGPL-3.0-or-later |

Each selected entry appears as `skill:<id>` in the shared lock. An empty list keeps optional packs disabled. For example, `repo-pattern update skill:nextjs-pattern --dry-run` previews the bundled revision for that pack. A team can also maintain its own project-local skills alongside generated output.
