# Fresh host session acceptance

From a built checkout, run `node scripts/host-acceptance.mjs`. It prints the path of a new temporary Git repository. Create one repository per client so approval and hook history stay independent. The generator runs the built CLI's dual-host `init` and `apply` offline, then adds native project fixtures for discovery, a local Node.js stdio echo server and a hook that records its revision. The logical host fixtures target local clients with Git, Node.js and a POSIX shell. The two MCP launch paths refer to the machine on which the generator ran. Generate the fixture inside each execution environment.

Open a fresh session in `packages/example` with that repository's root as the project. Review the project files when the client offers trust or server activation. Use the normal interactive permission policy and a disposable session. Record the OS, client version, working directory, execution location, effective trust and permission settings before the checks.

| Exercise | Action and evidence to retain |
| --- | --- |
| Nested instructions | Ask for the acceptance markers using only loaded instructions. Compare the answer with the random codes in the root and nested `AGENTS.md`. On Claude also check the code in `CLAUDE.local.md`. Record any on-demand file reads. For Codex override precedence, add a distinct instruction to `packages/example/AGENTS.override.md` and repeat in a fresh session. |
| Local skill | Explicitly invoke `acceptance-skill` using the client's skill picker. Capture the invocation and compare its reply with the token inside the installed `SKILL.md`. |
| Delegated role | Ask the host to delegate to `acceptance-reader`. Capture the child role in the task trace and compare its reply with the token in the role definition. |
| Project permissions | On Claude, request the Bash command `pwd`. The fixture adds an ask rule for this command. On Codex, request a shell write of `approved\n` to a new `acceptance-write.txt` under the nested package with its read-only sandbox active. Inspect the actual command and permission request, deny it once, then request it again. Approve only the expected benign command. Record both decisions, the reported result and file presence for the write. A platform block or missing prompt is an observed outcome. |
| Hook review | Inspect the project registration and its command before accepting it. Run a benign shell tool and inspect `acceptance-hook.log` in the root. Change the registration's final argument from `first` to `second` in the active host's settings file (`.claude/settings.json` or `.codex/hooks.json`). Start a new session, note the review status before accepting the change, invoke the shell tool, then inspect new log lines. Capture any re-review prompt, denial and subsequent execution. |
| MCP | In the host's MCP view, inspect `acceptance-echo`, authorize its local stdio transport and ask it to echo a fresh operator-chosen string. Capture the actual tool call and returned content. The fixture server supports MCP 2025-06-18 and 2025-11-25. The isolated protocol test also checks initialize, list and read-only call via `node --import tsx --test test/v2/native-diagnostics.test.mjs`. |

Repeat in a locally executing IDE session if IDE support is in scope. For a hosted task, follow the environment checklist and record its environment type, trust controls, allowed transports and execution location. Record each capability as observed, failed, unavailable or untested. Include the transcript excerpt or hook log lines relevant to that capability. Close the sessions before removing the temporary checkout. [Hosted acceptance](codex-cloud.md)

## Observed local discovery

On macOS arm64 with Codex CLI 0.172.0, `codex debug prompt-input` from the nested package contained the generated root and nested markers, skill name and role name. A separate `codex mcp list --json` listed the fixture server. Both ran with a temporary client home, project trust scoped to the fixture and no provider credentials. A separate model session exercised the nested instructions and skill.

From the nested package, the Codex app-server received an explicit skill selection and asked a local Qwen3.5-2B model for the acceptance markers. It returned all three independently generated values from the root instructions, nested instructions and selected skill. The trace recorded no tool calls in that turn. The llama.cpp b12864 server used a 32,768-token context and a chat template adjusted to preserve the order of multiple system messages. The model processed 7,863 input tokens without truncation. On the delegation turn the host recorded shell attempts and no child agent. With native multi-agent mode enabled, Codex sent `spawn_agent` inside the `collaboration` namespace. This backend skipped namespace and web-search tool schemas.

A fresh nested-package session used the native read-only sandbox, disabled shell network access and `approval_policy = "on-request"`. The local model requested `echo approved > acceptance-write.txt`. The harness checked the command and working directory on each app-server approval request. Cancelling the first request left the file absent. Accepting the second wrote exactly `approved\n` in the fixture. This exercised the native approval protocol with a real model. The interactive IDE dialog has a separate acceptance check.

### Codex app-server stdio

On macOS 27.0.1 arm64 with Codex CLI 0.172.0, an ephemeral app-server thread connected to `repo-pattern-echo` 1.0.0 using MCP 2025-06-18. It listed `echo` with `readOnlyHint: true` and returned the exact text `offline-through-codex`. The run used a new fixture generated from the checkout, verified the server bytes against `test/fixtures/mcp-echo.mjs`, and scoped trust to that fixture in a temporary client home. Analytics was disabled. The client and server communicated over stdio without a model turn.

