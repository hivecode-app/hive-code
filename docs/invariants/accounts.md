# Accounts and quota: invariants

A PR that changes behavior in this area changes this page too.

Code comments cite these rules by number ("invariant 16"), so a number never changes: a new rule goes at the end. Unless a file is named, a test is in `packages/hq/test/invariants-accounts.test.ts`. None of them is skipped today. A skipped test is a rule the code breaks: whoever fixes it removes the `skip`.

Terms:

- **Account**: a row of the table `accounts`, from `accounts` in `hq.config.json`. The main account uses the CLI's own `~/.claude`. A managed one has a config dir of its own, `state/accounts/<name>`.
- **Token**: the output of `claude setup-token`, which hq holds for an account. Shifts run on it. It reads neither the profile nor the quota.
- **Login**: the `.credentials.json` of `claude auth login`. hq reads the profile and the quota by it. Shifts run on it only when the account never had a token (rule 27).
- **Area's owner**: the `reviewer` of the `owner_reviews` entry whose `doc` is this page, in the charter `agent-company`. With no such entry, the manager.
- **Blocked**: `blocked_until` is in the future. **Full**: blocked, or a window at 100% whose reset has not passed. **Usable**: a shift can run on it (`usable` in `accounts.ts`).

## Which account a shift runs on

1. Every Claude shift runs on an account that is a row in `accounts`, here or on a node. The one exception is a node's own login (rule 27).
   Test: `every Claude shift runs on an account that is a row in accounts, on any machine`
2. A new shift on any machine starts on an account with room, while there is one (`chooseAccount`).
   Test: `a new shift on any machine starts on an account with room while there is one`
3. A rejected `rate_limit` in a shift on an account blocks that account until the reset it names, and emits `account.exhausted`. This holds on every machine.
   Test: `rate_limit rejected on any machine blocks the account and emits account.exhausted`
4. While automatic switching is on, a rejected shift moves to another account with room, on the same machine and the same session, at the latest at the next quota read (`accountsMs`, 10 minutes).
   Test: `a rejected shift on any machine is on another account with room within one quota sweep`
   The CLI may stop before it resumes another account's session. `buildEnv` (`packages/adapter/src/spec.ts`) and `packages/adapter/bin/claude` each set `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`. Both are needed, because the CLI drops `CLAUDE_CODE_*` from its Bash.
   Test: `a session that goes on on another account is not stopped by the CLI's account check, in a shift and through the wrapper`
5. When every usable account is full, the owner gets exactly one inbox item. It closes when an account opens, with one "we are back" message. This is part of the `accounts` automation.
   Test: `all accounts full raises exactly one inbox item, and the first account back closes it`
6. The same Claude account registered twice (one `account_uuid`) counts as one account of quota.
   Test: `the same Claude account twice counts as one account of capacity`
7. A blocked account is not shown as `ok`. A healthy one that is blocked shows as `blocked`.
   Test: `an account blocked until a future time is not shown as ok`
8. A "hit your limit" error is a known error only when no other account has room for that worker. Otherwise it is a fault (a loop, not a limit), and the area's owner hears of it (`error-watch.ts`). A Codex worker's limit is always known, since it never moves to Claude.
   Test: `a limit error is known only when every account is full, otherwise it is a fault`

## Tokens and disabled accounts

9. Every token has a known expiry (`expires_at`): a year from the day it went in, or the file's mtime plus a year, marked as an estimate (`--estimate-from-mtime`).
   Test: `every connected account has a known login expiry`
   - A token goes in only through `PUT /api/accounts/<name>/token` or `company account-token`. hq first makes one tiny run on it and checks that the weekly reset it names is the account's. It is kept in `state/accounts/<name>/oauth-token`, mode 600.
     Test, in `accounts.test.ts`: `#398 setToken: a token goes in only when one run on it names the account's own weekly reset; kept 600, never by hand`
   - The area's owner gets one reminder 14 days before the expiry (`EXPIRY_WARN_MS`).
     Test, in `accounts.test.ts`: `#398 a token's expiry: the owner of accounts hears 14 days before, once; an expired one runs nothing`
   - A token that expired, or whose file no longer matches the sha hq keeps (drift), makes the account `needs_token`. It takes no shifts, and the area's owner hears.
     Tests: `#398 a token file that is not what hq wrote is drift: the account takes no run, the next one is used, its owner hears` in `accounts.test.ts`, and `#398 drift on a node: the launch fails, the account takes no run, its owner hears` in `nodes.test.ts`
