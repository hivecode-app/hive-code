# 0001: More than one agent engine

- **Status:** accepted as the plan. The company contract already allows other engines, with Claude Code as the default (dir-0013, 2026-12-25). Steps 0 to 4 are built; Codex is still off in every project.
- **Date:** 2026-12-25
- **Scope:** `packages/adapter`, `packages/shift-host`, `packages/hooks`, `packages/hq`, the project charter
- **Versions checked:** Claude Code 2.1.358, Codex CLI 0.180.0. The other CLIs were checked from their public docs only, not run.

The owner asked for Hive Code to be model agnostic: Codex, Antigravity and the rest.

## Decision

1. **We support agent CLIs, not model APIs.** An engine is a complete coding agent (its own loop, tools and login) that runs as a child process of `shift-host`. We do not write an agent loop of our own.
2. **Codex first, to full parity with a Claude worker.** It is closer than the code suggests: our existing hooks run under Codex and block, with no change to them.
3. **Then one ACP adapter, with Antigravity as its first user**, and opencode after it. Not one adapter per CLI.
4. **An engine without a working pre-tool deny hook does not get to be a worker.** Prompt text is not a guard.
5. **Nothing changes engine silently.** The engine is chosen explicitly, and a full quota is reported, not worked around.
6. **Not planned:** Gemini CLI, Aider, Cursor CLI. Reasons are under the matrix.

## What an engine must give the company

"Required" means that without it the engine is not admitted as a worker. "Degradable" means the company works without it, and the column says how.

| # | Need | Used for | Level |
|---|---|---|---|
| 1 | Long-lived session, resume by id | A shift survives restarts and rests | Required |
| 2 | Live event stream (text, tool start and end, turn end with success or failure) | Chat, "stuck" detection, delivery state | Required. Text deltas are degradable: the text appears in blocks |
| 3 | Message queue with acknowledgement | No lost or doubled messages | Required, but `shift-host` can hold the queue itself |
| 4 | Input in the middle of a turn | A correction reaches a worker in a long turn | Degradable: interrupt, then send. Without either, it waits for the turn to end |
| 5 | Interrupt without killing the session | The stop button | Required |
| 6 | MCP over stdio, configured per session, with our environment | `tell`, `ask`, `status`, `remember` | Required. The browser is optional per task |
| 7 | A hook that can deny a tool call | The five forbidden classes, the checkout guard, the merge gate | Required |
| 8 | Hook after a tool call | Recording merges | Degradable: read it from the event stream |
| 9 | Our text in the system or developer prompt | Contract, directives, identity | Required. A rules file in the worktree is a poor substitute: it dirties the branch |
| 10 | Session-start context | Handoff and unread messages | Degradable: put it in the prompt or the first message |
| 11 | Prompt caching | Cost | Degradable. The engine's own business; we only need the numbers |
| 12 | Compaction | Long shifts | Required to exist. Triggering it ourselves is degradable |
| 13 | Quota and usage readout | Placement, the home screen | Degradable: errors on a full quota must still be recognisable |
| 14 | Transcript on disk | Recovering a queue after a crash | Degradable: `shift-host` already logs every event |
| 15 | Fork of a session | Asking a closed session a question | Degradable |
| 16 | Unattended login on a server, on terms that allow it | Everything | Required |
| 17 | Subagents, with our hooks running inside them | The independent review, parallel research | Degradable: the review runs as a separate process |
| 18 | Skills | Repo and company procedures | Degradable: the prompt names the file and the worker reads it. Company skills already work this way |

## Capability matrix

✓ works · ◐ partly, or with work on our side · ✗ no · ? not documented. For Codex, ✓ was measured on 0.180.0 unless marked "docs".

