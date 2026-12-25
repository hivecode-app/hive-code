# 0002: The Claude Agent SDK inside shift-host

- **Status:** accepted. Step 1 of the plan (the guard) is built, and off until a project is listed in `engine.hostGuard`. Step 2 (the MCP server) is built the same way, behind `engine.hostMcp`. Step 3 (a newer pinned binary) is done. The rest is a recommendation from a spike.
- **Date:** 2026-12-25
- **Scope:** `packages/adapter`, `packages/shift-host`, `packages/mcp-company`, `packages/hooks`. The engine interface is defined in [0001](0001-engine-agnostic.md); this document does not change it.
- **Versions:** Claude Code 2.1.303 (our pinned binary at the time; now 2.1.358), Agent SDK 0.3.303, Node 22.24, model Haiku. Where noted, also Claude Code 2.1.358.
- **Code:** branch `company-t19-spike`, [draft PR #23](https://github.com/hivecode-app/hive-code/pull/23). It is not meant to merge.

## Decision

1. **Do not move to the SDK.** It starts the same `claude` binary and talks to it over the same pipe. It gave us no behaviour we do not already have, and it raises a licence question for a product that others install.
2. **Take the two things that make it attractive, without it:** the `company` MCP server and the `PreToolUse` guard, answered by `shift-host` over the control channel we already hold open. The spike did this with no new dependency and no change to login. It removes one process and about 34 MB per worker, and, on a busy server, about half a second from every guarded tool call.
3. **Start with the guard**, then the MCP server. The order is in [Plan](#plan).

## What we compared

| Name | How it works |
|---|---|
| **Today** | `ClaudeProcess` runs `claude -p` with stream-json. The MCP server is a child process per worker, and every hook starts a new `node` |
| **SDK** | `SdkProcess` implements the same `WorkerProcess` over `query()`. MCP through `createSdkMcpServer`, the guard as a hook callback |
| **In-process, no SDK** | Today's `ClaudeProcess` sends an `initialize` control request that names an MCP server and a hook callback, then answers the `mcp_message` and `hook_callback` requests that come back. About 40 lines |

In both new variants only `PreToolUse` moved: the five classes, the checkout guard and the merge gate. The other hooks, such as `SessionStart` and `PostToolUse`, still ran as commands.

## The contract, row by row

✓ supported · ◐ partly · ✗ not supported. The checks ran against the owner's Claude plan with no API key in the environment. All 19 checks of `scripts/canary.mjs` passed in the three variants, straight on the process and with a guard that always allows. The behaviours the canary does not cover, and the real guard and MCP server, ran through a real `shift-host`, except the subagent, login and failing-guard checks, which also ran straight on the process.

| Behaviour | Today | SDK | In-process, no SDK | Notes |
|---|---|---|---|---|
| Session id, event stream, partial messages | ✓ | ✓ | ✓ | Our `normalize.ts` reads the SDK's messages unchanged |
| Resume | ✓ | ✓ | ✓ | After `kill -9`, the resumed session still had its prompt |
| A queued message survives a crash | ✗ | ✗ | ✗ | **An existing fault**, see [below](#an-existing-fault-we-found) |
| Message in mid-turn, `next` | ✓ | ✓ | ✓ | Answered in the same turn |
| Message in mid-turn, `now` | ✓ | ✓ | ✓ | Waits for a running tool to end, as documented in `host.ts` |
| Delivery states (`command_lifecycle`, replay echo) | ✓ | ◐ | ✓ | The SDK passes `command_lifecycle` through but leaves it out of its message type. The echo needs a raw CLI flag through `extraArgs` |
| Interrupt | ✓ | ✓ | ✓ | Under 120 ms, `error_during_execution` in all three |
| `--append-system-prompt-file` | ✓ | ✓ | ✓ | In the SDK: `systemPrompt` with the `claude_code` preset and `append`. The caller reads the file |
| Compaction | ✓ | ✓ | ✓ | `/compact` gave the event, the summary in `PostCompact`, and `SessionStart` with source `compact`. Automatic compaction was not triggered |
| Usage per turn, with `cache_read` | ✓ | ✓ | ✓ | About 24,900 cached tokens on the second turn in all three |
| Quota readout | ✓ | ◐ | ✓ | Works, but the SDK method is called `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` |
| Context size | ✓ | ✓ | ✓ | |
| Transcript on disk | ✓ | ✓ | ✓ | Same file, 0 bad lines |
| `autoMemoryEnabled: false` | ✓ | ✓ | ✓ | "Remember this" wrote no memory file |
| `--setting-sources`, no `AskUserQuestion`, strict MCP | ✓ | ✓ | ✓ | All are SDK options |
| Session registry, messaging socket | ✓ | ✓ | ✓ | |
| Id collision and start failure recognised | ✓ | ◐ | ✓ | The CLI refuses a used id on every path. `SdkProcess` classifies it from stderr as today does, but that classification was not exercised |
| Process id, process group, clean stop | ✓ | ◐ | ✓ | The SDK does not expose the pid. It needs a custom `spawnClaudeCodeProcess` |
| `company` MCP inside our process | ✗ | ✓ | ✓ | `createSdkMcpServer` takes zod schemas. Ours are JSON Schema, so the bridge reaches into private fields of the MCP library |
| Guard as a callback | ✗ | ✓ | ✓ | Refused `shutdown` and `gh pr merge`, also after a resume. `shutdown` was also refused inside a subagent |
| Claude plan, no API key | ✓ | ✓ | ✓ | See [Login](#login) |

Not tested: a second account with its own login, a remote node, and a long real shift. The spike did confirm that the SDK path honours `CLAUDE_CONFIG_DIR` (an empty one is "Not logged in") and `CLAUDE_CODE_OAUTH_TOKEN` (a bad one gets a 401).

### When the guard itself fails

| Failure | Today (`cli.ts`) | In-process, 2.1.303 | In-process, 2.1.358 with `onFailure: "block"` |
|---|---|---|---|
| The guard throws | allows, except the merge gate | allows | **blocks** |
| The guard waits forever (async) | allows after 3 s, except the merge gate | blocks after 10 s | blocks after 10 s |

The first in-process row is what the CLI does with an error reply. Our callback catches its own errors and answers "deny", so it is stricter than today on both versions. A guard stuck in a synchronous loop was not tested: in-process it would freeze all of `shift-host`, not only the hook. `onFailure` is a second net and needs a newer pinned binary (the hook docs say 0.3.317 of the SDK and up).

## Measurements

Memory of one idle worker after two turns, average of four runs, in MB. "Private" is what one more worker really costs; RSS counts shared pages again for every process.

| | Processes | RSS | PSS | Private |
|---|---|---|---|---|
| Today | 3 | 443 | 225 | 212 |
| SDK | 2 | 381 | 212 | 200 |
| In-process, no SDK | 2 | 358 | 190 | 178 |

- `claude` itself is about 125 MB private in all three. Nothing here makes it smaller.
- The MCP process costs about 45 MB private. Moving it in adds about 10 MB to `shift-host`, and the SDK adds about 22 MB more. So the SDK gives back most of the saving.
- For ten workers: about 340 MB saved without the SDK, about 120 MB with it.

**The hook costs more than the memory.** Every `Bash`, `Write` and `Edit` starts a `node` for the guard: a median of 460 to 510 ms on this server while it was busy (load around 10 on 8 cores), against 0.1 ms for the same check as a function call. The second number leaves out the round trip over the control channel, which we did not measure. An idle server will show a smaller gap.

**Install size:** the SDK adds 106 entries to `package-lock.json`. Its optional packages carry another copy of the `claude` binary, 286 MB on Linux for 0.3.303, unless installed with `--omit=optional`. We would still point it at our own pinned binary, and then two versions must move together.

## Login

The three paths used the same login in the spike. The question is what is allowed, and it differs by who runs it. This is a reading of public pages, not legal advice.

What Anthropic says:

- Signed in with a Claude plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits" ([support](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan), page dated 2026-10-30). The separate credit announced for June was paused.
- "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK" ([overview](https://code.claude.com/docs/en/agent-sdk/overview)).
- Developers building products, "including those using the Agent SDK", should use API keys, and "may not collect, store, or intermediate Claude.ai credentials or session tokens". This does not prevent "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription" ([legal](https://code.claude.com/docs/en/legal-and-compliance)).
- The same page allows running Claude Code inside a product, on conditions: agreeing to the Commercial Terms, a binary that is not modified and has no login method removed, each end user on their own credentials, and no Anthropic names or logos in the product's own name.
- Max, Ultra and Team plans include monthly API credits, which cover the SDK when it runs with an API key from the linked Console organization (support page, update of 2026-10-07).

| Case | SDK with a Claude plan | In-process, no SDK |
|---|---|---|
| **The owner's server, for the owner's own use** | Works, and the support page describes this use. The legal page does not settle it in so many words | Same login as today |
| **Hive Code as installed by others** | **Not without Anthropic's approval**, or an API key per user. Usage on a key is billed apart from the plan, after any monthly API credits the plan includes | Same as today: each user signs in to the unmodified binary with their own plan. The conditions above apply to today's product already |

Moving the MCP server and the guard does not touch login at all, so it does not wait for an answer here. It also does not improve today's position. **Worth a separate check, whatever we decide here:** that Hive Code as distributed meets those conditions, above all how it handles account login, since `shift-host` can take a stored OAuth token (`--oauth-token-file`).

## Risks of the in-process way

- **The control messages are not a documented interface.** They are typed in the SDK's `sdk.d.ts` and used by every SDK user, so they are unlikely to vanish, but nobody promises them to us. We already depend on `interrupt`, `get_usage` and `get_context_usage` in the same way. Each new message gets a row in `adapter/contract.yaml` and a canary check, and command hooks stay as a fallback.
- **One process, one event loop.** Slow synchronous work in a tool now delays the guard and the event log. `recall` without `hq` indexes the memory files on the spot, so it is the first to check. Past 10 s the guard blocks the tool.
- **A crash in a tool can take `shift-host` down.** Today it only takes the MCP server. The write-ahead log survives on disk either way.

## Plan

Each step is one PR, behind a switch, on one project first.

| Step | What goes in | Done when |
|---|---|---|
| **1. Guard** (built, see [below](#step-1-as-built)) | `PreToolUse` answered by `shift-host`, with the heavy-command reminder that the spike left out; contract rows and canary checks | The canary fails if a forbidden command is not refused, and the time per tool call drops |
| **2. MCP server** (built, see [below](#step-2-as-built)) | `company` in-process; `recall` checked for blocking | A worker runs a full day with two processes, and `hq` sees every operation |
| **3. Newer pinned binary** (done, see [below](#step-3-as-built)) | `onFailure: "block"` takes effect | A guard that throws on purpose is refused |
| **4. Other hooks** | `PostToolUse` and the rest, if step 1 shows the time matters | No `node` process per tool call |

### Step 1 as built

- **Switch:** `engine.hostGuard` in `hq.config.json`, a list of projects, for example `{"engine": {"hostGuard": ["hive-code"]}}`. Empty by default. A shift picks it up at its next start, and removing the project brings the command hook back.
- **One decision, two callers:** `packages/hooks/src/pre-tool-use.ts` holds the five classes, the checkout guard, the merge gate and the heavy-command reminder. `cli.ts` calls it for the command hook (Codex, and Claude by default), `shift-host` for the callback.
- **It refuses when it cannot check.** An error in a check is a refusal, and so is a call it cannot read. We always send an answer, because 2.1.303 lets a call through on an error reply.
- **No guard, no shift.** Messages wait in `shift-host` until the CLI confirms the hook. If it does not, or if a guarded tool call later succeeds without having asked us, the shift stops with `guard_missing` and `hq` tells whoever opened the task, or the project's lead when the shift had none. The second case is found only after that one call ran.
- **The checks must stay fast on any input**, since they now share an event loop with the worker. The fork bomb pattern took minutes on a long line, and is now a linear scan. A command whose nesting makes the lexer read more than 5 million characters is refused, on every engine, strict or not (40 KB of `(` took 49 s before).
- **A stop waits for the turn, within its grace.** The answers travel on stdin, so closing it in the middle of a turn would refuse the turn's next call. `stop` closes it when the turn and the lines already sent end, or when the grace runs out.

Measured with `scripts/smoke-claude-guard.mjs` on 2.1.303 and Haiku: `true` as a Bash call, 20 calls per round, from the `tool_use` event to its result, on a busy server (load 12 to 21 on 8 cores). The rounds alternate, because the load moves the numbers.

| Round | Command hook, median | In `shift-host`, median | `node` processes for the guard, per call |
|---|---|---|---|
| 1 | 1,973 ms | 675 ms | 1 → 0 |
| 2 | 1,307 ms | 568 ms | 1 → 0 |
| 3 | 1,035 ms | 547 ms | 1 → 0 |

What is left includes the `PostToolUse` hook, which still starts a process after every `Bash` (step 4). The same script checks, both ways, that a real session is refused a forbidden command (also in a subagent and after a resume) and a merge with no review, and that a reviewed merge goes through.

### Step 2 as built

- **Switch:** `engine.hostMcp` in `hq.config.json`, a list of projects, separate from `engine.hostGuard`. Empty by default. A shift picks it up at its next start, and removing the project brings the stdio server back. Codex ignores it.
- **One server, two transports:** `packages/mcp-company/src/embed.ts` holds the server, its write-ahead log and its calls to `hq`. `server.ts` puts stdio around it, `shift-host` answers `mcp_message` with it. The tools, the log file and what `hq` receives are the same, so a shift can change route between starts.
- **`recall` without `hq` runs in a thread of its own**, on both routes, for that one call. A crash, a timeout (30 s) or a memory overrun there is an error of the call. Everything else a tool does in `shift-host` is short: an `fsync` of one line, or a request to `hq`.
- **An error in a tool is an error of that call.** The model gets it, and `shift-host` goes on.
- **No tools, no shift.** Messages wait in `shift-host` until the CLI accepts the server. If it does not, or if the session starts without it, the shift stops with `company_tools_missing` and `hq` tells whoever opened the task, or the project's lead. The CLI itself would go on without the tools and say nothing.
- **What is left:** a tool that exhausts the heap of `shift-host` itself still ends it, and the session resumes as after any crash. A remote node must run an engine that knows the `--company-mcp` argument before its project is listed.

Measured with `scripts/smoke-company-mcp.mjs` on Haiku: one idle worker after two turns, average of four rounds, the two routes alternating, in MB.

| Claude Code | Route | Processes | RSS | PSS | Private |
|---|---|---|---|---|---|
| 2.1.358 | stdio server | 3 | 369 | 263 | 260 |
| 2.1.358 | In `shift-host` | 2 | 276 | 221 | 219 |
| 2.1.303 | stdio server | 3 | 458 | 238 | 225 |
| 2.1.303 | In `shift-host` | 2 | 368 | 199 | 186 |

About 40 MB less per worker, against 34 in the spike. The same script calls every tool through a real `hq`, both ways, and again after a `kill -9` and a resume, and checks that `hq` received each call once, that `recall` answers while `hq` is away, and that what was written meanwhile reaches it when it is back. A full working day of a real worker was not run: that comes when a first project is listed.

### Step 3 as built

- **The pinned binary is 2.1.358.** The canary passes on both routes.
- **A guard that breaks blocks the call, on both routes.** In the host, an error answer now blocks (2.1.303 let the call through); the adapter still answers with a deny of its own. The command hook runs with `--strict` and `onFailure: "block"`: a hook that throws, does not start, is killed or runs out of time blocks. This replaces the "Today" column of [When the guard itself fails](#when-the-guard-itself-fails). A hook that exits 0 with output that is not JSON still lets the call through, on both versions.
- **It does not bring [#19](https://github.com/hivecode-app/hive-code/issues/19) back.** On 4,978 different tool calls from this server's transcripts, `--strict` refused nothing that the hook did not refuse before.
- **The canary checks it** (`guard_failure_blocks`): a hook that throws, and an error answer from the host.
- **An account switch still resumes the session.** From 2.1.341 on, `claude -p` stops before it continues a session of another account, so workers run with `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`.

This fits [0001](0001-engine-agnostic.md): the change stays inside the Claude adapter, behind `WorkerProcess`. Codex keeps the stdio MCP server and the command hooks, so both must stay in the repo.

**Look at the SDK again** if Anthropic approves the login for products, if it offers something the pipe does not, or if the control messages stop working for clients other than the SDK.

## An existing fault we found

A message that waits in the CLI's queue when `claude` is killed is not answered when the session resumes. This is today's code, not the spike.

- **Steps:** start a long tool, send a message, `kill -9` the `claude` process, resume the session.
- **Expected**, from the `queue_reinject_on_resume` row in `adapter/contract.yaml`: the CLI puts the message back in and answers it.
- **What happens:** nothing. It is not answered on resume or after a later message. The same on 2.1.303 and 2.1.358, with one or two queued messages, and with `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`: 7 of 7 runs.
- **Effect:** `shift-host` leaves the message as `delivered` and `hq` marks it `held_by_cli`. `hq` sends such a message again only when the worker starts a **new** shift (`shifts.ts`). As long as the same session keeps being resumed, the message is stuck and shows as delivered.

**Fixed in [#26](https://github.com/hivecode-app/hive-code/issues/26).** `shift-host` reports such a message as failed with `resend`, and `hq` queues it and sends it once more. The contract row is now `queue_lost_on_crash`, and the canary checks it.