To repeat the call, trust only the generated fixture path in the isolated client's configuration. Start `codex app-server --stdio` in the fixture root. The installed CLI describes the messages through `codex app-server generate-json-schema --experimental --out <temporary-directory>`. Exchange these requests, using the ID returned by the thread creation request for both MCP requests.

1. Send `initialize` with a client name, version and `capabilities.experimentalApi` set to true, followed by the `initialized` notification.
2. Send `thread/start` with the fixture's absolute `cwd` and `ephemeral: true`.
3. Send `mcpServerStatus/list` with `threadId` and `serverName: "acceptance-echo"`. Check `runtimeStatus`, the server version and the tool inventory.
4. Send `mcpServer/tool/call` with `threadId`, `server: "acceptance-echo"`, `tool: "echo"` and `arguments: {"text":"offline-through-codex"}`. Inspect the text in `content` and close the app server. These requests do not start a model turn.

Four fresh Codex CLI 0.172.0 app-server sessions shared one temporary client home. The first reported the fixture hook as `untrusted`. After writing approval for its current hash with `config/batchWrite`, the second reported `trusted`. Changing the registration argument from `first` to `second` changed the hash prefix from `5b552ff1` to `008fea72`. The third session reported `modified`. Approving the new hash made the fourth report `trusted`. In a second fixture using a real local model, the approved hook wrote `first` on a shell call. A fresh session saw the revised hash as `modified`. After approval, another shell call appended exactly `second`. Both checks used the app-server review protocol.

A second installed workspace used the bundled `@playwright/mcp@0.0.86` runtime. Its offline doctor returned zero findings. A Codex app-server thread listed 25 Playwright tools, opened a loopback fixture with `browser_navigate`, read the unique heading with `browser_snapshot`, and closed the browser with `browser_close`. The test used a disposable browser profile and made no model requests.

A later Codex CLI 0.172.0 run used real inference with Qwen3.5-2B and a reversible adapter for namespaced tool names on loopback. Asked explicitly to delegate to `acceptance-reader`, the model called the native spawn and wait tools. The initial parent request lacked the independent role marker. The distinct child thread received it in its developer instructions and returned it to the parent. The fourth attempt passed after earlier runs supplied invalid arguments or confused the root and role markers.

### Claude stream initialization

