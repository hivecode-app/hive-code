# Shared resources: invariants

`hq` shares one server's memory, CPU and disk between workers, and lets heavy runs (builds, full tests, docker, smoke runs) in by a queue. This page lists the rules the code keeps, each with its test. How the parts work together is in [architecture.md](../architecture.md), and the settings are in [deploy/README.md](../../deploy/README.md#how-many-workers-run).

Three ideas explain most of the rules:

- Memory kept for heavy runs is never given to workers. Otherwise workers fill the machine, and the run that one of them needs waits for the others to finish.
- A heavy run is held by a ceiling of its own, outside its shift, so the shift and `hq` stay responsive.
- Heavy work outside the queue is found by what it uses. A list of command names never covers a project's own scripts.

Each section names its test file. A test in another file has the file next to it.

## Letting workers in

Tests: `packages/hq/test/capacity-machines.test.ts`. Code: `capacity`, `growthMb`, `memPressure` and `runsHold` in `packages/hq/src/scheduler.ts`, defaults in `packages/hq/src/config.ts`. A node follows the same rules, with the settings of its own entry or its size. Its default `maxLoad` is 0.85 per core, and 1.5 on `hq`'s machine.

| # | Rule | Tests |
|---|---|---|
| 1 | A worker starts only when `workerMb` is free beyond the reserve (`reserveMb`), the memory kept for runs (`runsMb`), what running leases may still take, and the growth margin. `maxSlots` is only a safety stop. Settings that are not set follow the machine's size. | Test: `a machine short of memory: the next worker waits for memory, and starts when it is free`<br>Test: `at the safety stop the reason says so`<br>Test: `not set, the settings follow the machine; a small one still takes workers` |
| 2 | Growth has one margin for all workers together, because they do not peak at one moment. It is at least `burstMb`, and more when the same shifts held more in the last 30 minutes. | Test: `one margin for the growth of all: workers that needed more lately keep it, quiet ones do not each keep a peak`<br>Test: `the most the shifts that still run held together is remembered for half an hour` |
| 3 | No worker is let in on `runsMb`, also while nothing runs and also not a p0. Once a run starts, what it holds is not counted a second time. | Test: `memory full of workers that grew over their margin: a build that asks starts at once`<br>Test: `the memory kept for heavy runs is not counted twice once one runs` |
| 4 | Nothing new starts while the machine stalls on memory (PSI `some avg10` at `psiMaxPct`, 10, or more). When swap is almost full and memory already stalls a little, the reserve grows by `swapLowExtraMb`. Full swap alone is not pressure: cold pages can sit there for days. | `packages/hq/test/memory-pressure.test.ts`<br>Test: `memPressure: full swap raises the reserve by a burst, PSI over the line stalls, and what is not reported changes nothing`<br>Test: `a memory stall (PSI) holds every new shift, with plenty free, and slots() says it is a stall` |
| 5 | Nothing starts while the load per core is over `maxLoad`, except a p0 (rule 23). Under it, workers go in a few at a time: the load shows late, so each start of the last 2 minutes counts as `cpuWork` cores. | Test: `a machine over its load: nothing starts, and the reason is the load`<br>Test: `a free machine: the ninth and tenth worker start, and so do more, a few at a time` |
| 6 | When a new heavy run would wait longer than `runsWaitMaxMin`, a task that never started and is not p0 waits too. Its worker would only make the queue longer. | Test: `thirty workers, most ask to test at once: the runs go on in order, no new task joins, an urgent one does`<br>Test: `full test runs that wait for one another do not hold new tasks: another run would start at once` |

## The queue of heavy runs

Tests: `packages/hq/test/invariants-leases.test.ts`, and `packages/hq/test/leases.test.ts` where noted. Code: `packages/hq/src/leases.ts`, the classes in `packages/hq/src/heavy.ts`, and `company-run` in `packages/mcp-company/src/run.ts`.

A class (`build`, `test-full`, `test-files`, `docker`, `smoke`) says how much memory and CPU a run gets, and for how long. `heavy.classes` in `hq.config.json` changes the defaults, and the `heavy:` block of a charter wins over both.

