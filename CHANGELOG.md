# Changelog

All notable changes to Hive Code are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Until 1.0, a minor version can include breaking changes; they are called out below.

## [Unreleased]

### Added
- Live dictation, off by default: the words appear in the message field while you speak. The audio goes from the app to `hq`, and from there to Claude's own speech service on the login of an account you name in `dictate.live.account`. That service is undocumented and may change or refuse; read [what to know first](docs/install.md#live-dictation-optional) before you turn it on. The recording is always kept: if the live text fails, the app sends the recording to your `dictate-server` as before, when you have one. The stop button now stays while you record, also when there is text or a file in the field. If the service refuses a valid login, live dictation turns itself off. A worker is told when a message was dictated.
- Domain pages: a task opened with `domain` starts with what earlier workers in that part of the project learned.
- A task's worker sees what is around it: at the end of the task's message `hq` adds up to a page with what the project is, why the task exists, related decisions, and the open and lately closed tasks beside it. `open_team` takes the source of the task (`source_kind`, `source`, `source_ref`) and its `goal`, and warns when they are missing or when a quote is not in the message it names.
- Releases, with the signed Android app, are built on GitHub Actions ([releasing](docs/releasing.md)).
- New companies start with the automations that watch the disk, memory, freezes, stalled projects and account quotas.
- A merged change to the company's rules reaches new sessions by itself: `hq` fast-forwards `~/company` to `origin/main`, checks it and loads it. It never overwrites local changes, and tells the manager when something is in the way. The switch is `company-sync`, and `company sync` does it on request.
- Auto permission mode for task workers, off by default: Claude Code checks each action of the worker and can block it. A switch in the app's work settings sets it for new Claude tasks, and `permission_mode` in `open_team` for one task. It needs Claude Code 2.1.358 or later, and is refused with the reason on an older one. A task keeps its mode. The task page shows the mode and the blocked actions, a worker that stops after a block marks the task stuck and its opener is told, and `GET /api/permission-modes` compares the two modes: tasks done and stuck, blocks, time and tokens.
- A worker that finished its task answers the owner itself, and the task stays closed. While its prompt cache is warm (about an hour after its last turn) a message continues its whole last session. After that it is a new, small conversation that starts from the worker's summary, its task and its last report, instead of loading everything again; the worker searches a log of its old session when the summary is not enough, and says so when it does not know. It is only a conversation: the worker can read files, `recall` and `tell`, and passes a request for a change to its team lead. When it cannot answer (it ran on Codex or on another machine, the session did not start or broke off), the message goes to the team lead as before, and in the first two cases the app says so and why before you send.
- When the server is too busy for a finished worker to answer, the message is kept and the app asks: wait for the worker, or send it to the team lead now. It used to go to the lead by itself. A waiting message survives a restart, reaches the worker once there is room, and can still be sent to the lead until then. If the worker does not come up, the app asks again.
- Every task worker writes a short, structured `handoff` before it closes its task, and `hq` asks for it when it is missing. A worker that crashed or was stopped without one answers from what `hq` has on record, marked as that.
- The app says until when a finished worker still has its whole conversation. After that, one tap chooses who gets the message: the worker, from its summary (the default), or whoever is responsible for the task. An answer whose turn did load a conversation again says so, with the reason and the size.
- `engine.hostGuard` in `hq.config.json`: a list of projects whose Claude workers have every tool call checked inside the worker's own host process, without starting a process per call. Off by default. If the check cannot run, the call is refused.
- `engine.hostMcp` in `hq.config.json`: a list of projects whose Claude workers have the company tools (`tell`, `recall` and the rest) answered inside the worker's own host process, without a server process per worker. Off by default. If the tools do not connect, the shift stops and whoever opened the task is told.
- When the server's processor is full, the team leads and the manager get it before other workers, and builds, containers and browsers that workers opened come last. Nothing is stopped. The switch is `cpu-priority`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- The server handles its own load. A reservation for heavy work (`reserve`) also waits while the processor is full, for 20 minutes at most (`heavy.cpuSharePct` and `heavy.cpuMaxWaitMin` in `hq.config.json`), and `company-run` holds the command to the processors of its class. A worker that runs heavy work without a reservation is told, and 2 minutes later gets less processor until it calms down (`unreserved-watch`). When the machine is overloaded for 5 minutes, the team lead of the project that uses the most hears who runs what, and the owner hears once if it is still so 15 minutes later (`load-watch`). Nothing is stopped. A company that already exists adds the two automations to `org.yaml`, as in `starter/company/org.yaml`.
- A task that costs far more than the usual one: its team lead hears once, with how much it used against the usual task and what its worker does now. Nothing is stopped or slowed. The usual is the median of the company's last 100 finished tasks (at least 10), and the limit is 3 times that, or `costWatch.times` in `hq.config.json`. The cost is Claude Code's own, at API prices, and is known when a turn ends; Codex reports none. The switch is `cost-watch`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- A task that goes round in place goes to its team lead. When the shift of a started task falls 3 times in a row, `hq` stops starting it and tells the team lead the last reason; the task goes on when the lead writes to the worker. When a worker does the same action with the same result 4 times in a row, the lead is told once and nothing is stopped; waiting for tests, CI or a reservation does not count. The switch is `spin-watch`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- Memory knows what is no longer true. A record saved with `remember` can name the ones it `replaces`: they stop coming up in `recall` and at the start of a shift. Nothing is deleted: `recall` with the id of an old record shows it and what replaced it, and `restores` brings it back. A record can carry a `review_at` date, and once it has passed the record is marked. `recall` with the id of a record now returns that record, whole.
- A finished task says what was proven. `open_team` takes up to three conditions for the end (`done_when`), which the worker gets in the task's message, and warns when there are none. With `status` done the worker says for each one whether it was proven and how (`proof`; a condition that was agreed on later is named there with `check`), and what it did not check (`not_checked`). The owner sees it in the message about the finished task and on the task page.
- `hq` checks before a task closes that no uncommitted files are left in its worktree and that its PR is merged. If not, the task stays open and the worker is told what is missing. When GitHub does not answer, the task closes and is marked as not verified. A worker that stops on purpose says why in `stopped`, and a task without code (`no_code`) needs no PR.