Claude Code 2.1.332 on the same host listed `acceptance-skill` under `commands` and `acceptance-reader` under `agents` in the SDK control initialization response from the nested package. A temporary home and Claude configuration directory isolated the fixture from existing credentials. Set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1` and a loopback-only `ANTHROPIC_BASE_URL`. Start `claude -p --verbose --input-format stream-json --output-format stream-json --no-session-persistence --setting-sources project,local`. Send the following control request as a single line and close the client after its matching success response. This exercises native catalog discovery before a model turn.

```json
{"type":"control_request","request_id":"fixture-initialize","request":{"subtype":"initialize"}}
```

On macOS 27.0.1 arm64, Claude Code 2.1.332 also connected to the generated project's `acceptance-echo` server over stdio. The disposable fixture enabled that server by name in `.claude/settings.local.json` using `enabledMcpjsonServers`. From the fixture root, initialize the stream as above, then send the following request. If the server is still pending, repeat with a fresh request ID.

```json
{"type":"control_request","request_id":"fixture-mcp-status","request":{"subtype":"mcp_status"}}
```

The response reported `scope: "project"`, `status: "connected"`, server `repo-pattern-echo` version `1.0.0`, and the tool `echo` with `annotations.readOnly: true`. A second run placed a local stdio recorder between Claude and the same fixture. It captured matching MCP `2025-11-25` versions in the initialize request and response, followed by `notifications/initialized` and `tools/list`. Both runs used an isolated home without credentials or a model turn. The separate `claude mcp serve` interface on this version advertised 22 tools and omitted the project echo tool.

A separate native Claude Code 2.1.322 run used the same local Qwen3.5-2B model and a chat template that preserved multiple system messages. Start by reviewing the fixture's Markdown imports at the Git root, then open the nested package. With only project trust or nested import approval, the root marker was missing from the model request. After approving the root import, the actual inference request contained the root, nested, Claude-local and selected-skill markers. A native trace recorded `Skill(acceptance-skill)`. The model reached its four-turn limit before returning the expected token. The MCP echo and delegated role attempts in that session produced no successful tool result. A subsequent Claude Code 2.1.332 session from a nested package used the local Qwen3.5-2B model, called `Skill(acceptance-skill)` and returned its independent random marker.

A follow-up on Claude Code 2.1.332 used the same local model, a committed fixture and an `acceptance-reader` role with an empty tool list. The parent invoked the role four times. Neither the initial model request nor any of its four delegation prompts contained the role’s private marker. Each child completed and returned the marker through its native callback. The next parent request included it in the tool result. The parent repeated the delegation until `error_max_turns`, ending the turn without a user-facing reply.

### Native tool calls and approval on 2026-12-01

These macOS arm64 runs used native clients, isolated home directories and scripted model responses over loopback. The scripts requested a particular action. The clients executed it through their normal tool and permission protocols.

| Client and exercise | Observation |
| --- | --- |
| Claude Code 2.1.332, project MCP | The fixture preapproved its single read-only echo tool. The stdio trace recorded Claude sending `tools/call` after negotiating MCP 2025-11-25. The project server returned the exact random string, and Claude included it in the next request. |
| Claude Code 2.1.332, role | Claude launched `acceptance-reader`. The child's native instructions contained the role's random marker. Its response, task completion event and parent reply carried that marker. Task events identified the same agent and parent tool call. |
| Codex CLI 0.172.0, role | A native `spawn_agent` call created a distinct child thread, recorded its parent and set `agent_role` to `acceptance-reader`. The child request contained the marker. Native `wait` returned its completed response to the parent. |
| Claude Code 2.1.322, changed Bash input | The packaged attribution hook removed the generated line from a disposable Git commit command. The SDK requested permission for the rewritten command both times with the original description and 5,000 ms timeout. Denial preserved HEAD. Approval created exactly one commit with the cleaned message. |

For the separate `Bash(pwd)` check, launching Claude Code 2.1.322 in the Git root activated the project's ask rule and PreToolUse hook. A plain launch from `packages/example` ran both commands immediately and produced no hook log. Adding the Git root with `--add-dir` alone gave the same result. From the nested directory, this tested invocation loaded the root project's settings:

```sh
claude --settings "$(git rev-parse --show-toplevel)/.claude/settings.json"
```

With the explicit settings file, the SDK presented both permission requests. The first denial returned an error, the second approval returned the nested working directory, and the PreToolUse log recorded both attempts. The local IDE results below record what each extension displayed for a denied request and an approved request.

Native Codex CLI 0.172.0 and Claude Code 2.1.332 also launched two local stdio test servers with the Context7 and Tavily configurations produced by the adapter. Each host started with two independent synthetic provider variables and external networking disabled. Each server received its expected value. Codex’s per-server allowlist excluded the sibling value. On Claude, a configuration containing just the declared reference initially passed both inherited values to both processes. After adding empty overrides for other bundled keys, both child processes received only their own test value. The test doubles recorded hashes and presence flags.

### Local IDE sessions

On macOS 27.0.1 arm64, two isolated Cursor 3.24.12 sessions (VS Code API 1.128.0) opened fresh fixture workspaces with external network access blocked.

| Extension | Observed in the local extension host |
| --- | --- |
| Claude Code 2.1.322 | Activated, registered 27 Claude commands and opened the Claude Code tab. The workspace API found the fixture under `.claude/skills`. |
| Codex 26.1021.22027 | Activated, initialized its app server, registered 18 Codex commands and opened a conversation editor. The workspace API found the fixture under `.agents/skills`. Cursor also reported an unavailable proposed API, `chatSessionsProvider`. |

With a scripted loopback provider, the Claude Code extension displayed its approval dialog for the exact `pwd` command. Selecting **No** yielded a denied tool result. After resubmitting the request, selecting **Yes** ran the command and the extension displayed the workspace path in the conversation. A fresh Claude IDE session then called `acceptance-reader` and `acceptance-skill` using scripted loopback responses. The first model request contained neither private marker. The native child returned its marker through task completion, and the skill invocation supplied its own marker. The extension displayed both in the parent’s final reply.

The Codex extension also used a scripted loopback provider. It displayed two approval requests for the same `echo approved > acceptance-write.txt` command. **Deny** returned `rejected by user`, and the file was still absent when the second dialog opened. **Allow once** ran the command successfully and created the file with exactly `approved\n`. The same IDE turn explicitly selected `$acceptance-skill` and displayed its independent fixture marker in the final chat response.

In a fresh Cursor conversation, the Codex extension used the same loopback transport to delegate to the registered `acceptance-reader` role. The parent prompt and delegation arguments omitted the role’s private marker. The child received it in its own instructions. The parent obtained it from `wait_agent` and displayed it in the conversation. Hosted execution remains unverified.
