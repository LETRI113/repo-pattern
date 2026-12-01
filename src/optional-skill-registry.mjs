export const OPTIONAL_SKILLS = [
  {
    value: "taste",
    label: "taste",
    description: "UI taste/design skills (MIT)",
    source: "https://github.com/Leonxlnx/taste-skill.git",
    revision: "b17742737e796305d829b3ad39eda3add0d79060",
    license: "MIT",
    plugin: { marketplace: "taste-skill", name: "taste-skill" },
    installedDirs: ["brandkit", "brutalist-skill", "gpt-tasteskill", "imagegen-frontend-mobile", "imagegen-frontend-web", "image-to-code-skill", "minimalist-skill", "output-skill", "redesign-skill", "soft-skill", "stitch-skill", "taste-skill", "taste-skill-v1"],
    sourceDir: "skills"
  },
  {
    value: "document-specialist",
    label: "document-specialist",
    description: "documentation specialist skill (license not declared; user opt-in only)",
    source: "https://github.com/SpillwaveSolutions/document-specialist-skill.git",
    revision: "4d50d302b9f40e8eafec72d78a86676cdd9511ac",
    license: "NOASSERTION",
    installedDirs: ["document-specialist-skill"],
    destName: "document-specialist-skill"
  },
  {
    value: "ui-ux-pro-max",
    label: "ui-ux-pro-max",
    description: "UI/UX design intelligence skill (MIT; requires Python 3.x)",
    source: "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill.git",
    revision: "4baa399d00da806f83ed93652172f66943205153",
    license: "MIT",
    plugin: { marketplace: "ui-ux-pro-max-skill", name: "ui-ux-pro-max" },
    installedDirs: ["ui-ux-pro-max"],
    sourceSubdir: ".claude/skills/ui-ux-pro-max",
    destName: "ui-ux-pro-max"
  },
  {
    value: "impeccable",
    label: "impeccable",
    description: "visual design QA plugin (Apache-2.0)",
    source: "https://github.com/pbakaus/impeccable.git",
    revision: "88f52ac4e6a5ce99d39a0f5d89e7ac3a168910f5",
    license: "Apache-2.0",
    plugin: { marketplace: "impeccable", name: "impeccable" },
    installedDirs: ["impeccable"],
    sourceSubdir: ".claude/skills/impeccable",
    destName: "impeccable",
    partialClone: true
  },
  {
    value: "huashu-design",
    label: "huashu-design",
    description: "multimedia design skill (MIT; may require Node, Playwright, Python, ffmpeg)",
    source: "https://github.com/alchaincyf/huashu-design.git",
    revision: "0e7ec8aca0058184c1a9e06e57697e84f68a3f0f",
    license: "MIT",
    installedDirs: ["huashu-design"],
    includePaths: ["SKILL.md", "assets", "references", "scripts", "demos", "package.json", "package-lock.json", "README.md", "README.en.md", "LICENSE"],
    destName: "huashu-design",
    partialClone: true
  },
  {
    value: "nextjs-pattern",
    label: "nextjs-pattern",
    description: "Next.js project pattern skill (MIT)",
    source: "https://github.com/NegiKirin/nextjs-pattern.git",
    revision: "d5b1ac4ea33f6054841ed9d8005ac587ab2a9a5d",
    license: "MIT",
    installedDirs: ["nextjs-pattern"],
    destName: "nextjs-pattern"
  },
  {
    value: "fastapi-pattern",
    label: "fastapi-pattern",
    description: "FastAPI project pattern skill (MIT)",
    source: "https://github.com/NegiKirin/fastapi-pattern.git",
    revision: "3abf484af46765c01a476b2ef61bb211b2b5bab8",
    license: "MIT",
    installedDirs: ["fastapi-pattern"],
    destName: "fastapi-pattern"
  },
  {
    value: "herdr",
    label: "herdr",
    description: "Herdr terminal multiplexer control skill (AGPL-3.0-or-later; user opt-in only)",
    source: "https://github.com/ogulcancelik/herdr.git",
    revision: "9450b168c727e9e4cbee95e6edf4f11cfe6f2154",
    license: "AGPL-3.0-or-later",
    installedDirs: ["herdr"],
    includePaths: ["SKILL.md"],
    destName: "herdr",
    partialClone: true
  }
];
