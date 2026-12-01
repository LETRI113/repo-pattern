# ECC and MCP sources

ECC rules, agents, workflows and skills come from [affaan-m/ECC at 4adeee6](https://github.com/affaan-m/ECC/commit/4adeee6732a12d1540f49a4d50a38ce8c97f9a53). The CLI checks the origin and commit, verifies selected source surfaces against Git blob identities, and stages verified bytes before transforming them. A populated `.repo-pattern/cache/ECC` can be replayed via `repo-pattern rules --offline`. Move a stale checkout aside before refreshing. [Manifest configuration and host mappings](ecc.md)

The bundled MCP definitions pin the top-level package versions below. The v1 installer emits an `npx` launcher. The v2 CLI records the selected dependency trees, verifies integrity and installs local Node entry points. [V2 MCP runtime locks](npm-runtimes.md)

| Server | Exact npm package | Publisher project and license declared in registry | Purpose and alternative |
| --- | --- | --- | --- |
| Chrome DevTools | `chrome-devtools-mcp@1.14.0` | [ChromeDevTools](https://github.com/ChromeDevTools/chrome-devtools-mcp), Apache-2.0 | Inspects browser state. Chrome’s built-in DevTools also provides a local inspector. |
| Context7 | `@upstash/context7-mcp@4.9.1` | [Upstash](https://github.com/upstash/context7), MIT | Looks up library documentation. Teams can consult the library’s official documentation directly. |
| GitNexus | `@duytransipher/gitnexus@1.8.6` | [DuyTranSipher fork](https://github.com/DuyTranSipher/sipher-git-nexus), PolyForm-Noncommercial-1.0.0. Retained for compatibility with existing indexes. | Queries a code index. New projects can also use the upstream `gitnexus` package. [Upstream GitNexus](https://github.com/abhigyanpatwari/GitNexus) |
| Playwright | `@playwright/mcp@0.0.86` | [Microsoft](https://github.com/microsoft/playwright-mcp), Apache-2.0 | Controls a browser through MCP. Project-owned Playwright tests can automate the same application. |
| shadcn | `shadcn@4.23.1` | [shadcn-ui](https://github.com/shadcn-ui/ui), MIT | Works with component registries. The project can use the shadcn CLI directly. |
| shadcn Studio | `shadcn-studio-mcp@1.1.0` | [ThemeSelection's shadcn Studio](https://shadcnstudio.com), MIT | Provides Studio components. The shadcn server supports standard registries. |
| Tavily | `tavily-mcp@0.2.22` | [Tavily](https://github.com/tavily-ai/tavily-mcp), MIT | Searches the web. A team can consult its chosen sources directly. |

The pins were checked against Git and the npm registry on 2026-11-30. When changing a pin, inspect the upstream diff and license, check Node compatibility, and run each affected workflow. Use shell environment references for credentials. Setup stops if a legacy literal has not been exported, so the old key can be recovered before the file is migrated.

Run `repo-pattern update ecc --revision <full-commit> --dry-run` to review a Git pack update. The report shows the old and new commit IDs and every added, modified or deleted upstream path, including changes outside the selected rules and workflows. The JSON report places these entries in `upstream[].files`. Workspace operations appear separately in `steps`. Offline review requires both committed trees in the local cache. A dry run or a declined confirmation leaves the workspace and its cache intact.