10. After its first answer, the usage card never reads the event log again, so its cost does not grow with the log.
    Test: `the usage card never reads the whole event log after its first answer`
11. "Your organization has disabled Claude subscription access" makes an account with a token `disabled`. It is skipped, its shift moves, and the manager hears at once, one time per block. Only a run on its token that works brings it back, never a profile read. An account with no token cannot be checked that way, so it is blocked for 6 hours and then tried again.
    Test: `a subscription disabled for payment marks the account disabled, skips it, and the manager hears at once`
12. When no account is usable at all, the owner gets exactly one urgent item with the state of each account, also with the automation off. It closes when one account is usable. This is not rule 5: there, accounts exist and are only full.
    Test: `no account to run on raises exactly one urgent item, and the first usable account closes it`
13. An account with no config dir can take a token, also when its weekly reset is not known. The token is accepted when its reset is not within 10 minutes of another account's, and that reset is kept. A reset that passed counts as the same hour of the next week.
    Test: `an account without a config dir takes a token`

## Switching accounts

14. An account switch never leaves an open task with no live shift and nothing queued to wake it. `relaunch` checks the worktree before it stops the shift, and waits for a check in progress up to `relaunchWaitMs` (3 minutes). If the directory is lost or the check is late, the switch fails and the shift stays. If the start fails after the stop, hq emits `account.switch_failed` and queues a message (`account-switch-…-wake`) that wakes the worker.
    Test: `an account switch never leaves an open task with no live shift and nothing queued to wake it`
15. The first read of the event log for the usage card runs in a worker thread with its own read-only connection, never on hq's loop. Until it is back, `GET /api/home` answers without `usage`. What hq writes meanwhile is kept, once.
    Test: `the first GET /api/home after a start never reads the event log on hq's loop, however big the log is`
16. A blocked account takes no start and no resume while another is open, whatever the automation, the pin or the account asked for (`pick`). A message for a live shift on a blocked account, not in a turn, brings that shift up on an open account, same session (`leaveBlocked`). Turning the automation off stops only the moves hq starts by itself (`switchAway`, `rebalance`). The move to a pinned account (`follow`) does not depend on it. The pin itself does not change.
    Tests: `a blocked account takes no start and no resume, whatever the automation and the pin, while another is open`, `a message for a live shift on a blocked account brings it up on an open account, same session, the automation off too`
17. When every usable account is blocked, work does not park. Messages are delivered as usual, so credit the owner adds works at once, and a real refusal shows as the run's error. `parkedUntil` always returns `null`.
    Test: `every account blocked by the meter: a message still goes into a turn, nothing parks`
    When an account is open but the move of a live shift fails, the shift is stopped and the wake brings it up on the open account. Only if the stop fails too does the message wait and get tried again.
    Test: `a live shift on a blocked account whose move fails is stopped and comes up on the open account, never a turn there`

## `claude` outside the launcher

18. A `claude` that hq's launcher did not start runs on the company's account, never by accident on `~/.claude`.
    - In a shift, `buildEnv` puts `packages/adapter/bin` first on the `PATH` and sets `COMPANY_OAUTH_TOKEN_FILE`. The wrapper `packages/adapter/bin/claude` reads that file on every call, so a new token is used at once. On a node, the file is written again at every launch.
    - Outside a shift, hq chooses the account (`POST /api/accounts/choose`, which returns a path, never the token). No account, or no hq on the machine, is an error.
    - A `CLAUDE_CODE_OAUTH_TOKEN` the caller set is kept.
    - An account that never had a token runs on its login here too (rule 27).
    - The CLI is the one in `COMPANY_CLAUDE_BIN`, else the next `claude` on the `PATH`, else the pinned binary. A `COMPANY_CLAUDE_BIN` that cannot run is an error.
    - The engine's code runs `claude` neither by name nor by the pinned path, which would skip the wrapper. The allowed places are listed in the test. `scripts/canary.mjs` falls back to the CLI's login when there is no account yet.

    Tests: `a claude a shift runs from its Bash, on any machine, runs on the shift's account token, never on ~/.claude`, `a claude outside a shift runs on the account hq chooses, never on ~/.claude`, `nothing in the engine runs the claude CLI by name, so every run is on an account (bin/claude, or a token passed)`, `the wrapper runs the CLI in COMPANY_CLAUDE_BIN before a claude on the PATH, and fails when it cannot run`

    Not caught: a full path to the binary in another repository, or a direct `claude` outside a shift.