| # | Rule | Tests |
|---|---|---|
| 7 | The runs of one machine together stay within a memory budget (`heavy.budgetPct`, 65%) and a CPU quota (`heavy.cpuPct`, 75%), or the machine's own `memMb` and `cpus`. How busy the CPU is now does not matter. A run that asks for more cpus than the quota runs alone. | In `leases.test.ts`:<br>Test: `cpus: three runs of 2 share the 6 of 8, the fourth waits whatever the CPU does now, and starts when one ends`<br>Test: `cpus: a run that asks for more than the machine gives runs alone` |
| 8 | On `hq`'s own machine a run also needs `heavy.liveSharePct` (50%) of its ceiling free now, over the reserve, and no memory stall. A lease of the last 2 minutes counts as taken, because it has not grown yet. Shifts do not take the memory the first run in line waits for. | `packages/hq/test/memory-pressure.test.ts`<br>Test: `reserve at 07:12 (0.4GB free, swap full) is queued with the reason, not granted; granted when memory is back; hq answers all along`<br>Test: `a lease that waits for memory is not overtaken by shifts that start after it` |
| 9 | The order is p0 first, then by when each asked. A small run does not slip past one that waits for memory or cpus. Only a run that waits just for its `exclusive` key is passed, and never a p0. | In `leases.test.ts`:<br>Test: `reserve: a queue is served in order of p0, then of the time each asked`<br>Test: `reserve: a p0 that waits is not overtaken, and a lease that is held is not stopped for it`<br>Test: `reserve: the same exclusive key is one at a time, however much memory is free (the old flock)` |
| 10 | A worker may ask for `minutes`, up to the class's `max_minutes`. More is refused (`unavailable`) with the reason, and does not enter the queue. | Test: `a lease of 60 minutes asked runs 45 minutes under company-run and is not stopped`<br>Test: `a lease asked over its class's upper ceiling is refused with the reason` |
| 11 | A class with no `max_minutes` has a ceiling of an hour, or its `timeout` when that is longer. A stuck build does not hold its memory for hours. | Test: `a class that sets no max_minutes stops at an hour; only one that sets it reaches longer` |
| 12 | While `company-run` still beats, a lease past its time is renewed up to the ceiling, where it stops. The worker gets no message. Whoever waits sees that it ran over and when it ends at the latest. A lease no command runs under is not renewed. | Test: `a lease whose company-run still beats is renewed past what it asked, up to its upper ceiling, and whoever waits sees it`<br>Test: `a lease that asked nothing is renewed past its class's timeout, with no message`<br>Test: `a lease nobody runs under is not renewed: it ends as before` |
| 13 | `minutes` on an open lease changes it only until a command runs under it. Over the ceiling the lease stays as it was, with its place, and the refused call still counts as asking. | Test: `a call on an open lease that says how long changes it until company-run runs under it; over the ceiling it stays as it was, with its place`<br>Test: `a call over the ceiling on a queued lease is still asking: its place does not go back as abandoned` |
| 14 | A lease ends by itself when the command ends, after 90 seconds without a beat, or with its shift. A place nobody takes or asks for goes back after 5 minutes, or 30 seconds when `company-run` itself waited. Time in which `hq` was down is not a lost beat. | Test: `a lease whose company-run stopped beating goes, renewed or not`<br>In `leases.test.ts`:<br>Test: `auto release: company-run that stops answering, a place nobody runs, and a queue nobody asks`<br>Test: `auto release: hq that restarts does not take the beats it could not hear as a lost connection`<br>Test: `company-run in the queue: one that stopped asking, or did not take its place, goes within half a minute; not while hq was down` |
| 15 | A run outlives its terminal. Before the terminal ends, the run goes on without it, with the same place, and the worker gets the result in a message. The same command is not run twice. Such a run does not end with the shift, only when it is released, its task closes, or its process is gone. | In `leases.test.ts`:<br>Test: `a run that waits for hours without its terminal and its shift keeps its place, starts when its turn comes, and its worker gets the result`<br>Test: `the same command again: one that waits without a terminal comes back to this one, one that runs is not run twice`<br>Test: `a run without a terminal leaves the queue when its worker cancels it, when its task closes, and when its process is gone; only the last is news` |
| 16 | The command runs in its own systemd scope: `MemoryMax` of the class with no swap, `CPUQuota` of its cpus, and a `CPUWeight` of 1 to 5. The weight is low so that one shift out of ten busy ones, which share 100, still comes before a build. | `packages/mcp-company/test/run.test.ts`<br>Test: `company-run: the scope carries the ceiling of the class and a unit of its own`<br>`packages/hq/test/cpu-priority.test.ts`<br>Test: `with ten shifts busy, two of them leads, a worker still outweighs a build, the containers and a stray browser` |
| 17 | `company-run` goes straight through inside another one and outside a shift. When `hq` does not answer for 2 minutes, heavy runs go one at a time by a lock file, with no ceiling. | `packages/mcp-company/test/run.test.ts`<br>Test: `company-run goes straight through inside another one and outside a shift`<br>Test: `company-run: hq that stays down lets heavy runs go one at a time` |
| 18 | The hook puts known heavy commands into the queue. Three test files or more in one run wait too. One or two files, or a test by name, do not. | `packages/hooks/test/heavy.test.ts`<br>Test: `every heavy part of a command goes into the queue where it stands, and nothing else changes`<br>Test: `tsx and ts-node with --test are node --test; three test files or more are a full run, two or a test name are not` |

