# Worktrees: invariants

A PR that changes behavior in this area changes this page too.

Unless a file is named, a test is in `packages/hq/test/invariants-worktrees.test.ts`. None of them is skipped today. A skipped test is a rule the code breaks: whoever fixes it removes the `skip`.

hq makes one worktree per task, `<checkout>/<worktree_dir>/company-t<N>`, on a branch of the same name. One check covers it, `worktreeOk` in `scheduler.ts`. It runs before a shift spawns there (`worktreeForSpawn`), when a task starts (`prepareWorktree`) and before a close (`closeWorktree`). Once an hour, `checkOpenWorktrees` looks at the open tasks on this machine. On a node, the work runs there through `RemoteWorkspaces`.

The **area's owner** is the `reviewer` of the `owner_reviews` entry whose `doc` is this page, in the charter `agent-company`. With no such entry, the manager.

## An open task keeps its worktree

1. A missing worktree comes back from its branch before anything is spawned in it, and the task goes on.
   Test: `a missing worktree comes back from its branch before anything is spawned in it`
   This also holds when it goes missing during a check or right after one. It does not come back when its own task's close removed it.
   Tests: `a worktree removed right after a good look is brought back, not taken as still there`, `a worktree removed in the middle of a look is brought back, not called a directory that is no worktree`, `a worktree whose removal was caught halfway is brought back once the directory is gone`, `a worktree removed by the close of its task in the middle of a look does not come back`
2. With no branch, it comes back from `refs/company/preserved/<name>`, on a branch of the same name, with the work that was kept there.
   Test: `with no branch, a missing worktree comes back from refs/company/preserved`
3. With nothing to bring it back from, nothing is spawned. The message that woke the worker fails at once with `worktree_missing`, with a `delivery_failure` item. The area's owner hears once per lost path, and the task stays open until someone decides.
   Test: `with nothing to bring it back from: no spawn, the message fails at once with worktree_missing, the owner hears once`
   The same failure comes when the restore worked but its `worktree_setup` failed. The tree is removed again and the branch stays.
   Test: `a restore whose worktree_setup fails: no spawn in the empty path, the message fails with worktree_missing`
4. Only hq removes a task's worktree, and only after the task ended (`done` or `closed`). An open task's worktree is locked (`git worktree lock`, reason `HQ_LOCK`), so `git worktree remove`, also with `--force`, refuses it, and `git worktree prune` keeps its record. `rm -rf` goes around git, and the hourly look brings the directory back.
   Tests: `an open task's worktree is locked: a remove or prune by hand refuses it`, `an open task's worktree is never closed, whoever asks; one that is not linked shows in leftovers`
   Two cases close a worktree of an open task on a node, with its work preserved and fetched here: a task that leaves the node (`closeThere`), and a worktree made on a node the task left meanwhile (rule 10).

## Leftovers

