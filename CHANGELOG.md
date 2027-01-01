# Changelog

All notable changes to Hive Code are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Until 1.0, a minor version can include breaking changes; they are called out below.

## [Unreleased]

### Added
- A run that fills the memory no longer takes its worker down. The worker gets one message, and if nothing changes in 2 minutes `hq` stops only that run, in the foreground or in the background; the conversation goes on. The run's own output says that the server stopped it and that no test failed, how much memory it held, and how to run it again. `company-run` says the same when a command meets the memory ceiling of its class, and ends with code 137. After the second stop of the same run the worker is told to find the cause first and not to repeat it.
- `hq` watches the checks of a task's pull request on GitHub, and sends its worker one message when they all finished: passed, or what failed, with links. It also says when they were cancelled, are stuck, did not start, or when GitHub does not answer. Workers no longer wake by the clock to look. The automation is `ci-watch`: **an existing company adds it to its `org.yaml`** (copy it from `starter/company/org.yaml`), and until then nothing is watched.
- Heavy commands wait in the queue by themselves. A worker runs `npm test` or `docker build` as usual, on Claude or on Codex: the command guard puts it behind `company-run`, which waits for its turn in the terminal, says what it waits for, runs the command and gives the place back. The kind of command decides how heavy it is, not the worker. It gives up after 20 minutes with exit code 75, and the same command goes on from its place if it runs again within 5 minutes. No message is sent about a place in the queue any more, and `unreserved-watch` only lowers the priority of what got around it, in silence. If `hq` is down, runs go one at a time after 2 minutes. `reserve` still works by hand, for a command on another machine. **After the update:** put `company-run --class test-full --` (or `build`, `docker`) inside your projects' own test and build scripts: a script that wraps a heavy command is not recognized from outside ([how it works](docs/architecture.md)).
- An urgent task no longer waits behind less urgent ones until one of them ends. When a p0 waits for room, its team lead hears it at once, with the running tasks that could step aside and which one `hq` suggests (never one with an open PR). With the new tool `suspend_team` the lead suspends one: its worker finishes the step, writes a `handoff` and frees the slot, and the task comes back by itself, in the same worktree and conversation. The app says on the task that it is suspended, and for which task. Between projects the manager decides.
- Every page and document sent in a conversation is one tap away: "9 pages" in its title opens the list, newest first, with the last version of each. A page that was already deleted is not listed. On a wide screen the same list is the "Pages" tab, which was called "Notes".
- Workers can no longer delete a git branch by force (`git branch -D`), remove a git worktree, or push directly to `main`, on Claude and on Codex. The refusal says what to do instead. Pushing a task's branch, `gh pr merge --delete-branch`, `git branch -d` and hq's own cleanup work as before. Every refusal of the command guard now says what to do instead, and workers' instructions no longer list the refused commands: the list is in [docs/install.md](docs/install.md#what-workers-cannot-run). **After the update,** copy the Authority block of `starter/company/directives.md` into your company's `directives.md` in a PR: until then `company check` warns, and nothing stops.
- Documents: what a worker sends to be read (`show` with Markdown) opens in one reading screen, the same for every document, with a table of contents, images, and tables that turn into a list on a phone. Tap a section to write or record on it, and the worker gets the note with the section's name. Where the document asks, choose in it and send all the choices together. A document is kept with no time limit, and its text is in the hourly backup; its images are not. HTML in a document shows as text, and an image from the network shows as a link. Pages in HTML, for a mockup or a prototype, stay as they were and are deleted after 30 days.
- Notifications when the app is closed, for every installation: on Android through Google Play services, and in a browser after you turn them on in the notification settings. No Firebase project, account or key is needed: `hq` signs the push with the Web Push key it already made for itself, and the push carries no message text ([why this way](docs/decisions/0003-notifications-without-firebase.md)). Phones need the new app. The notification settings say whether this phone or browser is registered.
- Opening the app no longer rings for everything that piled up, and several messages that arrive together ring once.
- A decision log. Every recorded decision says who made it, when, why, in which task, and whether the owner said it, it follows from what the owner said, or it was made without the owner. The owner's answers to questions and GO requests are recorded by themselves, also from before this version. A quote of the owner is checked word for word, and a worker cannot replace what the owner decided without one. Before a task closes its worker is asked, once, for the decisions the owner might want to change. From the owner's device a decision can be changed, in words or by choosing another of the options that were considered, and "ask me next time" becomes a rule that new workers get. The API is `/api/decisions`; the screens come later.
- Live dictation, off by default: the words appear in the message field while you speak. The audio goes from the app to `hq`, and from there to Claude's own speech service on the login of an account you name in `dictate.live.account`. That service is undocumented and may change or refuse; read [what to know first](docs/install.md#live-dictation-optional) before you turn it on. The recording is always kept: if the live text fails, the app sends the recording to your `dictate-server` as before, when you have one. The stop button now stays while you record, also when there is text or a file in the field. If the service refuses a valid login, live dictation turns itself off. A worker is told when a message was dictated.
- Tickets on the tasks page of the new design: one press shows what is open on GitHub in every project and has no task yet, with when it was read, and says so when a project could not be read. From a ticket you open it on GitHub or start work on it; nothing starts by itself, and a ticket has one task however many times it is pressed. The ticket's text reaches the worker marked as material to read, not as instructions. `hq` reads with `gh`, as night mode does, and keeps each answer for five minutes.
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
- Accounts: an account can get a token (`company account-token`), and then its shifts run on that token on every machine, and never on a login left on a server. An account without one goes on running on its login, as before. A token is checked before it goes in, and whoever owns the accounts is told 14 days before it expires. An account whose quota ran out gets no shift, a task that a full account stopped goes on by itself when an account opens, and whoever depends on that worker is told.
- Wakes: a worker that says "I'll check at 06:00" has it kept by `hq` (`wake_at` in `status`), so it also happens after its session rested or was replaced.
- Reservations take CPU into account, can be asked for a length of time, are renewed while the command runs, and work for another machine. An urgent task does not wait behind heavy work of a lower priority. Heavy work outside the queue is found by what it really uses, and its CPU share goes down if it goes on (`unreserved-watch`, off by default).
- Owners for areas of the code: a charter can name who must approve a change in given paths (`owner_reviews`), and the merge gate checks that approval on the commit it was given for.
- Monitoring: probes for the expiry of certificates and dates (`tls_expiry`) and for the age of backups. Lost pings are measured again from a second machine, and an outside control target tells a fault at the provider from one at the measuring machine, before anyone is woken. A company can add probe kinds of its own in `company/local/hq-probes`.
- With `model-switch` on (off by default), after a safety stop moves a worker to a fallback model, the manager is told (and the owner is asked when it is the lowest model), the task is marked, there is a list of what was written on that model, and the worker goes back to its regular model. `engine.modelByIdentity` sets a model for one worker.
- Videos and recordings sent in the chat are transcribed for the worker.
- A quoted reply reaches the worker with the message it quotes, and does not answer another open question.
- A GO request shows what happened before with the same service, and names the tasks it covers.
- `show` and files in `tell` work for workers on another machine too.
- The shared browser, with `browser-sessions` on (off by default): the sites named in `browserSessions.sites` are opened once a day so they stay signed in, and a lost sign-in is told. `hq` can also give every tab an owner and close it when its owner is gone (`browser-tabs`), but only with a browser gateway that reports its tabs to `hq`. The one `install.sh` sets up does not report them yet. With `browser-tabs` off, `hq` reads and keeps nothing about the tabs. On, it keeps a hash of each address and never the address.
- A nightly copy of `hq.db` and the uploads to another server, when one is configured.
- When the server's processor is full, the team leads and the manager get it before other workers, and builds, containers and browsers that workers opened come last. Nothing is stopped. The switch is `cpu-priority`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- The server handles its own load. Heavy work also waits while the processor is full, for 20 minutes at most (`heavy.cpuSharePct` and `heavy.cpuMaxWaitMin` in `hq.config.json`), and `company-run` holds the command to the processors of its class. A worker whose heavy work got around the queue gets less processor after 2 minutes, until it calms down (`unreserved-watch`). When the machine is overloaded for 5 minutes, the team lead of the project that uses the most hears who runs what, and the owner hears once if it is still so 15 minutes later (`load-watch`). Nothing is stopped. A company that already exists adds the two automations to `org.yaml`, as in `starter/company/org.yaml`.
- A task that costs far more than the usual one: its team lead hears once, with how much it used against the usual task and what its worker does now. Nothing is stopped or slowed. The usual is the median of the company's last 100 finished tasks (at least 10), and the limit is 3 times that, or `costWatch.times` in `hq.config.json`. The cost is Claude Code's own, at API prices, and is known when a turn ends; Codex reports none. The switch is `cost-watch`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- A task that goes round in place goes to its team lead. When the shift of a started task falls 3 times in a row, `hq` stops starting it and tells the team lead the last reason; the task goes on when the lead writes to the worker. When a worker does the same action with the same result 4 times in a row, the lead is told once and nothing is stopped; waiting for tests, CI or a reservation does not count. The switch is `spin-watch`; a company that already exists adds the automation to `org.yaml`, as in `starter/company/org.yaml`.
- Memory knows what is no longer true. A record saved with `remember` can name the ones it `replaces`: they stop coming up in `recall` and at the start of a shift. Nothing is deleted: `recall` with the id of an old record shows it and what replaced it, and `restores` brings it back. A record can carry a `review_at` date, and once it has passed the record is marked. `recall` with the id of a record now returns that record, whole.
- A finished task says what was proven. `open_team` takes up to three conditions for the end (`done_when`), which the worker gets in the task's message, and warns when there are none. With `status` done the worker says for each one whether it was proven and how (`proof`; a condition that was agreed on later is named there with `check`), and what it did not check (`not_checked`). The owner sees it in the message about the finished task and on the task page.
- `hq` checks before a task closes that no uncommitted files are left in its worktree and that its PR is merged. If not, the task stays open and the worker is told what is missing. When GitHub does not answer, the task closes and is marked as not verified. A worker that stops on purpose says why in `stopped`, and a task without code (`no_code`) needs no PR.

