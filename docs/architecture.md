# Architecture

Hive Code is one long-running process (`hq`) plus one small process per worker session, on a Linux server you own. The company itself (roles, rules, memory) lives in a separate git repository that the workers read and change through pull requests.

```mermaid
flowchart TB
  app["App: Android, or any browser"]
  subgraph server["Your server"]
    caddy["Caddy: the web app, and HTTPS on your own domain"]
    hq["hq: state, messages, scheduling, API"]
    db[("SQLite")]
    subgraph shift["One per worker session"]
      host["shift-host"]
      claude["claude (Claude Code)"]
      mcp["MCP server: company"]
      hooks["hooks"]
    end
    home[("~/company: contract and memory (git)")]
    repos[("Project worktrees")]
  end
  gh["GitHub: pull requests, reviews, CI"]

  app -- "HTTPS + WebSocket" --> caddy --> hq
  hq --- db
  hq -- "unix socket" --> host
  host -- "stream-json over stdio" --> claude
  claude --- mcp
  claude --- hooks
  mcp -- "tell, ask, remember, status" --> hq
  hq --- home
  claude --- repos
  claude --> gh
```

## Components

| Package | What it does |
|---|---|
| `packages/hq` | The central process. Stores everything in SQLite (WAL), delivers messages between you and the workers, schedules tasks and shifts, watches for stuck or dead sessions, runs probes, and serves the API. It is a single process, so there are fewer moving parts. Caddy in front of it serves the web app and passes the API through. |
| `packages/shift-host` | A small process per worker session. It owns the `claude` process's stdin and stdout, writes every event to a durable log, and outlives restarts of `hq`. |
| `packages/adapter` | The only module that knows how Claude Code is started and how its output looks. When Claude Code changes, this is the one place that changes. `adapter/contract.yaml` lists every Claude Code behaviour we rely on, each with a canary check. It also runs Codex, which is optional and off by default, at a pinned version with a canary of its own ([0001](decisions/0001-engine-agnostic.md#step-4-as-built)). |
| `packages/mcp-company` | The `company` MCP server that every worker gets. It is how a worker talks to you and to other workers (`tell`, `ask`), saves knowledge (`remember`, `recall`), reports progress (`status`) and asks for approval (`request_go`). It is a process per worker, or, for projects listed in `engine.hostMcp`, part of `shift-host` ([why](decisions/0002-claude-agent-sdk.md)). |
| `packages/hooks` | Claude Code hooks. They keep workers out of the checkouts `hq` runs from, stop a merge that has no approving review or whose CI is not green, and write tool events to a spool that `hq` reads. For projects listed in `engine.hostGuard`, the check before a tool call runs inside `shift-host` instead of in a process of its own ([why](decisions/0002-claude-agent-sdk.md)). |
| `packages/app` | The app, in Flutter, for Android and the web. |
| `packages/shared` | Types and helpers shared by the TypeScript packages. |
| `starter/` | The files a new company starts from: the contract (`company/`) and the memory (`memory/`). |
| `scripts/` | The installer, `company` CLI, release, update, backup and diagnostics. |

## The company repository

Your company is plain files in `~/company`, versioned with git:

- `company/company.md`: the principles and the default way every project works.
- `company/org.yaml`: teams, identities and automations. Anything that runs on its own is listed here and can be turned off.
- `company/identities/`: one file per permanent role, with its personality and responsibilities.
- `company/projects/`: one charter per project: the repository, the commands to install, test and build, the CI check that must pass, and any exceptions to the defaults.
- `company/skills/`: shared procedures, such as how to review a pull request and how to ship.
- `memory/`: decisions, lessons and facts that every worker can recall. What workers save with `remember` is also kept in `hq.db`, and there a new record can name the ones it `replaces`: they no longer come up in `recall` or at the start of a shift, but stay readable by their id, with what replaced them, and `restores` brings them back. A record whose `review_at` date passed is marked, not hidden. A page in `memory/projects/<project>/domains/` is about one part of a project, and a task opened with that `domain` starts with the page in its prompt.

Workers change these files through pull requests, like code. The only exception is short running logs (what is open, what was done), which go in directly.

`hq` reads them from one checkout, `~/company` (`COMPANY_HOME`), and keeps it on the company's `origin/main`: right after a merge it sees a worker make, when it starts, and every five minutes. It only fast-forwards. Uncommitted changes, commits that are not on `origin/main`, or another branch stop the move, nothing is overwritten, and the manager gets a message that says what is in the way. After a move `hq` runs `company check`. If it passes, `hq` loads `org.yaml` and the charters again without a restart, and running sessions go on. If it fails, `hq` keeps the teams, automations and probes it had and tells the manager; new sessions already read the rules and charters of that version, and a restart of `hq` loads its `org.yaml` too, so fix it soon. Rules reach a session through its system prompt, which is written each time a session starts or restarts. The manager, the monitoring lead and which workers are `resident` follow it too, unless `hq.config.json` sets them. Probe kinds in `company/local/hq-probes` and `company/hq.config.json` wait for a deploy.

Workers cannot move this checkout themselves: the guard refuses `git pull` and the like there, also through `git -C`, `sh -c` or inline code such as `node -e`. It is a guard against mistakes, not a sandbox: a script file is not read. `company sync` asks `hq` for a round now. The switch `company-sync` turns the automatic rounds off. A company with no `origin` remote is left alone.

## A task, end to end

1. You write to the manager. The manager opens a task and picks a worker.
2. `hq` creates a branch and a git worktree for the task in the project's checkout, and starts a shift: a `shift-host` with a `claude` process inside it.
3. The worker works in its worktree, runs the project's tests and opens a pull request.
4. A reviewer session with no edit tools and a clean context reviews the pull request. One full review, fixes, and one narrow review of the fixes.
5. With an approving review and a green CI check, the worker merges. A hook refuses the merge otherwise: when no approving review names the pull request's latest commit, or when any CI check on that commit failed, is still running or was cancelled. Only the latest run of each check counts, so a check that was run again and passed does not block. The refusal tells the worker what to do next (wait, read the failure, or run the check again). A repository with no CI at all merges on the review alone. The hook looks at every check on the commit; making sure the charter's own `ci_check` ran at all is the worker's job (`skills/ship`).
6. Deploying to production waits for your GO.
7. The worker writes a handoff, reports the result, and the shift ends. `hq` keeps any uncommitted work and removes the worktree.

## Shifts and memory

A worker outlives its sessions. When a session ends (the task is done, the context is full, or the machine restarted), the worker writes a handoff, and the next shift starts from it together with the worker's file and the project's memory. `hq` notices sessions that stop responding and restarts them.

Each shift starts with a memory limit of 4GB, past which the kernel slows it down without stopping it. Every 10 seconds `hq` lets a shift on its own machine that nears the limit grow into the memory that is free over the reserve, and always leaves part of the shifts' ceiling to the others. When the room is gone the shift cannot grow, and its limit follows what it frees back to 4GB (`packages/hq/src/memory-limit.ts`). A ceiling over all shifts together (65% of the memory, `app-shifts.slice`) stays above that. A shift that is slowed down for more than a minute anyway gets one message about it, and shows in the app's resources screen. Shifts on other machines (`nodes`) keep the fixed 4GB and are not watched for this.

A browser that a worker opens itself belongs to its shift: its memory counts in the shift's limit, and it closes when the shift ends. One opened under `company-run` belongs to that command's scope instead, with its ceiling, and closes when the command ends. Chromium would otherwise move itself, over D-Bus, to a systemd scope of its own and go on running. To prevent that, a worker's `DBUS_SESSION_BUS_ADDRESS` starts with an entry that Chromium's D-Bus library (libdbus) refuses and that systemd, podman and GLib skip (`workerBusAddress` in `packages/adapter/src/spec.ts`). Other programs that use libdbus, such as `dbus-send`, do not reach the session bus from a shift; `busctl --user` does. The shared browser is a service of its own and is not affected.

When the CPU is full it goes by cgroup weight. `hq` has 1000; the site, the shared browser and all the shifts together have 100 each. A `company-run` command gets 1 to 5, the cpus of its class. The automation `cpu-priority` (`packages/hq/src/cpu-priority.ts`) sets the rest every 30 seconds: inside the shifts' slice a team lead or the manager has 500 against 100 of each other shift, all rootless containers together have 5, and a browser that a worker opened and that left its shift has 2. These are low because all the shifts share their 100: with ten busy at once, one worker's shift still comes before a build. Nothing is capped or stopped, and while there is free CPU the weights change nothing. Containers of a system Docker belong to root and are not covered. Switched off, everything it set goes back to 100.

A reservation (`reserve`) waits for the CPU as it does for memory: it is granted when half of its class's cpus were idle over the last minute, and after 20 minutes of waiting in any case (`heavy.cpuSharePct`, `heavy.cpuMaxWaitMin`; a p0 does not wait for the CPU). `company-run` then holds the command to its class's cpus with a `CPUQuota`. Heavy work with no reservation is found by what it uses (`packages/hq/src/unreserved-watch.ts`): a shift over 3 cores for a minute (1.5 while the machine is over `capacity.maxLoad`) hears once, and 2 minutes later its weight goes down to 10 until it was calm for 5 minutes. Only shifts are slowed down; for a session `hq` did not start, whoever is responsible only hears. When the machine is over `capacity.maxLoad` for 5 minutes, `load-watch` (`packages/hq/src/load-watch.ts`) tells the lead of the project that uses the most CPU, with its workers and the names of the programs they run, never their full arguments. If it is still over 15 minutes later, the owner gets one message.

A task that costs far more than the usual one is told to its team lead once, while it runs (`packages/hq/src/cost-watch.ts`, the automation `cost-watch`). The cost is the step of Claude Code's `total_cost_usd` in each turn, kept in `turn_cache`; the usual is the median of the last 100 finished tasks, and the limit is `costWatch.times` (3) times that. Under 10 finished tasks nothing is told. A turn counts when it ends, so one very long turn is seen late, and Codex turns carry no cost.

A task that goes round in place goes to its team lead (`packages/hq/src/spin-watch.ts`, the automation `spin-watch`). A shift that took its task and fell 3 times in a row, with no normal rest in between, is not started again: the task gets `needs-decision`, messages to its worker wait, and the lead hears the last reason. A message to the worker from the lead, the task's opener, the manager or the owner puts it back in the queue. Ends that `hq` or a person chose, a server restart, a node that cannot be reached, and starts the worker never took do not count. The same tool call with the same result 4 times in a row sends the lead one message and stops nothing; tests, CI checks, `sleep`, reservations and a worker with background work are waiting, not repeating.

A running task can step aside for an urgent one (`suspend_team`, `packages/hq/src/suspend.ts`). When a p0 waits for a slot, memory or load, the project's lead hears it right after the queue pass, once, with the less urgent running tasks and the one `hq` suggests: the least urgent, then the one that started last, never one with an open PR. With nothing to suspend no one is woken. The lead decides; when only other projects have such a task, the manager does. The worker gets `timers.handoffGraceMs` to finish its step and write a handoff, and its shift ends with the reason `suspended`. The task goes back to the queue as `interrupted`, so it returns by itself in the same worktree and session. The queue passes over it while the urgent task still waits, 30 minutes at most. A lead told of a waiting urgent task, or that suspended one for it, does not count against `maxSlots` for that task (only for it), so its own turn does not take the slot it frees. Only a less urgent task can be suspended for a more urgent one, so two tasks never suspend each other. The record is in `meta` (`task_suspended.<id>`) and survives a restart. A message from the owner still wakes the worker, which answers and stays suspended; other messages and its wakes wait for its return. A suspension closes the task's open time estimates, like parking does, and the brief of its return says so. Whoever suspended a task hears it once if it is not back after an hour.

A task worker that finished is brought up again for one thing: a message from the owner. `hq` starts a `chat` shift, which holds no task slot and leaves the task closed, and ends it a few minutes after its last answer (`timers.chatRestMs`). While the prompt cache of its last session is warm, that session goes on in full: everything the request to the model starts with stays as it was (the `system.md` of its last run, model, tools, account and directory; an empty directory stands in for the removed worktree), so the conversation is read from the cache. How long the cache lives is what each turn's usage reports (an hour for workers so far), less a minute.

Once it expired, resuming would write the whole conversation to the cache again, so the message starts a new session instead (`packages/hq/src/finished-brief.ts`). Its system prompt holds the task as it was given, the worker's last `handoff`, its last report and its last messages with the owner. Its transcripts are written beside it as a readable `work-log.md` (no thinking, long results cut), which it searches with `grep` and reads in parts. A task worker writes the `handoff` before `status: done`; when it did not, `hq` asks for it once, while the cache is warm, and closes the task after it or after `timers.handoffGraceMs`. A worker that left none, or went on working after it, gets the last things it wrote, marked as a partial record and not as a summary. The next messages go on in the new session while its own cache is warm. The owner can also send the message to whoever is responsible instead (`pass_on` on `POST /api/messages/tell`).

The limits come with each message, and are enforced: the PreToolUse hook lets such a shift call only `Read`, `Grep`, `Glob`, `ToolSearch`, `recall`, `tell` and one plain `grep` in Bash (`plainGrep`: no other command, only listed flags), and `hq` refuses any other operation from it. When the worker cannot answer, whoever is responsible for the task gets the message: a worker that ran on Codex or on another machine, a loaded server, or a session that did not start or broke off.

Every shift gets the same kind of system prompt, appended to Claude Code's own (`--append-system-prompt-file`). Its parts go from the most shared to the least: `company.md`, `directives.md` and how workers talk and the owner's "ask me next time" rules for the whole company (the same for every shift in the company), then the project's charter and its rules of that kind (the same for the project's workers), then the worker's identity and whom it reports to, and last the page of the task's domain. The shared parts hold only what every kind of worker needs. What one kind needs is in its identity part (the steps of a code task, a helper's errand, opening teams for the owner), and what a tool's description already says is not repeated. A subagent, such as the independent reviewer, gets none of this prompt: only what its opener writes to it and the skill it is pointed to. Claude Code puts nothing that changes between shifts before the appended part (the working directory and git status go in the first message), so for shifts on the same account, model and tools the shared part is read from the prompt cache instead of being paid for again by every new shift.

What is around a task goes at the end of the task's message, never in the system prompt, so it does not touch the shared part (`packages/hq/src/task-context.ts`). For each run `hq` puts together up to 4,000 characters: what the project is (the charter's first paragraph about it), why the task exists (the `goal` and `source` given to `open_team`), up to four decisions of the project that `recall` finds for the task's title, and the open and lately closed tasks of the project. A part with no data is left out. The page tells the worker that the task's own text decides, and that a contradiction is a question to whoever sent the task. A quote is looked up in the owner's message it is said to be from, and is marked when it is not there. A task opened without a source still opens, and `open_team` returns a warning.

A task closes on proof, not only on its worker's word (`packages/hq/src/task-proof.ts`). `open_team` takes up to three `done_when` conditions and `no_code` for a task whose result is not code; both go in the task's message. With `status: done` the worker sends `proof` (one item per condition), `not_checked` and, for work that ends on purpose, `stopped`. Before the close `hq` checks that every condition has an answer ("not proven" is one), that the worktree has no uncommitted files, and on GitHub that the PR it reported is merged. A worker with commits of its own is held until its last commit is in a merged PR, also when it reported another PR that is merged. A branch whose files are the same as the `main` it last took in has nothing left to merge, whatever its commits are. An item of `proof` answers the condition its `check` names, and items without `check` answer the rest in order. When something is missing the worker gets a message with it and the task stays open; if its lead closes it then, the owner sees what was missing. A read that fails is tried once more, and then the task closes with the proof marked as not verified. `stopped` skips these checks, `no_code` skips the files and the unreported commits, and a lead's `close_team` is not affected. A small task with no conditions has no `proof` to give.

What was decided is kept in one log (`packages/hq/src/decisions.ts`), which is not a second memory: a decision is a `remember` of kind `decision`, and what is in force is read from `replaces`, so nothing is changed or deleted. Each says where it comes from in `basis`: `said` (the owner's words, looked up word for word in the message named in `source`), `derived` (from the owner's message, a directive, or a decision that is itself the owner's or derived) or `alone` (with `why`). What cannot be checked is refused, and a record without `basis` counts as `alone` unless its quote is found. `hq` records the owner's answers to questions and GO requests itself, also those from before the log; an option the owner pressed is kept as `chose` and not as a quote, because its words are the worker's. These records stay out of `recall`. `options` holds the other ways that were reasonable, for the app to show as buttons. Before a task closes on its worker's word, a worker that recorded nothing and sent no `decisions` is asked once; an empty list is an answer, and a second `status: done` closes the task either way.

What a worker shows with `show` is one of two kinds (`packages/hq/src/artifacts.ts`). A **page** is free HTML on the sandboxed document origin, deleted 30 days after its last update. A **document** is Markdown that the app draws itself, and is never deleted. Its text is in the database (`artifact_versions.markdown`), so the hourly backup has it; its images are files in `artifacts/` and are not in that backup. The server and the app split a document into sections by the same rules (`artifact-doc.ts`, `ui/media/doc_parse.dart`: change both), because a section's title is what a note or a choice is kept by, also in later versions. A note or the choices reach the worker as an ordinary message from the owner that opens with a quote of the document and the section, so it never answers a question that happens to be open. Only a paired device can write them, not the token workers can read. A link to either in a worker's text (`url_in_app`, or the signed address) opens in the app by its id, on the screen its card opens (`ui/links.dart`). Any other `https` link goes to the browser, and a link that cannot open says so.

`GET /api/decisions` lists what is in force (`project`, `basis`, `task`, `before`, `limit`), and `GET /api/decisions/<id>` adds the history. Two calls need the owner's device, not the server's token: `POST …/change` records a new decision that replaces the old one, and tells the project's lead, and the worker while its task is open; `POST …/ask-next` sets or takes back "ask me next time", a rule that goes into the instructions of every new shift of the project. A worker can replace a decision of the owner only with the owner's own words, and cannot replace what the owner set in the app at all.

A question that blocks work, or a GO request, stays on the owner's list until it is answered. After 48 hours the manager gets a reminder. A question that blocks nothing leaves the list then and goes to the manager: the work went on without it.

`hq` records each turn's prompt-cache use (`turn_cache`: fresh input, cache reads, cache writes). A turn that wrote to the cache much more than it added to the context (10k tokens or more) is a miss, with its cause when `hq` can tell: a new session (`start`), a new run of the same session (`resume`), a compaction (`compact`), another account (`account`), the cache expired since the last turn (`idle`), or `unknown`. `GET /api/cache?hours=&identity=` gives the hit rate per worker and per shift, and the latest misses.

## More than one machine

Additional machines can join as worker hosts. They run shifts only; `hq` stays on the main server and sends them work over SSH. Before each operation on a machine's worktrees, its copy of the company moves to the commit the main server's copy is on, so a rule reaches it with the next task.