## An urgent task waits for the machine

Tests: `packages/hq/test/invariants-leases.test.ts`. Code: `urgentFor`, `inKept`, `waitingMb` and `yieldToUrgent` in `packages/hq/src/leases.ts`, `waitsForMachine`, `p0PastLoad` and `urgentRoom` in `packages/hq/src/scheduler.ts`.

| # | Rule | Tests |
|---|---|---|
| 19 | While a p0 task waits for a machine, a run of lower priority there waits behind it, with no estimate. A lease of a p0 task is not held. A p0 that waits for something else, such as a stopped queue, holds nobody. | Test: `while a p0 task waits for the machine, a lower-priority reserve waits behind it; a p0 lease does not`<br>Test: `with no p0 waiting, or a p0 waiting for something other than the machine, leases run as before` |
| 20 | The exception is runs that fit in `runsMb` on a machine that is not over its load. A p0 is not let in on that memory, so without the exception each would wait for the other. | `packages/hq/test/capacity-machines.test.ts`<br>Test: `an urgent task that waits for memory and the runs do not wait for each other` |
| 21 | Room that frees goes to the p0, and `hq` starts it at once. Until it starts, the next run does not take the room, and a waiting run of lower priority holds no memory for itself. | Test: `a lower-priority lease released while a p0 waits does not hand the room to the next one: the p0 starts first`<br>Test: `a lower-priority lease that waits while a p0 waits holds no memory for itself: the p0 is not held by it` |
| 22 | The worker of a lower-priority lease that holds room the p0 needs hears once: finish soon, or stop and release. `hq` stops nothing. A lease still held 5 minutes later goes to the manager, once. | Test: `a lower-priority lease running while a p0 waits: its worker hears it once, hq stops nothing, and 5 minutes later the manager hears it` |
| 23 | A p0 that never started does not wait for the load, because a new shift mostly waits for the network. Memory and `maxSlots` still hold it. Over the load p0s start one at a time, 2 minutes apart, and one that waits its turn still holds lower runs back. A node on battery starts nothing. | Test: `over the load a p0 starts, and a second one holds the lease gate until its turn`<br>`packages/hq/test/start-guard.test.ts`<br>Test: `over the load two p0s start one at a time, the second once the first is 2 minutes in`<br>Test: `over the load a p0 still waits for memory, a memory stall and maxSlots, and the reason is that one`<br>`packages/hq/test/nodes.test.ts`<br>Test: `a p0 placed on a node over its load starts there; a p1 waits, and on battery the p0 waits too` |

## Heavy work outside the queue

Tests: `packages/hq/test/invariants-resources.test.ts`. Code: `packages/hq/src/unreserved-watch.ts`, on the readings `packages/hq/src/resources.ts` takes every 30 seconds on each machine. The automation is `unreserved-watch` in `org.yaml`.

| What | Limit |
|---|---|
| CPU | 3 cores, or 1.5 while the machine is over its `maxLoad` |
| Threads running at once | 16, or 2 for each cpu when that is more |
| Memory | 4GB |
| Noted after | 60 seconds in a row over a limit |
| Weight lowered | 2 minutes after that, if CPU or threads are still over |
| Calm | 5 minutes in a row under every limit |