### Fixed
- A question or a GO request the owner answered stays in the conversation where it was asked: what was asked, what the owner chose or wrote and when, and on a tap the details and every option with the chosen one marked. A long question used to fold out of sight when it was answered from its buttons, and the ones from before the latest events of a busy conversation were missing altogether. Now they come from `hq`'s records (`GET /api/cards`), so they are there after the app is closed, when the answer was given on another screen or by the manager, and for questions answered before this version.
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
- `hq` no longer stops answering for seconds at a time: long reads of history are indexed, bounded or moved off the main thread, and it is not swapped out when the server is short of memory (run `install.sh` again to get that on an existing server).
- A message that a session received and never read goes back to the queue when the session ends. The update does the same once for messages left from before it. One older than a day is not sent late: yours are listed for you in one message, and you choose what to send again. One that arrives while the worker is closing its task keeps the task open. A message sent twice is acted on once.
- Alerts about undelivered messages are only about messages that were not delivered.
- An error is told once per problem and not once per worker, a mute expires, and an error that comes back reaches whoever owns the area.
- A review that asks for changes on the latest commit always blocks the merge until the same reviewer kind (independent, design or an area's owner) approves that commit, also when its lines are written another way (`reviewed: <sha> (second look)`, bold), when it is a design review, and when it was sent with GitHub's **Request changes**. Approving still needs the exact form.
- The merge gate reads reviews the way people write them, does not block commands that merge nothing, and does not read the word "reviewed" in a sentence as a review.
- The app reports "stuck" only for time it was on screen, and a slow image shows its preview meanwhile.
- When a worker's subagent compacts its conversation, its summary no longer replaces the worker's compaction summary, and the subagent no longer gets the worker's opening context ([#49](https://github.com/hivecode-app/hive-code/issues/49)).
- A message a worker had not read yet when its shift was stopped or died is sent again to its next shift, once, and the app shows it as queued until then.

### Changed
- A worker is no longer restarted because its server is slow. An agent that answers late counts as alive, and while a command of it runs, its memory is throttled or the machine is loaded, `hq` waits up to 10 minutes instead of 3 before it restarts it (`timers.unresponsiveBusyMs`). The time in which `hq` itself was down is not counted. Every restart records the load, the memory and the commands that ran.
- A task whose worker keeps resting in the middle reaches its team lead after two wakes. It used to be woken six times and then left with no one told. The number is `timers.restWakes` in `hq.config.json`.
- `hq` wakes a worker only for what cannot wait. A task that costs more than usual, a promised time that passed, a fault that is over and a question left open by a worker that finished (unless it was blocking) no longer open a turn for the team lead: they go in with its next turn, marked with their age, and are kept through a restart for as long as it takes. Faults, and stopped work that has to go on, still wake at once. A task that has not started is told only when it is a p0. A refused `new_conversation` and a memory registry write that did not go in answer in the call itself.
- What came of a worker's action comes back in the call itself: a refusal and its reason, a `status` done that cannot close the task and what is missing, a `handoff` to write first, an estimate or a wake that was not recorded. No separate message is sent, so no turn is opened for it. When `hq` does not answer within a few seconds, the action is kept and done once, the worker is told so, and a refusal comes as a message. What is known only when the turn ends still comes as a message. Sessions that started before the update go on as before.
- In a conversation, an internal message from the server to a worker no longer stands as a line of its own. It joins the quiet "server updates" line; tap it to see the messages, and tap one to read it whole. Messages from the server to you, questions, approval requests and errors show as before.
- Every project has an icon in its circle, wherever its letters were, also on the face of who leads it. `hq` asks Claude (Haiku, on the account it chooses) once for icons that fit the projects' names and charters, out of the Lucide set. Tap the circle on the project's page to pick another, describe the one you want, or go back to the letter; in setup it is beside each repository you mark. An icon you pick wins over `symbol` in `org.yaml`.
- Every project has a colour you can tell from the others at a glance, the same on every screen and on the company map: a full circle with the letter on it, and the same colour in its dot. The manager is yellow, which no project gets, and workers outside the projects share one colour. A team's `tone` in `org.yaml` still decides, with three new names: `brown`, `navy` and `yellow`.
- One icon set in the whole app and in its Android notifications: Lucide, in place of Hugeicons in the new design and Material Symbols in the older screens. `symbol` in `org.yaml` keeps its Material Symbols names. Icons that point somewhere, such as send and reply, are mirrored in Hebrew.
- The message about a dictation that failed is one short line in the new design. In both designs it goes away after 5 seconds, or at once with a swipe, a new recording or a message you send, and it no longer comes back each time you open the conversation. The recording is still deleted by the same rules. Messages of the floating manager button about something that was not sent behave the same way.
- Live dictation: when the speech service goes quiet before the end of the text, the app sends the sound once more on a new connection before it says that a part is missing. The log of `hq` says when the last words came and whether the service's connection still answered.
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
- Disk cleaning stays inside the company's own files unless `hq.config.json` says `"diskClean": "machine"`. A config without `diskClean` used to clean the whole machine, and the daily timer did so whatever the config said. A server set up by hand that relied on that adds the line; `install.sh` already sets `company`.
- The time zone comes from `timezone` in `company/org.yaml`, and `etaTimeZone` in `hq.config.json` is no longer read: in the app, in worker instructions and in the times workers give.
- A changed manager, monitoring lead or `resident` in `org.yaml` takes effect without a restart of `hq`.
- Worker instructions leave out the charter's `monitoring` and `live` settings, which only `hq` reads. In a long charter they were a third of the instructions.
- The automatic cleaning starts when a disk is 80% full. With `"diskClean": "machine"` it also removes the containers and leftovers of closed tasks in `/tmp`, old build caches, and, except on a portable machine, unused anonymous docker volumes older than a day.
- A task's temporary directory (`/tmp/t<N>`) goes when the task closes, and only when `hq` created it for that task: it carries a mark with the task's worktree. A directory with that name that was there before is left alone. The cleaning of the whole machine (`"diskClean": "machine"`) still goes by the name, a day after the task closed.
- Engine events are kept for a week, not a month.
- Effort set for a team (`engine.effortByTeam`) also holds for its task workers.

### Removed
- `hq` no longer answers a time estimate with a suggestion of a different time. The estimate, the reminder before it and the real time are kept as before.

### Security
- The address of a page passed to the owner's phone is kept with its handoff without the query and the fragment, where a sign-in may leave a code or a token. Addresses kept by earlier versions are cut at the first start.
- Only a paired device can answer or write as the owner. The server's `api-token` cannot.
- `ws` and `semver` updated to versions without known vulnerabilities (`ws` 8.23.4).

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
- The server keeps answering while its disk is busy: the hourly cleanup runs in short steps, and the memory search and the database's checkpoints run on their own threads.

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