5. `leftovers-gc` never closes an open task's worktree: not by the stored path, not by a stored path that goes through a symlink, and not by a `t<N>` in the directory's name or in its branch's, also while a rebase or a bisect has it detached.
   Tests: `leftovers-gc never closes an open task's worktree`, `leftovers-gc keeps an open task's side directory, by the number in its name or in its branch, and takes it once the task is done`, `a side directory in the middle of a rebase or a bisect is still its branch's`
   On this machine the tasks are read again right before each removal. A node has the tasks as they were when its round began: the side worktree of a task reopened during the round (15 minutes at most) can still be closed, with its work kept as in rule 6.
   Test: `a task opened again while the sweep runs keeps its side directory`
   A worktree with an open task's worktree inside it stays. One with any other worktree or git repository inside it stays too, and is reported, because a close keeps nothing of what is inside. The search covers what git does not track, without `node_modules`; past `NESTED_DIRS` directories the worktree stays and is reported.
   Test: `a worktree with another worktree or repository inside it stays`
   It runs every hour, and on a machine whose disk reached 80%. A worktree no task holds is removed when nothing changed in it for 24 hours and no process of the same user works in it, which is read right before the removal. A process of another user is not seen. The close is the one of rule 6. Only a `company-*` branch with no commits of its own is deleted. Without a readable `/proc` nothing is removed, because who works where is not known.
   Tests, in `leftovers-gc.test.ts`: `orphans: an old worktree no task holds is preserved and removed; fresh, in use, a task's and not-a-worktree stay; the owner hears once`, `a worktree whose directory went away is pruned from git; no /proc means nothing is removed`, `an edit deep inside, never committed, or to an ignored file is activity: the worktree stays (review of #498)`
   What it does not remove, it reports to whoever holds the `leftovers-gc` automation, and again only when the list grows.
   A worktree of a repository inside the checkout goes through that repository, and only when it carries the number of a task that ended.
   Test: `leftovers-gc closes a worktree of a repository inside the checkout through that repository, only when its task is done`
   The same rule (`sweepWorktrees`) runs on every node that is not `portable`, also one with a user of its own (`ownLogin`). What a close keeps stays in the repository there. A node that hangs or fails holds up no other, nor the cleaning of its own disk. A round there starts nothing new after 8 minutes, and the next one starts where it stopped. Three failed rounds in a row, one without a usable `/proc` included, are one message to the automation's owner.
   Tests: `leftovers-gc runs the same rule on every node that is not portable; one that hangs or fails holds up nobody`, `a sweep past its time limit starts nothing new, and the next one starts where it stopped`, `a node whose sweep fails hour after hour: its owner hears once, at the third in a row`, and in `disk-watch.test.ts`: `a node whose leftovers' sweep hangs is cleaned all the same`

## Closing

6. A close keeps work first. Uncommitted and untracked files, and commits on a detached `HEAD` that no branch holds, go to `refs/company/preserved/<name>`. Only then does `git worktree remove` run, without `--force`. Ignored files are not kept, and are listed in the result.
   Test: `a close preserves uncommitted work in refs/company/preserved before it removes`
   A preserved ref that is already there is never overwritten: it becomes a parent of the new commit. A close that was cut off midway is finished by the next one.
   Tests, in `workspace.test.ts`: `close(): an existing ref is kept as a parent; a detached HEAD is kept even when the dirty tree matches it`, `close() finishes a worktree whose remove was cut off midway (.git gone, the record still there)`, `close() after a cut-off close keeps the preserved ref it had already written`
7. A directory that is not a linked worktree is never reset, cleaned or removed. It is marked (`task.worktree_not_linked`), the task lets go of the path, and hq does not try again. Here `leftovers-gc` reports it. On a node the area's owner also gets one message, since a node that is down or portable is not swept.
   Test: `a directory that is not a linked worktree is marked, never removed, and not tried again`
   A linked worktree of any other repository is somebody's, so it is neither reported nor touched (`linkedWorktreeRepo`). A directory named after a task that ended less than an hour ago is not reported, because its close may still run.
   Test: `leftovers reports a directory only when it is a worktree of no repository, and not while its task's close may still run`
8. A failed close of a `done` task is tried `CLOSE_TRIES` (6) times in all, with a wait that doubles from 10 minutes. Then the area's owner hears once, with the error, and hq stops trying.
   Test: `a close that keeps failing is tried CLOSE_TRIES times with a growing wait, then its owner hears once`
   On a node, a close that throws counts the same way, for example when the node does not answer.
   Test: `on a node: a close refused as not linked is marked once and told to the owner; a close that throws counts toward the limit`

## Starts and moves

9. There is one restore at a time per task: a message, a start and the hourly look wait for the same one. A restore, and any look on a node, runs in the background. The message waits for it and is then delivered again. A look that could not tell is used for 2 minutes, so a node that does not answer causes no loop.
   Tests: `two looks at once bring a worktree back once: the second waits for the first`, `on a node: a spawn waits for the look there, and an older workspace-cli (true) passes; nothing lost goes to no-one`, `a missing worktree under a charter that does not read: a message to its worker does not look again and again`
   An account switch is different: it waits for the look before it stops the running shift ([accounts](accounts.md), rule 14).