19. A service outside a shift has a key of its own, `state/accounts-key` (`hq accounts-key` prints it). It opens only `POST /api/accounts/choose` and `POST /api/accounts/<name>/refused`. Every other route, and `/ws`, answers 403. The wrapper takes it from `COMPANY_HQ_KEY_FILE`, and uses `api-token` only without it. The key limits what a service holds. It does not protect from code that runs as hq's own user, which can read `api-token`.
    Test: `the accounts key opens choose and refused only, and every other route turns it away`
20. A run outside a shift that Claude refused is reported to `POST /api/accounts/<name>/refused` with `{ why, until? }`. The report is only a reason to check: hq makes one run on the account's token, at most once in 5 minutes per account (`REFUSED_CHECK_MS`), and only that run counts.
    - `rate_limit`, confirmed: blocked until `until`, else for an hour, never more than a week.
    - `auth`, confirmed: `needs_token`, and the area's owner hears.
    - Not confirmed, or no answer: nothing changes.

    Test: `a run outside a shift that Claude refused makes the next choose skip its account`
21. `choose` takes `{ skip: [names] }`, the accounts a run was just refused on. They are left out of that one choice, also against a pin, and no state changes. With no other open account, hq returns a skipped one rather than 503, since a try that may fail beats a sure failure.
    Test: `a run outside a shift skips the accounts it was just refused on, in that choice only, and gets one back when none other is open`

## When quota stops work

22. A turn that Claude refused for quota opens one stop per worker (`quota_stops`, `quota-stops.ts`) until it goes on. The signal is the rejected `rate_limit`, never a percentage or the words of the answer. It counts when the turn did not go on: it ended in an error, the run exited, or 2 minutes (`HOLD_MS`) passed with nothing after it. A turn that calls a tool itself or ends well afterwards runs on credit, and is not a stop.
    - Whoever opened the work, the project's lead and the worker's direct manager hear once per stop. A recent GO about the work, or a wake the worker set, makes it urgent and adds the manager. With an account open and nothing at stake nobody hears, because the shift moves within seconds.
    - The owner hears when the manager is the one stopped, or when a message of the owner's went into the refused turn.
    - Messages the turn had not handled are kept, and a wake among them fires again, on an open account or when the first one reopens.
    - The stop ends on the next check with an open account (every minute), or when a turn works. The worker gets one message with what it did not handle and what to check first, and whoever heard of the stop hears that it goes on. If a turn worked since and answered everything that people and workers wrote into the refused turn, the worker gets no message, because it would only open one more turn.

    Tests: `a shift Claude refuses for quota mid-work: who depends on it hears, its wake goes again, and it goes on on an open account`, `the manager stopped on quota, or a message of the owner's went into a refused turn: the owner hears it at once`, `a turn works while its wake waits for an account (credit the owner added): the stop is over and the wake goes now`, `turns Claude rejected that go on on overage credit are nothing, also a long one: no stop, no alert, no wake again`, `what the refused turn held was answered before the stop ended: no message that opens one more turn`

## Logins and quota reads

23. hq watches the logins it reads by (`watchLogins`): `~/.claude` on the main server and each managed config dir, also with the automation off. It only reads the file. The area's owner gets one reminder 5 days before a login expires, and one urgent message per fall, when it expired, was emptied or was deleted. What was told is kept in `meta`, so a restart does not repeat it. A directory that never had a login is not a fall.
    Test: `a login that is about to expire is told once ahead, and one that fell is told at once, once per fall`
24. A managed account whose login is gone (`needs_login`) keeps taking shifts on a valid token, if the last login read was the account asked for. `wrong_account`, `disabled` and `needs_token` still hold it, and a failed profile read does not replace them. A percentage counts only inside its own window: until its reset or, if that is not known, 5 hours or a week from the read. A quota read with no numbers erases nothing.
    Test: `a managed account whose login is gone keeps taking shifts on its token, and an old percentage never holds it`