| Need | Claude Code | Claude Agent SDK | Codex (`app-server`) | Antigravity (`agy`) | opencode | Gemini CLI | Grok Build (`grok`) | Aider |
|---|---|---|---|---|---|---|---|---|
| Headless interface | `-p` stream-json | library that runs the Claude Code binary | JSON-RPC on stdio | `-p` stream-json, or `agy acp` | HTTP server, or ACP | `-p` stream-json, or ACP | `-p` streaming-json, or ACP | `--message`, one shot |
| Resume by id | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ? |
| Event stream | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| Mid-turn input | ✓ | ✓ with a `priority` | ✓ `turn/steer` | ✓ over ACP | ✓ over HTTP, ✗ over ACP | ? | ? | ✗ |
| Interrupt | ✓ | ✓ `interrupt()` | ✓ `turn/interrupt` (docs) | ✓ over ACP | ✓ | ✓ over ACP | ? | ✗ |
| MCP per session | ✓ | ✓, also inside our process | ✓ | ✓ over ACP, ✗ with `-p` | ✓ over ACP | ◐ | ◐ | ✗ |
| Deny before a tool | ✓ | ✓ callback in our process | ✓ | ✓, also over ACP | ◐ config rules and plugins | ✓ with `-p`, ✗ over ACP ([#30005](https://github.com/google-gemini/gemini-cli/issues/30005)) | ✓, headless not documented | ✗ |
| When the hook itself fails | allows | a crash allows, or blocks with `onFailure: "block"`; a timeout blocks | allows, or blocks with `onFailure: "block"` | allows | ? for plugins, blocks for config rules | allows | allows, or blocks with `failClosed` | |
| Our prompt text | ✓ append | ✓ append | ✓ `developerInstructions` | ? | ✓ agent `system`, `instructions` | ◐ full replacement only | ✓ `--rules` | ? |
| Compaction | ✓ | ✓ reported, and on request | ✓ automatic and on request | ✓ `/compact` | ✓ | ✓ automatic | ◐ | ? |
| Quota readout | ✓ | ◐ works, through a method marked experimental | ✓ | ✓ `agy usage --json` | ✗ usage only | ? | ◐ | ✗ |
| Fork | ✓ | ✓ | ✓ | ✓ over ACP | ✓ | ? | ✓ | ✗ |
| Subagents | ✓ | ✓ | ◐ exist, turned off by us; our deny hook runs inside them | ? | ✓ | ✓ | ✓ | ? |
| Skills | ✓ | ✓ | ◐ its own folders, not `.claude/skills` | ✓ | ✓ reads `.claude/skills` too | ✓ | ✓ | ? |
| Login | Claude plan | API key; Claude plan: see terms | ChatGPT plan, or API key | Google plan, or API key | API keys, ChatGPT plan, Copilot | Business Code Assist, or API key | xAI account, or API key | API keys |

**The Claude Agent SDK is not another engine.** It is a second way to run Claude Code: a library that starts the same binary, with hooks as callbacks and MCP servers inside our own process. If we adopt it, it replaces `ClaudeProcess` behind the same `WorkerProcess`, the engine id stays `claude`, and `EngineAdapter` and the plan below do not change. Its column comes from the docs, and most of it was then tried inside `shift-host`. [0002](0002-claude-agent-sdk.md) has the results, and recommends not adopting it.

"Allows" in the hook-failure row for Claude Code describes our own setup: `packages/hooks/src/cli.ts` always exits 0, and only the merge gate turns its own errors into a refusal. In a project listed in `engine.hostGuard`, `shift-host` answers instead and refuses on an error ([0002](0002-claude-agent-sdk.md#step-1-as-built)).

**Why not the others**

- **Gemini CLI:** free and Google AI Pro / Ultra access moved to Antigravity CLI on 2026-06-18 ([README](https://github.com/google-gemini/gemini-cli)). What is left is business accounts and API keys, and its hooks do not run over ACP.
- **Cursor CLI:** its documentation URLs now redirect to Grok Build (`docs.grok.com`). We could not find current docs for a separate Cursor CLI. Grok Build speaks ACP, so the ACP adapter keeps the door open.
- **Aider:** one-shot, and we found no native MCP or deny hook. A worker on it could not call `tell`.

## Subscriptions and terms

This is the biggest non-technical risk, and it differs per vendor. These are readings of public pages, not legal advice.

| Engine | What the vendor says | What we do |
|---|---|---|
| Claude Agent SDK | "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK" ([overview](https://code.claude.com/docs/en/agent-sdk/overview)). The [legal page](https://code.claude.com/docs/en/legal-and-compliance) tells developers of products to use API keys, also with the SDK, and lets end users sign in to the unmodified Claude Code binary with their own plan. It does not clearly settle an owner running the SDK on their own server | Not adopted. [0002](0002-claude-agent-sdk.md#login) separates the owner's server from Hive Code as others install it |
| Codex | ChatGPT login is supported in the CLI, but for automation API keys are "the recommended default", with access tokens for trusted scripts and private runners ([auth](https://learn.chatgpt.com/docs/auth)). We found nothing on third-party clients of `app-server` | Keep the ChatGPT login, as today. Never switch to API billing by itself |
| Antigravity | The [terms](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) allow the unmodified CLI in headless mode and "as a tool or subagent from another harness", and forbid a "raw model proxy for an external agent loop". A forum reply written on behalf of Antigravity support (the page we read shows no staff badge) says `agy acp` as a backend of an "autonomous harness" is [not permitted on consumer logins](https://discuss.ai.google.dev/t/200200), and to use an API key | Unresolved. The owner decides before that step: an API key, or his plan with a risk of losing Antigravity access |
| opencode | Offers ChatGPT and Copilot logins. A Claude plan is used by running Claude Code itself ([providers](https://opencode.ai/docs/providers/)) | API keys, for models that no other engine gives us |

## Codex today

Two modes exist. `codex/lean` moves the whole company to Codex for the owner's direct messages only. `open_team` with `engine: codex` runs one task on Codex, when the project's charter has `codex: { tasks: on-request }` and the week is under 20%.

**On the install we checked, no Codex shift has ever run.** The 17 Codex tests pass, against a fake `codex`. So the list below comes from reading the code and from sessions we ran against the real 0.180.0 `app-server`.

**Works:** start, resume after a restart, ordered turns, tool and text events, interrupt, the `company` MCP, the weekly quota on the home screen, refusing an API-key login, and stopping with a message to the opener when the quota runs out.

**Missing or broken** (when this was written; the last column says which step closes it, and steps 1 to 3 are in):

| # | Gap | Effect | Evidence | Closed in step |
|---|---|---|---|---|
| 1 | No hooks are configured | The five classes, the checkout guard and the merge gate are only a request in the prompt. A Codex worker can merge without a review | `codex-process.ts` `codexTaskInstructions` says so itself | 1 |
| 2 | `priority` is ignored and `turn/steer` is not used | A message to a working worker waits until its whole turn ends | `sendUser` and `pump` | 2 |
| 3 | Commands arrive as `/bin/bash -lc '…'` | `safeToInterrupt` recognises none of them, so the owner's urgent message never cuts even an `npm test` | Checked: `npm test` is safe, the wrapped form is not | 2 |
| 4 | Usage has other key names (`inputTokens`, …) | No context size and no cache numbers in `hq` | `contextTokens` reads `iterations`; `cache-use.ts` says so | 3 |
| 5 | The compaction item is not mapped | `hq` does not know a compaction happened | `onLine` has no `contextCompaction` | 3 |
| 6 | Effort is dropped at launch | The configured effort never reaches Codex | `shifts.ts`, launch arguments | 3 |
| 7 | Merges are not recorded | `noteMerge` reads the `PostToolUse` spool, which is empty | follows from 1 | 1 |
| 8 | `~/.codex/AGENTS.md` loads into every worker | The owner's personal instructions mix with the contract. For Claude we exclude the equivalent file | `instructionSources` in the `thread/start` reply | 3 |
| 9 | New instructions on resume wait for a compaction | A changed contract does not reach a resumed Codex shift | Measured: the old text answered until a compaction, then the new one | 3 |
| 10 | Task workers only, on the main server only | No standing worker or manager, no second machine | `ingest.ts`, `scheduler.ts` | 7; second machine: not planned |
| 11 | The binary is whatever is on `PATH` | An update can break us with no canary | no Codex rows in `adapter/contract.yaml` | 4 (closed, see [below](#step-4-as-built)) |
| 12 | The review command names a fixed Claude model | It ages with every model release | `codexTaskInstructions` | 1 |
| 13 | No browser, no subagents, and the repo's Claude skills do not load | Tasks that need them stop as blocked, and the review goes through `claude -p` | `CODEX_TASK_NO_MCP`, `features.multi_agent: false` | 5 |

### What we measured: our hooks under Codex

We ran `packages/hooks/src/cli.ts`, unchanged, as Codex hooks:

- `shutdown --help` was **refused by the authority check**, and `gh pr merge` of a PR that does not exist was **refused by the merge gate**. The model received our refusal text.
- The `SessionStart` hook delivered `prime.json`, and `PostToolUse` lines reached the spool.
- Hook input has the same shape as Claude's (`tool_name: "Bash"`, the bare command in `tool_input.command`), so the lexer works as is.
- With `onFailure: "block"`, a hook that crashed or timed out blocked the command. This covers a hook process that dies, not errors our own code swallows: see below.
- Hooks still ran after `thread/resume` in a new process.
- `turn/steer`, `thread/compact/start`, `thread/fork` and `model_auto_compact_token_limit` all worked.

Five details that will cost time if forgotten:

- **Our hook hides its own failures.** `packages/hooks/src/cli.ts` exits 0 after an internal error, on unreadable input and after 3 seconds, and the engine reads that as "allowed". Only the merge gate refuses on its own errors. So `onFailure: "block"` alone does not make the guard fail closed. Since step 1, `--strict` refuses in all three cases, and Codex runs it that way.
- **Trust.** Untrusted hooks are skipped with no error to the client. The `--dangerously-bypass-hook-trust` flag had no effect on `app-server`. What worked is `bypass_hook_trust: true` in the `config` of `thread/start` and `thread/resume`. We did not find it documented, so it needs a canary.
- **Spelling.** It is `onFailure`. With `on_failure` the hook ran, but a crash let the command through, with no warning.
- **`apply_patch`.** File edits arrive as `tool_name: "apply_patch"` with the patch as text. `guard.ts` did not know it, so a write into a protected checkout passed. Fixed in step 1. A patch run from the shell reached the hook as `apply_patch` too in the form we tried (a heredoc). The edit then carries the id of the shell command, so the check of the shell command reads the patch's files as well, and does not depend on it.
- **`PostCompact`** carries no summary, so there is no compaction handoff from it.

Measured in step 1:

- **The run report does name the tool call.** `run.id` ends with the id of the item it checked (`pre-tool-use:0:<config>:exec-…`), so a command is matched to its own check and not by order. `run.source` is `sessionFlags` for our hooks, which tells them apart from the owner's or the repo's.
- **`SessionStart` runs inside the first turn** after `thread/start` or `thread/resume`, not when the thread opens. So a missing one is only known once a turn starts.
- **The hook's `cwd` follows the `workdir`** the model gives a command, so relative paths resolve correctly.
- **Over 2,500 tokens, hook context goes to a file** and the model sees only its start. `additionalContextLimit: 0` turns that off.
- **`bypass_hook_trust` covers every enabled hook**, also ones in the repo's own `.codex` folder.

Measured in step 2:

- **"Read" is the `userMessage` item.** It carries the id we sent (`clientUserMessageId`), and by the time it completes the message is in the rollout file on disk. The reply to `turn/steer` only means "taken": a turn that is interrupted, or a process that dies, before the item appears drops the message with no notice. So a message counts as read only from the item, one that a turn ended without reading goes back to the line, one whose turn was refused or failed before the item goes back to `hq`, which sends it once more to the same shift and then reports it as failed, and after a crash `shift-host` checks the rollout file and hands `hq` what is not there, to send again.
- **Codex reads a steered message at once, also while a command runs.** The command keeps running and the turn goes on after the answer.
- **A message steered while Codex writes a text makes it drop that text and start over.** The adapter holds the message until the text closes.
- **`turn/interrupt` leaves the turn's commands running.** `thread/backgroundTerminals/terminate` stops them, by the item's `processId`. It needs `experimentalApi` in `initialize`, so the canary of step 4 checks it.
- **The wrapper is one shell-quoted word**, sometimes in mixed quotes. `commandActions` also has the bare command, but it drops parts of a pipe (`| head -2`), so it cannot decide what is safe to cut. We undo the quoting, and a line we do not fully understand stays wrapped, which is never safe.

Measured in step 3:

- **No setting skips `~/.codex/AGENTS.md`.** `project_doc_max_bytes` covers project files only. Workers therefore get a home of their own, `<state>/codex-home`, as `CODEX_HOME`. The owner's `config.toml`, skills and plugins stay out too, as his user settings do on Claude. The repo's `AGENTS.md` still loads.
- **The login stays one file.** `auth.json` and `auth.lock` in that home are links to the owner's. We ran token refreshes against a local fake server: Codex writes the new token to the link's target, keeps the link, and takes its lock next to the target. Two processes that refresh together both send the old token, but they do that in one shared home as well. A login kept in the system keyring (`cli_auth_credentials_store`) was not tried.
- **`thread/start` writes to `config.toml`**: it marks the working directory as trusted. With the separate home, that is no longer the owner's file.
- **A home under `/tmp` turns off Codex's own `apply_patch` command.** The live checks keep theirs in `~/.cache`.
- **Token counts.** `inputTokens` includes the cached ones. `total` runs over the whole thread, also after a resume, so a turn's own use is the difference. `last` is one model call, and so the context. `cacheWriteInputTokens` was always 0, so Codex turns have a hit rate and no cache "misses".
- **A compaction reports a `last` of zeros**, except `totalTokens`, which is Codex's estimate of what is left. In our short sessions it was a few thousand tokens too high; the next call corrects it. The call that writes the summary is not counted in `total`.
- **`model_auto_compact_token_limit` works in the middle of a turn.** We set 240,000: under Codex's usual limit on a 272,000-token model, and about half the window on a 500,000-token one.
- **A compaction right after `thread/resume` swaps the instructions.** The rollout then holds only the new developer text, and the model still knew the conversation. The summary can still quote an old rule the worker had repeated: once, asked to list every contract word, it gave both. So the instructions end by saying that they are the current version and win over anything older. After the compaction, `SessionStart` runs twice in the next turn (`resume` and `compact`), so the handoff arrives as well.

**Gap 9 is closed differently from the first plan**, which was a new shift from the handoff. A task worker that rested has often written no handoff, and a new shift would lose its conversation. Instead the adapter keeps a hash of the instructions the thread holds. When a resume comes with others, it compacts before the first turn. If that compaction fails, the message fails out loud and no turn runs under the old contract. This also covers a restart that `hq` did not start, and a change in the Codex instructions of the engine itself. A conversation that Codex no longer holds, such as one from before the separate home, continues in a new shift instead of failing on every message.

Codex documents that text typed into a running process (`write_stdin`) does not go through `PreToolUse` again, and calls tool hooks "a useful guardrail, not a complete enforcement boundary" ([hooks](https://learn.chatgpt.com/docs/hooks)). Our Claude guard has a similar limit: it reads the command, not what a script does.

## Architecture

### The interface

Today's `Engine` in `engine.ts` is shaped like Claude (it takes and returns `ClaudeProcess`), and `hq` uses only its `usage`. The real seam is already `WorkerProcess`, which `shift-host` talks to. We build on that one:

```ts
interface EngineAdapter {
  id: 'claude' | 'codex' | 'antigravity' | 'opencode';
  caps: EngineCaps;
  start(spec: ShiftSpec, handlers: ProcessHandlers): WorkerProcess;
  probe(): Promise<{ version: string; login: 'ok' | 'missing' | 'wrong-kind' }>;
  quota(account?: Account): Promise<UsageReply | null>;
}

interface EngineCaps {
  midTurnInput: boolean;
  denyHook: 'closed' | 'open';
  quota: boolean;
  multiAccount: boolean;
  remoteNode: boolean;
}
```

A plain map from id to adapter is enough. No plugin loading. `denyHook` describes the engine together with our hook, not the engine alone. Compaction on request and fork get a method and a flag when a step needs them.

**Each adapter normalizes on its side of the seam:** the `EngineEvent` stream, bare shell commands, one usage shape, one compaction event. `hq` then asks about capabilities, not names. A dozen checks of `account === 'codex'` in `hq` go away, and `shifts` gets an `engine` column, because "account" currently carries both meanings.

**Stays specific to Claude:** the stream-json protocol, `--settings` generation, several accounts through `CLAUDE_CONFIG_DIR`, the messaging socket, the session registry, and reading its transcript.

### Choosing an engine

The first that is set wins:

1. The task: `open_team` with `engine` and `model`
2. The worker: `engine` on the identity in `org.yaml`
3. The project: `engine` in the charter
4. The company: the default, `claude`

- The charter also lists which engines are allowed in the project. The existing `codex: { tasks: on-request }` keeps working and means "allowed, not default".
- A session cannot move between engines. A change ends the shift and starts a new one from the handoff; `shifts.ts` already does this.
- An engine that is full, logged out or not installed: the task does not start, and whoever opened it is told. Moving to another engine by itself stays off unless the owner turns it on as a listed automation.

### Rules on an engine without hooks

| Engine has | Role |
|---|---|
| A deny hook that blocks when it fails (`closed`) | Full worker |
| A deny hook that allows when it fails (`open`) | Full worker. Codex was here until the strict mode of step 1, and Claude Code until 2.1.358 was pinned ([0002](0002-claude-agent-sdk.md#step-3-as-built)). Both are `closed` since |
| No deny hook | Not a worker |

- **One policy, several wrappers.** `checkAuthority`, `checkToolUse` and `checkMerge` stay the only implementation. An adapter only translates its engine's hook input and output.
- **Prove it, and keep proving it.** Codex skips untrusted hooks quietly, so configuring them is not evidence. Two checks: a shift fails loudly if our `SessionStart` hook did not run (on Codex it also runs on resume), and the Codex adapter interrupts the turn and ends the shift (`guard_missing`) if a command or a file edit (`apply_patch`) starts without a completed `PreToolUse` run of ours reported for it. hq then takes the task out of the queue and tells its opener. The second check matters, because a session hook says nothing about the deny hook. `hooks/list` is only a partial check: with a `threadId` it returns the thread's hooks and matchers, so it can catch a missing hook, but it reports `untrusted` with and without the bypass, so it does not prove they will run. With `cwds` it returned nothing for them. An engine that does not report hook runs, or does not run a session hook on resume, needs its own proof before it is admitted.
- **We looked at a `gh` wrapper on `PATH` for engines without hooks, and rejected it.** It covers merges only, an absolute path goes around it, and it leaves the five classes and the checkout guard open.
- **Worth adding for every engine:** GitHub branch protection that requires the CI check. It holds whatever the engine does. It cannot replace the merge gate, which also reads our review comment.

## Plan

Each step is one PR and leaves the company working. Claude workers do not change behaviour in any of them.

| Step | What goes in | What the owner gets | Done when |
|---|---|---|---|
| **0. Contract** (done, #22) | The company's repo, and the same change in `starter/` | New companies start with the same rule | Merged here |
| **1. Guards on Codex** (done; live check: `scripts/smoke-codex-guards.mjs`) | Our hooks in the thread config with `onFailure: "block"`; a strict mode in `cli.ts` that refuses on its own errors, used for Codex; `apply_patch` in `guard.ts`; the two hook checks; the handoff through `SessionStart`; merges recorded; the review model from config | A Codex worker cannot merge without a review or run a forbidden command | A real Codex session is refused all three kinds, and a test that breaks the hook on purpose is refused too |
| **2. Messages to a working Codex worker** (done; live check: `scripts/smoke-codex-messages.mjs`) | `turn/steer` for `next`; bare command names, so `now` can interrupt safely | A message arrives in the middle of the work, not at its end | A message sent during a long command is answered in the same turn |
| **3. Context, usage and effort** (done; live check: `scripts/smoke-codex-context.mjs`) | Usage mapping, compaction event, automatic compaction limit, effort, ignoring the personal `AGENTS.md`; a resume whose prompt changed compacts first | Long Codex tasks do not bloat, and the numbers on screen are real | Context and cache rows exist for a Codex shift, and a contract change reaches a rested worker |
| **4. Canary and pinned version** (done, see [below](#step-4-as-built)) | Codex rows in `adapter/contract.yaml`, a canary of its own (`scripts/canary-codex.mjs`), a pinned binary, a login check | A Codex update does not break workers by surprise | The canary fails when hook trust stops working |
| **5. The rest of a worker's tools** | The browser, by the task's choice; subagents, only if our hooks run inside them; the repo's skills | Codex takes tasks that need a browser, and can split work | A forbidden command inside a subagent is refused. If not, subagents stay off and this document says so |
| **6. General interface** | `EngineAdapter`, capabilities, the `engine` column; no change in behaviour | Nothing visible. It makes every later engine cheap | No engine checks left in `hq` outside the registry and `codex/lean`, which step 7 removes |
| **7. Choosing an engine** | Task, worker, project and company levels; standing workers on Codex; engine shown in the app; quota per engine. Replaces `codex/lean` | Chooses who runs on what, from the app | The manager itself can run a day on Codex |
| **8. Review across engines** | The reviewer can run on another engine than the author | A second opinion from a different model | A Claude PR reviewed on Codex, and the reverse |
| **9. ACP adapter, with Antigravity** | A short trial first (hooks, prompt text and MCP over ACP), then `acp-process.ts` | Antigravity workers | Passes the same checks as step 1. Needs the login decision |
| **10. opencode** | Settings on top of step 9, or its HTTP server if mid-turn input matters | Any other model, through an API key | Same checks |

**Order.** Step 1 comes before any wider use of Codex, because today the guards there are only text. Steps 2 to 4 make it good enough for real tasks. Step 6 waits for them on purpose: an interface drawn from two complete engines is better than one guessed from one and a half.

**Not planned:** Codex on a second machine. Tasks for it run on the main server, as today, until someone needs otherwise.

**Trial between 4 and 5:** turn Codex on in one project and give it a few real tasks. The code has never carried one here, so expect findings the tests do not show.

### Step 4 as built

- **Workers run only `~/.local/share/agent-company/codex/current`.** The pinned version is `CODEX_PINNED_VERSION` in `packages/adapter/src/binary.ts`, 0.180.0. A `codex` on `PATH` is not used and not changed. Only the login is shared with it.
- **`current` moves only after the canary passed.** `scripts/install-codex.sh --activate` installs the pinned version from npm, runs `scripts/canary-codex.mjs` and then moves `current`. If the version is not the expected one, or a check fails, the previous version stays. Unlike Claude Code there is no fallback to a version that is installed but not active.
- **Codex stays optional.** `install.sh` does not install it. Without it `hq` runs as usual, the home screen has no Codex row, and `open_team` with `engine: codex` is refused with the command that installs it.
- **`company update` moves Codex only where it is installed.** If its canary fails, the previous Codex stays, the summary says so and the rest of the update goes on. This differs from Claude Code, where it stops the update: a full ChatGPT week should not hold back a fix to the engine. The new engine may then run a Codex it was not tested with; the checks of step 1 still end a shift whose guard does not run. If the update itself rolls back, so does Codex.
- **The canary uses a real session, about two minutes and a little of the weekly quota**, so it is not in CI. It starts a task worker the way `hq` does, and covers the login, the quota, the company's tools and prompt text, hook trust, the guard and a guard that dies, `turn/steer`, `thread/backgroundTerminals/terminate`, resume and the rollout file, and what step 3 relies on: the separate home, token counts, effort and compaction.
- **Subagents were not off.** On 0.180.0 `features.multi_agent: false` left `spawn_agent` working. `agents.enabled: false` turns it off, and the canary checks it, together with the browser and the ChatGPT apps. Our `PreToolUse` hook did run inside a subagent and refused a forbidden command there, which step 5 can build on. The adapter's own check that every command had a hook run does not see a subagent's commands.
- **An explicit stop of a Codex turn also ends processes the worker left running in that turn**, such as a dev server it started in the background of the session. `turn/interrupt` alone leaves them, and the adapter cannot tell them from the command the worker is waiting for. One left from an earlier turn keeps running.

To move to a newer Codex: `scripts/install-codex.sh <version>`, run `scripts/canary-codex.mjs --bin <its codex> --expect <version>` and the three `smoke-codex-*` scripts, then change `CODEX_PINNED_VERSION` and `codex` in `adapter/contract.yaml` in one PR.

### Known risks

- `bypass_hook_trust` in the thread config may change or disappear. Step 1 refuses to run without hooks, and the canary of step 4 fails.
- `codex app-server` is marked experimental in its own `--help`.
- Step 7 touches scheduling and accounts, the most delicate part of `hq`. It may split into two PRs.
- For Antigravity, how to add our prompt text is not documented in the pages we read. If the trial finds no clean way, step 9 stops there and opencode goes first.

## What changes in the contract and in public text

The manager leads the contract. The main change is already in: principle 2 and "Who we are" in `company.md` allow other agents with Claude Code as the default, "No other AI providers are added" is gone, and dir-0013 records the owner's request. What is left:

| Where | Today | Needs to say | When |
|---|---|---|---|
| `company.md`, principle 2 | "on the owner's own subscriptions" | Whether API keys are allowed too. It is extra billing, so the owner decides | Before step 9 |
| `directives.md`, Authority | "Workers run in `bypassPermissions`", and the hook enforces the list | The same list on every engine. The text is compared to the engine's copy, so both change together | Step 1: done in `starter/`; the company's copy follows |
| `skills/reviewer` | Edit tools "are blocked at the settings level" | How it is blocked on each engine (`apply_patch` on Codex) | Step 8 |
| `skills/ship` | "open a subagent" for the review | Or a separate process | Step 1: done in `starter/`; the company's copy follows |
| `skills/setup`, `org.yaml` | Checks and reads only Claude logins, quota and memory | Every engine that is turned on | Step 7 |
| Project charters | `codex: { tasks }` | `engine` and the allowed engines | Step 7 |
| `starter/` in this repo | The old sentences, "No other AI providers are added" among them | The same changes as the company's contract | Done (#22) |
| `README.md`, `docs/faq.md`, `docs/install.md`, `docs/architecture.md`, `SECURITY.md` | "A team of Claude Code agents", "Your subscription" | Engines the user can choose, when it is true for users and not before | Step 7 |

## Alternatives considered

- **Calling model APIs directly**, with our own agent loop. Rejected: we would rebuild tools, compaction, caching and permissions, and lose the subscriptions.
- **Everything through opencode.** One integration for many models, but Claude and Codex would lose features their own CLIs give us today, quota readout among them.
- **ACP for everything, Codex and Claude included.** Tempting as a single protocol, but we already hold richer native connections to both.
- **A general interface first, engines after.** Rejected for the order, see step 6.

## Sources

Claude Agent SDK: [overview](https://code.claude.com/docs/en/agent-sdk/overview), [TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript), [hooks](https://code.claude.com/docs/en/agent-sdk/hooks), [streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-input), [MCP](https://code.claude.com/docs/en/agent-sdk/mcp), [sessions](https://code.claude.com/docs/en/agent-sdk/sessions). Codex: [hooks](https://learn.chatgpt.com/docs/hooks), [app-server](https://learn.chatgpt.com/docs/app-server), [auth](https://learn.chatgpt.com/docs/auth), and the schema from `codex app-server generate-ts`. Antigravity: [CLI reference](https://antigravity.google/docs/cli/reference.md), [headless](https://antigravity.google/docs/cli/headless.md), [ACP](https://antigravity.google/docs/cli/acp/), [hooks](https://antigravity.google/docs/cli/hooks.md), [MCP](https://antigravity.google/docs/mcp/), [usage](https://antigravity.google/docs/cli/commands/usage/), [terms](https://antigravity.google/terms). Gemini CLI: [headless](https://geminicli.com/docs/cli/headless/), [ACP](https://geminicli.com/docs/cli/acp-mode/), [hooks](https://geminicli.com/docs/hooks/reference/), [system prompt](https://geminicli.com/docs/cli/system-prompt/). opencode: [server](https://opencode.ai/docs/server/), [ACP](https://opencode.ai/docs/acp/), [permissions](https://opencode.ai/docs/permissions/), [plugins](https://opencode.ai/docs/plugins/), [config](https://opencode.ai/docs/config/). Grok Build: [headless and ACP](https://docs.grok.com/build/cli/headless-scripting.md), [hooks](https://docs.grok.com/build/features/hooks), [CLI reference](https://docs.grok.com/build/cli/reference). Aider: [scripting](https://aider.chat/docs/scripting.html).