10. A task's worktree and its shift are on the same machine. A task does not move while its worktree is being made or checked (`preparing`): `fallbackLocal` and `moveLocal` leave it. If it moved anyway, the new path is not recorded, that worktree is closed where it was made (`task.worktree_dropped`), and nothing spawns there. A launch that fails on the node after that still moves the task here.
    Tests: `a task's worktree and its shift are on the same machine: no move mid-start, and a worktree made where the task left is closed, not recorded`, and in `nodes.test.ts`: `a launch that fails there (after its worktree was made) still moves the task here`

## Disk space

11. A task's `$TMPDIR` (`/tmp/t<N>`) is removed as its worktree closes, on the machine the task ran on.
    - Only when shift-host made it for this task. The mark is the file `.hive-code-task`, which names the worktree. Any tool can use the name `/tmp/t<N>`, so the name alone proves nothing.
    - Only a directory, never a symlink, and only when no process, mount or running container holds it. Otherwise it stays, and `task.tmp_kept` says why.
    - Always in a child process with a timeout (`scripts/task-tmp-clean.mjs`), so a scan or a large delete never blocks hq.

    Test: `a closed task's /tmp/t<N> goes with its worktree, on its machine; one a process holds stays and is named with its holder`

    Where `diskClean` is `machine`, `scripts/disk-clean.mjs` is the safety net. It goes by the name, without the mark, 24 hours after the task closed, or 2 hours when the disk is at `PRESSED_AT` (80%) or more.
12. Inside a worktree, also an open task's, the disk cleaning (only where `diskClean` is `machine`) removes only intermediate files of Flutter builds (`trimFlutterBuilds`, the list `FLUTTER_BUILD`). They must be ignored by git, unchanged for 3 days and held by no process. Build outputs stay, and the next build writes the rest again.
    Test, in `scripts/disk-clean.test.mjs`: `Flutter build: תיקיות ביניים שלא השתנו 3 ימים נמחקות, גם ב-worktree; outputs, חדש, מוחזק, לא ב-gitignore וסימלינק נשארים`

## A new worktree

13. A new worktree starts from `origin/<default branch>`, just fetched, never from a local branch that may be weeks behind. If the fetch fails 3 times, the task waits and tries again. Only a checkout with no `origin` starts from its local branch.
    Tests, in `workspace.test.ts`: `Workspaces.create: several at once all start from origin/main; a fetch that keeps failing throws, never the stale local main`, `scheduler: a base that cannot be fetched → the task waits and retries (no needs-decision), recorded, no shift`

A fault that comes back in this area (`task.worktree_close_failed`, `task.worktree_missing`, `task.tmp_remove_failed`, or a message that failed with `worktree_missing`) reaches the area's owner through `error-watch.ts` (`OWNER_DOCS`).

## The area's files

Whole files:

- `packages/hq/src/`: `workspace.ts`, `workspace-cli.ts`, `leftovers-gc.ts`
- `packages/hq/test/`: `workspace.test.ts`, `leftovers-gc.test.ts`, `invariants-worktrees.test.ts`

Parts of shared files:

- `packages/hq/src/scheduler.ts`: making, checking and closing a task's worktree, and the moves of rule 10.
- `packages/hq/src/nodes.ts`: `RemoteWorkspaces`.
- `packages/hq/src/shifts.ts`: `taskCwd` and `checkTaskCwd`, the directory of a shift before it spawns.
- `packages/shift-host/src/tmp-dir.ts`, `scripts/task-tmp-clean.mjs`, and `cleanTaskTmp` and `trimFlutterBuilds` in `scripts/disk-clean.mjs`.
- Any code that deletes a directory under a checkout's `worktree_dir`.