### Fixed
- The title of a card the owner answered no longer counts as the owner's own words when `open_team` checks a quote. Only what the owner wrote or chose does.
- `recall` with several phrasings of a question searches all of them. Only the first one was searched, so a question asked in Hebrew and in English found only records in the first language. Up to 8 phrasings, 25 words each; the answer says when something was left out.
- A browser that a worker opens closes when its shift ends, and its memory counts in the shift's limit. Chromium used to move itself out of the shift and could stay open for hours after the task was done. This holds for shifts that start after the update.
- Long dictation no longer gets stuck or loses its text. The app gave up 6 seconds after the end, before `hq` did (8 seconds), also when sound was still on its way on a slow link. It now waits as long as `hq` is receiving, connects again when the connection drops, and goes on past 13 minutes. The log of `hq` says for each dictation how long the audio was, how long the end took and how it ended, without the words.
- Live dictation: silence or a short press now says "No speech detected", not that the server has no transcription service. When only part of the text arrived, it stays in the field. **Try again** sends the kept recording through live dictation when it is on, once per tap. The log of `hq` says why a text was not whole and how long the audio was, without the words.
- Live dictation opens on a server set up with `install.sh` that lists no `accounts`: an account with an empty `expect` accepts any login. The check at the end of an update also opens live dictation when it is set up, and a failure there reverts the update ([#70](https://github.com/hivecode-app/hive-code/issues/70)).
- `company update` waits, for a limited time, until Caddy passes requests to `hq` after its restart, and only then checks the server. It checked at once, and a Caddy that took a moment to start failed the check with 502 and reverted a good update. A Caddy that does not come up reverts the update with a message that says so. A server without the installer's Caddy service can update too. The script of the installed version runs the update, so this works from the update after the one that brings it.
- The merge hook refused some commands that merge nothing, with "internal error in the hook" ([#19](https://github.com/hivecode-app/hive-code/issues/19)).
- The command guard reads more forms of the commands it already refuses: `git` behind a path or a wrapper such as `env` or `timeout`, `git update-ref` and `git fetch` into `main`, a patch run through `eval` or `bash -c`, and commands after `[[` or inside `case` ([#38](https://github.com/hivecode-app/hive-code/issues/38), [#39](https://github.com/hivecode-app/hive-code/issues/39)).
- A message with one very long word (100,000 characters and up) no longer hangs the tool that sends it.
- An answer sent as free text while a worker's question is open shows once in the chat, with its real state. It showed twice, one of them waiting for good. The answer on a closed question is cut at its end, not at its start.
- Merges by workers are recorded again: `gh pr merge` prints nothing without a terminal, so the pull request state that follows it counts too.
- When a worker's subagent compacts its conversation, its summary no longer replaces the worker's compaction summary, and the subagent no longer gets the worker's opening context ([#49](https://github.com/hivecode-app/hive-code/issues/49)).

### Changed
- Dictation that fails says so sooner: at once when the service reported it or refused, and after at most a minute or so when nothing answers (it was up to 5 minutes). A message above the field, which goes away by itself, says which part of the recording is missing and why, with **Try again** when that may help. It replaces the row that stayed above the field, and there is no delete button: the recording is deleted after three failed tries, or at the first failure 24 hours after it was recorded. A recording left from an earlier run of the app is tried once by itself ([how it works](docs/install.md#live-dictation-optional)).
- Dictation: when there is text in the field, the microphone stays beside the send button, and goes on dictating at the cursor. On a phone it takes the place of the camera button, which is also in the attach menu. The field and the buttons are back as soon as you stop: the words so far are in the field, and the end of the text joins them when it arrives. A message sent right after the stop waits up to 1.5 seconds for the last words.
- Workers run Claude Code 2.1.358 (was 2.1.303). `company update` installs it, and goes back to the previous version if its check fails.
- When the check before a tool call breaks (it crashes, does not start or takes too long), the call is refused. Until now it went through.
- A conversation with a worker that finished says so: when, what it did, and a link to the task. The field says who gets the message before it is sent, and a message that was passed on shows "Forwarded to" with a link to the answer, in place of "Not delivered". Older messages show it too. Red is only for a message nobody received.
- Workers on Codex (off by default) run under the same guards as Claude workers: forbidden commands, the main checkouts, and no merge without a review and green CI. If the guard does not run, the shift stops and whoever opened the task is told. One limit of Codex: text typed into a process that is already running is not checked.
- A message to a Codex worker reaches it in the middle of its work, not when its turn ends, and an urgent one from the owner stops a command that is safe to stop.
- Codex workers report their context size, token use and compactions, run at the configured effort, and compact at 240,000 tokens. A changed contract reaches a Codex worker that continues its conversation. They no longer read the owner's `~/.codex/AGENTS.md`, settings or skills, and still use the same login.
- Workers on Codex (off by default) run a pinned Codex, 0.180.0, and no longer the `codex` on `PATH`. Install it with `scripts/install-codex.sh --activate`, which checks it on a short real session first. `company update` moves it to a new version only if that check passes. A server without Codex works as before.
- Workers on Codex have no subagents. The setting that was meant to turn them off did not work on Codex 0.180.0.
- Stopping a Codex worker in the middle of a turn also ends processes it left running in that turn.
- The merge gate also checks CI: a pull request cannot merge while a check on its latest commit is failing, still running or was cancelled. A repository with no CI still merges on the review alone.
- `install.sh` gives the services the engine's CPU and memory limits. Run it again to get them on an existing server.
- Documents that workers show (`show`) open on every kind of address. With a Cloudflare Tunnel or your own domain, run `install.sh` again and add the public hostname or DNS record it names ([install](docs/install.md)).
- On servers set up with `install.sh`, `disk-watch` cleans only the company's own files (`diskClean`).

### Fixed
- A message a worker had not read yet when its shift was stopped or died is sent again to its next shift, once, and the app shows it as queued until then.

### Security
- Only a paired device can answer or write as the owner. The server's `api-token` cannot.
- `ws` and `semver` updated to versions without known vulnerabilities.

## [0.3.0] - 2026-11-08

### Added
- Three tabs in the app: Chats, Tasks and Team. Settings moved behind the account button.
- A task page with its stages, an activity timeline, details and a side panel on desktop.
- A third column on wide screens that shows the tasks of the open conversation.
- Full-screen search across conversations, tasks and projects.
- Real projects in filters, in the sidebar and on the projects screen.
- First-run setup in the app: access confirmation, Claude and GitHub connections, project selection and work settings.
- Notification settings, and notifications grouped by intent: questions and approvals alert, updates stay quiet.
- Groundwork for Android push notifications through Firebase Cloud Messaging, without a permanent "connected" notification. Not available yet for your own installation.
- Files and media: uploads in parts that resume, previews, and attachments the workers can read.
- Long dictation that is not lost, sent in parts with progress and retry.
- Private reports a worker can show you, with versions and an isolated link.
- English alongside Hebrew in the app.
- A daily local backup and a cleanup timer for incomplete backups.

### Changed
- *Needs you* shows only what blocks the work on you: questions, approvals and logins. Releases waiting for you are grouped and folded.
- The app's visual language: a neutral background, one icon set (Material Symbols Rounded), Heebo, and two-letter monograms in the project's color.
- A review is one full round and one narrow round on the fixes.
- A task's worktree is created from the latest remote branch, not from a local copy that may be behind.
- *Waiting for deploy* clears by itself once production runs the merged change.

### Removed
- Night mode no longer turns on by the clock.

### Fixed
- A chat no longer breaks when a tool result arrives after the text, or when a task card arrives twice.
- An urgent task no longer waits silently in a busy worker's queue.

## [0.2.0] - 2026-10-28

### Added
- Additional machines can join as worker hosts.
- Releases include the web app and the signed Android app, checked against `SHA256SUMS`.
- A merge gate: a pull request cannot merge without an approving review on its last commit.
- Time estimates on tasks, with a reminder before they run out.
- Decisions in one tap: approval and question cards in the chat.

### Changed
- The installer installs from a tagged release, and installs the Claude Code version the release is tested with.
- A message from you reaches a worker right away, and interrupts it only when it is safe.

### Fixed
- A message that did not reach the server is sent again automatically, without duplicates.
- A worker no longer starts when the server is out of memory; the task waits instead.

## [0.1.0] - 2026-10-20

First release.

### Added
- `hq`: one process with the state in SQLite, mailboxes, a scheduler, a watchdog, probes and the API.
- One host process per worker session, which outlives restarts of `hq`.
- The `company` MCP server for every worker: messages, questions, memory, status and approvals.
- Hooks that keep workers out of `hq`'s own checkouts and record every tool call.
- The company as a git repository (`COMPANY_HOME`) with a starter kit and a contract check.
- A one-command installer, `company update` and `company doctor`.
- The app for Android and the web: conversations, approvals and questions in the chat, images, unread counts and muting, and one app that connects to any server.
- Mixed Hebrew and English text displayed correctly everywhere.

[Unreleased]: https://github.com/hivecode-app/hive-code/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/hivecode-app/hive-code/releases/tag/v0.3.0