| # | Rule | Tests |
|---|---|---|
| 24 | A shift with no lease that stays over a limit is noted (the event `unreserved.warn`), then its `CPUWeight` goes down to 10, and it comes back after the calm. The worker gets no message and nothing is stopped. | Test: `a shift with no lease over 3 cores for a minute is noted, and hears nothing; two minutes later its CPU weight goes down; five calm minutes, back` |
| 25 | Many threads on little CPU count as over, since they are load too. Many runs under 3 cores each can overload a machine, so the CPU limit is lower on a loaded one. Each node goes by its own `maxLoad`, and a load that was not read is not a loaded machine. Memory alone changes no priority: a CPU weight frees no memory. | Test: `many threads running on little CPU (the load test of 22/11) count as over`<br>Test: `on a machine over its maxLoad, units over 1.5 cores each hear and give way; the same units on a free machine do not`<br>Test: `a node is loaded by its own maxLoad; a unit over 3 cores is over the usual limit`<br>Test: `memory alone: noted, and no priority change` |
| 26 | A lease on the same machine covers the shift, whatever it uses. A shift that gets a lease after its weight went down gets the weight back at once. Load that goes on after the lease is a new incident. | Test: `a shift under a lease on that machine hears nothing, whatever it uses`<br>Test: `a shift that reserves after hq lowered it gets its weight back once; when the lease ends and the load goes on, a new incident` |
| 27 | A scope of an ssh session is noted under whoever works on the task whose worktree it stands in, else the lead of its project, else the monitoring lead. It is never slowed down: `hq` did not start it. An ssh with a terminal is a person's, and is not watched. | Test: `a scope from ssh: the task of the worktree it stands in hears; a scope nobody owns, the monitoring lead` |
| 28 | Not watched: CI, containers, `company-run`'s own scope, a unit whose weight is already 20 or less, and a shift this `hq` does not know. An `hq` that is not the installed service touches nothing. | Test: `a unit that gives way already is not watched: CI, docker, company-run, a weight at 20 or below`<br>Test: `a shift this hq does not know, or an hq that is not the installed one, is never slowed down` |
| 29 | A missing reading moves no clock. A machine is read once, also when it is both a node and the witness: two readings a second apart would spoil the CPU figure. | Test: `a reading that is missing moves no clock; a spike shorter than a minute is nothing`<br>Test: `a machine read by its node and by the witness under one name is read once` |
| 30 | What `hq` lowered is put back, also when the automation is switched off and when the lowering reported a failure. After three failed tries the monitoring lead gets the command to run by hand. | Test: `off: no clock, and what hq lowered goes back`<br>Test: `a lowering that failed may still have changed the weight: it is put back when the shift is calm`<br>Test: `a weight hq cannot put back is tried again, and after three failures the monitoring lead hears how` |

## Containers that outlive their run

A container started with `docker run -d` belongs to the docker daemon, so it runs on after the command and its lease ended. Tests: `packages/hq/test/invariants-resources.test.ts`. Code: `containers` in `packages/hq/src/unreserved-watch.ts`, `packages/hq/src/services.ts`, `packages/mcp-company/src/docker-labels.ts`.

| # | Rule | Tests |
|---|---|---|
| 31 | Five minutes in a row with no lease that covers it, and whoever started the container hears once, with its name, memory and what to do. `hq` never stops a container: it may hold data. A lease the task or its worker holds now on that machine covers it. | Test: `a container whose lease ended is told once, after five minutes, to whoever started it; nothing is stopped`<br>Test: `a container under its lease, or under another lease its task holds on that machine, is not told` |
| 32 | A container listed under `services:` in a charter, for that machine, is a standing service and not left over. It counts as its project's, and the resources picture says whether it runs. | Test: `a standing service of a charter is not left over, counts as its project's, and the picture says whether it runs` |
| 33 | A container with no lease label is matched to a task by a worktree in its labels or mounts, or by its name. For a closed task the project's lead hears. With no trace of a task it is nobody's. | Test: `a container with no label from a task (its compose dir or another label, a mount, its name) is that task's; a closed task's goes to its project lead; one with no trace is nobody's` |
| 34 | When docker was not read, no clock moves. When the automation is off, no clock is kept. | Test: `docker not read moves no container clock; off keeps none` |
| 35 | Under `company-run`, `docker` is a shim that labels new containers with the lease, task, worker and shift, and runs the real docker. Compose counts labels as a change, so a project that already has containers keeps the labels they have and is not recreated. | `packages/mcp-company/test/docker-labels.test.ts`<br>Test: `the shim runs the real docker after it on the PATH, with the labels, and keeps its exit code`<br>Test: `compose: a project that already runs keeps the labels it has, so compose recreates nothing; one started without, none`<br>Test: `compose: a COMPOSE_FILE in the project's .env is not replaced by an explicit -f` |