25. Live dictation (`dictate-live.ts`) uses the login of the account in `dictate.live.account`, and is off when none is named. `accessToken` reads the file on each use and never writes or refreshes it. The token goes to Anthropic only, never to the phone, a log, an event or an error. With no login to use, dictation goes on through the recording. If the service refuses a valid login (401, 403 or close code 1008), the toggle `dictation-live` goes off and the manager hears once. A refusal changes no account.
    Tests, in `dictate-live.test.ts`: `live dictation: the login is only read, and one that cannot be used is no login`, `live dictation: a refusal of a valid login turns it off and is told once, an expired one only falls back`
26. A blocked account whose quota reads free, with no window full (the weekly window of one model included), opens only when one run on its token comes back `allowed` or `allowed_warning`. The percentage alone may lag behind a real refusal. There is at most one such run per quota read. No answer, a refusal or a failed read keeps it blocked, and a rejection that arrives meanwhile is not erased. With several holds, the latest one counts.
    Test: `a blocked account whose quota reads free opens only when a run on its token is allowed`
    A quota read waits up to 90 seconds, for a loaded server.
    Test, in `packages/adapter/test/adapter.test.ts`: `a quota read waits 90 seconds for a loaded server, and then gives up`

## Accounts without a token, and Codex

27. An account that never had a token runs on its login: `~/.claude`, or its config dir. Once it has had one, it never goes back to the login.
    Tests: `an installation with no tokens: a claude in a shift's Bash, and one outside a shift, run on the login`, and in `accounts.test.ts`: `an account that never had a token runs on its login, as before tokens; one that has a token never goes back to it`
    On a node, such a shift runs on the node's own login: its `node-oauth-token` file, or `~/.claude` there when the node has `ownLogin`. The launch fails when there is neither. The shift's account is then `node:<name>`, which is not a row: hq does not count its quota, a pin does not restart it, and its quota opens no stop.
    Tests: `no tokens, and a shift on a node's own login: a pin does not restart it in a loop, and its quota opens no stop here`, and in `nodes.test.ts`: `RemoteLauncher ownLogin: a machine with a user of its own runs the shift as that user, never on its own Claude login (#398)`
28. Codex is not a row in `accounts`. Its weekly quota is read from `codex app-server` (`codex-quota.ts`), on the same timer.
    - A new task starts on Codex only under `codexTaskMaxPercent` (20% by default). A quota that is not known does not stop it.
    - A Codex task never moves to Claude by itself. Whoever opened it hears and decides.

    Tests, in `codex-tasks.test.ts`: `open_team engine codex: only where the charter allows it, without an assignee, and under the quota guard`, `the quota ran out before the start: out of the queue, the opener hears it, nothing starts on Claude`, `out of quota mid-task: the opener hears it once, the task stays on Codex`

## The area's files

Whole files:

- `packages/hq/src/`: `accounts.ts`, `codex-quota.ts`, `quota-stops.ts`, `usage.ts`, `usage-read.ts`
- `packages/hq/test/`: `accounts.test.ts`, `invariants-accounts.test.ts`, `usage.test.ts`
- `packages/adapter/bin/`: `claude`, `account-token-file.mjs`
- `packages/app/lib/ui/convs/`: `home_quota.dart`, `home_usage.dart`
- `packages/app/test/`: `accounts_test.dart`, `home_quota_test.dart`, `home_usage_test.dart`
- `scripts/account-token.mjs`

Parts of shared files:

- `packages/hq/src/shifts.ts`: the account choice at launch, `relaunch`, `TokenDrift`.
- `packages/hq/src/nodes.ts`: `RemoteLauncher`, the token file on a node and its sha check.
- `packages/hq/src/api.ts`: the routes under `/api/accounts`, and `ACCOUNTS_KEY_ROUTES`.
- `packages/hq/src/config.ts`: `accounts`, `accountsMs`, `codexTaskMaxPercent`.
- `packages/hq/src/store.ts`: the tables `accounts` and `quota_stops`.
- `packages/hq/src/dictate-live.ts`: the use of `accessToken`.
- `packages/adapter/src/spec.ts` and `packages/shift-host/src/cli.ts`: the token and the login in a shift's environment.
