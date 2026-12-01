# gstack for Claude Code

The gstack pack runs the upstream local installer for Claude and publishes its skills into the project. It requires Git, Bun 1.4.2 or later, and the platform libraries needed by Chromium. Garry Tan publishes gstack under the MIT License. The bundled source revision is `237371474bda407ccd2344f696b9508c55006c2d`. Projects that only need browser automation can select the Playwright MCP server. [MCP runtimes](npm-runtimes.md) [Upstream source at the reviewed revision](https://github.com/garrytan/gstack/tree/237371474bda407ccd2344f696b9508c55006c2d)

In a v2 workspace, enable `packs.gstack` in `repo-pattern.config.json` and include `claude` in `hosts`. Run the following from the project root.

```sh
repo-pattern prepare-gstack --dry-run
repo-pattern prepare-gstack
repo-pattern plan --offline
repo-pattern apply --offline
repo-pattern doctor --offline
```

Preparation uses the commit in the shared lock or the bundled revision on a new installation. To review an upgrade, prepare its exact commit with `repo-pattern prepare-gstack --revision <sha>`, then use `repo-pattern update gstack --revision <sha> --dry-run` to inspect it. The update command promotes the reviewed pin and host files together.

Preparation builds a project-local runtime at a stable path under `.repo-pattern/runtime/gstack/`. The installer runs with a private home, a restricted environment and the pinned checkout. Preparation verifies the native installation and records its active directory and executable hashes. A failed preparation reports its build directory. A subsequent attempt allocates a fresh directory.

Apply copies the upstream Claude publications, including their sidecars and executable modes, through the workspace transaction. The native installer embeds the checkout path in its published files. Each clone prepares its own runtime. Its local ledger records the installed bytes and its shared lock records the gstack source commit. Apply adds exact entries for the owned publications to `.claude/skills/.gitignore`, preserving sibling files and existing ignore rules. A tracked publication requires an explicit Git index change before installation. Local Claude settings supply the runtime and state paths. Uninstall removes the v2-owned publications and settings contributions. The private runtime remains available for offline reinstallation. Moving the project changes the absolute paths embedded by the native installer and requires rebuilding its runtime.

Migration recognizes a v1 native installation when its pinned checkout, source documents, publications, runtime files and settings pass verification. The v1 installation retains ownership of its publications. A new checkout of the project needs a local preparation. Codex receives a capability finding when this Claude runtime is selected.

## Native browser smoke on macOS

The packed CLI 1.2.8 completed `init --host claude`, `prepare-gstack`, `apply --offline` and `doctor --offline` on macOS 27.0.1 arm64 with Node 26.12.1 and Bun 1.4.3. Doctor returned zero findings. The runtime used commit `237371474bda407ccd2344f696b9508c55006c2d`. Its published `browse` executable opened a loopback HTTP page, returned the expected `repo-pattern-ready` paragraph inside the browser's external-content markers, saved a 1280 × 720 PNG and stopped its browser server.

The upstream document `ship/sections/apple-release.md` mentions an older uppercase name inside an HTML comment. On a case-insensitive volume, the filesystem accepts that spelling while Git requires the exact tree path. Document discovery now skips comments and resolves references against the regular Markdown files in the pinned tree. The regression also covers an untracked local document and active links with incorrect casing.

## Native browser smoke on Linux

On 2026-11-30, the packaged CLI 1.2.8 completed `prepare-gstack`, `apply --offline` and `doctor --offline` in a fresh Claude workspace. All three commands returned status 0 with empty findings. The fixture used Ubuntu 24.04.5 arm64 in `mcr.microsoft.com/playwright:v1.65.0-noble`, Node 26.13.1 and Bun 1.4.3, under a non-root account. The installed checkout's HEAD matched `237371474bda407ccd2344f696b9508c55006c2d`.

The prepared runtime contained Playwright and Playwright Core 1.65.0 and Chromium revision 1254. Its browser reported version 158.0.8127.18 and read the expected paragraph from a local HTML file. The installed gstack `browse` executable also opened that file with `goto` and returned the exact text `repo-pattern-ready` with `text`.

A separate run using the stock `node:24.22.3-bookworm` arm64 image stopped during preparation. The upstream installer reported failure at the Chromium post-install launch. That image lacked browser dependencies including `libnss3`, `libgbm1` and `libasound2`. The successful Ubuntu run used the libraries supplied by the Playwright image.