## A lease on another machine

Tests: `packages/hq/test/leases.test.ts`. Code: `runOf` and `noWay` in `packages/hq/src/leases.ts`, `scripts/node-peers.sh`.

| # | Rule | Tests |
|---|---|---|
| 36 | The line to run puts `company-run` on the far side of the ssh, so the scope and its ceiling are on the lease's machine. From a node, the line uses the machine's name, not the key and address that only `hq`'s server has. | Test: `reserve: a lease on another machine than the worker's runs there, through ssh and company-run (agent-company#650)`<br>Test: `reserve: from a node to another node the line has the name there, not the key and address of this server` |
| 37 | Before a new lease from a node, `hq` tries that ssh from the node. If it fails or enters as another user, the answer is `unavailable` and there is no lease. Files of another user break the checkouts there. If `hq` cannot ask the node, the lease is given. | Test: `reserve: no way from the worker's node to the machine → unavailable with the reason, and no lease`<br>Test: `reserve: when hq cannot ask the worker's node, the lease is given as before` |
| 38 | A worker's ssh session on a machine where a shift from elsewhere holds a lease counts as that lease's work (rule 24 does not apply). The ssh does not say whose it is, so this covers any worker's session there. | `packages/hq/test/invariants-resources.test.ts`<br>Test: `a worker's ssh on a machine where a shift elsewhere holds a lease is that lease's work: no message` |
| 39 | `scripts/node-peers.sh` lets every node reach the others and the main machine by name, as the user of the shifts. It replaces only its own blocks in `~/.ssh/config`. | `scripts/node-peers.test.mjs`<br>Test: `every node reaches every other one and the main machine by name, as the user of the shifts; again changes nothing`<br>Test: `a block of ours is replaced whole; one whose end line is gone stays, and so does what comes after it` |

## The memory limit of a running shift

Tests: `packages/hq/test/memory-limit.test.ts`. Code: `packages/hq/src/memory-limit.ts` (every 5 seconds, only on `hq`'s own machine), `packages/hq/src/heavy-run.ts`, and the units in `packages/shift-host/systemd`. All shifts together are throttled at 65% of the memory and stopped at 80% (`app-shifts.slice`).

| # | Rule | Tests |
|---|---|---|
| 40 | A shift starts with `MemoryHigh=4G`. `hq` raises it into memory that is free over the reserve, the leases and `runsMb`, and brings it back to 4GB as the shift frees memory. A limit set by hand is left alone. | Test: `the base is the limit the unit starts every shift with`<br>Test: `room on the server: the limit goes up; the server fills: no more growth, and back to 4GB with room; a small worker is not touched`<br>Test: `the leases and the slice's ceiling bound the room; a limit set by hand is left alone` |
| 41 | Running workers do not grow into `runsMb` either. When less than 1GB of room is left, the largest worker that grows is held at what it has, also under 4GB, and the others go on. It is let go when there is room or when it gave back a quarter. | Test: `the room over the kept memory is gone: the largest worker that grows is held, also far under 4GB, and the others are not`<br>Test: `one that gave back a quarter and still holds over 512MB is let go too, and is held again only when it grows again` |
| 42 | A queued run that stays inside the kept memory never causes a worker to be held. A run whose memory no scope shows, such as docker, counts as its whole ceiling. | Test: `a queued run that fills the kept memory holds nobody: not the worker that runs it, and not by an old reading of the run`<br>Test: `a run whose memory no scope shows counts as all of its ceiling: docker, and one inside its worker, which is not held for it` |
| 43 | No silent slowdown: a shift throttled for a minute gets a message, and shows in the resources screen until it is calm. | Test: `a throttled worker hears it once per incident, and "משאבים" shows it until it is calm` |
| 44 | Still at its own limit 2 minutes after a message that named its heaviest command, `hq` stops that command and nothing else of the shift. The reason is written in the command's output. The same command a second time within a day is stopped with no message first. | Test: `a run that fills the memory: one message, and with no response hq stops it alone; the command answers why, and the second time it says not to repeat it`<br>Test: `a run is stopped only after a message that named it, and two that take turns as the heaviest do not hold each other's clock back` |
| 45 | Nothing is stopped in a shift that is under its own limit. There the server is short, and this shift may not be the cause. | Test: `under its own limit no run is stopped: the server is short, and it may not be this one that fills it` |

## Deploys

| # | Rule | Tests |
|---|---|---|
| 46 | `scripts/deploy.sh` uses the same queue: its checks run under `test-full`, and the app's build under `build`. It takes the first lease before the checkout moves, so waiting changes nothing in production. With no lease to get (`hq` is down, it runs outside a shift, or `hq` refuses), it goes on and says why. | `scripts/deploy-lease.test.mjs`<br>Test: `no place: the deploy waits in the queue, says where it stands, and goes on with the same lease once granted`<br>Test: `deploy.sh takes the lease before the checkout moves, and runs its checks under company-run with it`<br>Test: `deploy.sh builds the app (web and APK) under a lease of build, through company-run`<br>Test: `hq down: no lease, and a clear line that the checks run without one` |

## Disk, and who hears about pressure

Each of these is an automation in `org.yaml`, named like its source file. Switched off, it does nothing. Some test names are in Hebrew.

| # | Rule | Tests |
|---|---|---|
| 47 | `packages/hq/src/disk-watch.ts`, every 5 minutes, on each machine: at 80% full the cleaning runs, at most once in 30 minutes. Still at 92% after it, there is one urgent inbox item with the biggest consumers and a message to the automation's owner, and again at 97%. | `packages/hq/test/disk-watch.test.ts`<br>Test: `80%: ניקוי מיידי, ואם ירד אין פריט; לא יותר מפעם ב-30 דקות`<br>Test: `92%: גם הבעלים של האוטומציה מקבל הודעה דחופה` |
| 48 | The cleaning removes only the company's own files, unless `diskClean` in `hq.config.json` is exactly `machine`. Those are daily snapshots that were cut in the middle, so the default does not free a full disk. Unused docker volumes are never removed on a portable node. | `packages/hq/test/disk-watch.test.ts`<br>Test: `the whole machine is cleaned only where hq.config.json says so: not by default, and not on a value nobody knows`<br>Test: `docker volumes נמחקים בשרת, ולא בלפטופ (node שהוא portable)` |
| 49 | `packages/hq/src/pressure-watch.ts`: a p0 held back by the main server for 10 minutes in a row is one inbox item, with the three largest processes. | `packages/hq/test/pressure-watch.test.ts`<br>Test: `p0 שמחכה 10 דקות בגלל זיכרון: פריט אחד, עם שלושת התהליכים הגדולים` |
| 50 | `packages/hq/src/load-watch.ts`: after 5 minutes over `maxLoad`, the lead of the project that uses the most CPU hears once, with no secret in the commands shown. If it is still over 15 minutes later, the owner hears once. | `packages/hq/test/load-watch.test.ts`<br>Test: `five minutes over: the lead of the project that uses the most hears once, with workers and commands and no secret`<br>Test: `still over 15 minutes after the lead heard: the owner hears, once; after five calm minutes a new load starts over` |
| 51 | `packages/hq/src/unidentified-watch.ts`: something no project owns that holds 2GB or more for an hour in a row is one inbox item. | `packages/hq/test/resources.test.ts`<br>Test: `unidentified-watch: צרכן לא מזוהה גדול שעה ברצף הוא פריט אחד; קטן, או שנעלם באמצע, לא` |

## Limits of these rules

- Shifts on a node keep the fixed 4GB. Rules 40 to 45 do not cover them.
- The live memory check of rule 8 is only for `hq`'s own machine. A node goes by its budget and its cpus.
- Docker called by its full path, or through its API, goes around the shim, so its containers have no labels.
- The ssh of rule 37 is tried when the lease is asked for. If it breaks while the lease waits, only the run shows it.
- A standing service that does not run is shown as not running, and nobody gets a message about it.
