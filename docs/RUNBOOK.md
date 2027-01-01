# Runbook

What to do when something on the server needs a hand: what runs, how to look at it, and how to recover. Installing and updating a server are in [install.md](install.md) and [releasing.md](releasing.md), and deploying from a checkout is in [deploy/README.md](../deploy/README.md).

The commands run from the engine's directory: `~/.local/share/agent-company/engine/current` on a server set up with `install.sh`, or the checkout that `scripts/deploy.sh` deploys.

## What runs

Everything is a `systemd --user` unit. The main ones:

| Unit | What it is |
|---|---|
| `agent-company-hq.service` | `hq`: the API, the database, the scheduler. Comes back by itself after a crash |
| `company-shift@<shift>.service` | One worker's session. Each is its own unit, so restarting `hq` stops none of them: `hq` connects to them again |
| `app-shifts.slice` | All the sessions together, with one memory ceiling |
| `agent-company-disk-clean.timer` | The daily cleaning |
| `agent-company-backup.timer`, `agent-company-web.service`, `agent-company-tunnel.service`, `agent-company-chrome.service`, `agent-company-playwright.service` | Only on a server set up with `install.sh`: the daily snapshot, the web server, the tunnel (when that is the address), and the workers' browser |
| `agent-company-drift.timer`, `agent-company-offsite-backup.timer` | Only on a server deployed from a checkout: the nightly drift check, and the copy of the backups to another machine |

The state is in `~/.local/state/agent-company/`: `hq.db`, `hq.config.json`, `uploads/`, `backups/`, and a directory for each session in `shifts/`.

## Looking around

```sh
systemctl --user status agent-company-hq
journalctl --user -u agent-company-hq -n 100
systemctl --user list-units 'company-shift@*'
journalctl --user -u company-shift@<shift> -f
sqlite3 "file:$HOME/.local/state/agent-company/hq.db?mode=ro"     # read only, safe while hq runs

T=$(node packages/hq/src/main.ts token)
curl -s 127.0.0.1:7420/health
curl -s -H "Authorization: Bearer $T" 127.0.0.1:7420/api/shifts
```

The token is the administrator's: keep it out of logs and messages. When a copy of the database is really needed, use `company db-copy` from a worker's session: it goes to `db-copies/` and is removed when the worker's task closes.

On a server deployed from a checkout, `scripts/drift-check.sh` says how production differs from `origin/main`, and `node scripts/verify-prod.mjs` checks it end to end. The fix for drift is always a deploy from the repository (`scripts/deploy.sh`), never an edit on the server.

## Changing the Claude Code version

Sessions run a version the engine pins (`PINNED_VERSION` in `packages/adapter/src/binary.ts`), installed in `~/.local/share/agent-company/claude/<version>/`. `claude/current` points at the live one. They do not use the `claude` on your `PATH`, and it is not changed. A `claude` that a worker runs from its Bash does use it, when there is one ([accounts](invariants/accounts.md), rule 18).

`company update` moves to the version that the new release pins, by itself. To move by hand on a server deployed from a checkout:

```sh
scripts/install-claude.sh <version>              # installs only
scripts/install-claude.sh <version> --activate   # runs the canary on it, and only then moves `current`
```

Then change the pin in a pull request. To go back, run the second command with the previous version.

**The update is over only when no live session is on the older version.** A session keeps the version it started with until its next start. `GET /api/shifts` lists the ones that are behind in `cli.old`, and the ones that did not say yet in `cli.unknown`. `scripts/verify-prod.mjs` prints the same line.

## A model switched by itself

When a model's safeguards stop a request, Claude Code may go on with it on another model, or stop there. With the `model-switch` automation on, `hq` tells the manager who, which task, and from which model to which. It labels the task `lower-model:<model>` and brings the worker back to its own model at its next start. The code and its rules: `packages/hq/src/model-switch.ts`.

## A worker reached its memory limit

A session starts with `MemoryHigh=4G`: over it the kernel slows the session down and does not stop it. `hq` raises the limit while the server has memory to spare. A session that stays slowed for a minute gets a message, and two minutes later `hq` stops the heaviest command in it, not the session. All the sessions together are slowed over 65% of the machine's memory. At 80% the kernel kills processes among them, never `hq`.

- To see it: the events `memory_limit.throttled`, `memory_limit.held` and `memory_limit.stopped` in the `events` table, and `systemctl --user show -p MemoryCurrent,MemoryHigh company-shift@<shift>`.
- What to do: run a heavy command under a place kept for it (`reserve`, then `company-run --lease <lease> -- <command>`). It gets a memory ceiling of its own, outside the session.

The rules: [invariants/resources.md](invariants/resources.md).

## hq is frozen or slow

- **What blocked it.** Every freeze of a second or more is an `hq.event_loop_stall` event, with how long it was (`ms`) and what ran around it (`ran`):

  ```sh
  sqlite3 "file:$HOME/.local/state/agent-company/hq.db?mode=ro" \
    "SELECT datetime(ts/1000,'unixepoch'), data FROM events WHERE type='hq.event_loop_stall' ORDER BY ts DESC LIMIT 10"
  ```

- **A full freeze.** After 45 seconds of silence `hq` ends its own process, systemd starts it again, and the owner gets an item that names what it was doing (the `freeze-watch` automation).
- **By hand:** `systemctl --user restart agent-company-hq`. The sessions go on.

## The disk is filling up

- **The cleaning** is `scripts/disk-clean.mjs`. The daily timer runs it, and the `disk-watch` automation runs it when a disk passes 80%, on this machine and on the nodes.
- **What it may remove** is `diskClean` in `hq.config.json`. The default, `company`, removes only daily snapshots that were cut in the middle, so it does not free a disk that fills up. `machine` is for a server the company has to itself: it cleans Docker's build cache, unused images and unused anonymous volumes, containers of closed tasks, very large logs of running containers, the user's journal, the `/tmp` of closed tasks, old entries in `/tmp`, and build caches. It never removes a named Docker volume or the `/tmp` of an open task. On a server set up with `install.sh`, the daily timer stays at `company` also with `machine`, and only the cleaning at 80% follows the setting.
- **See before you clean:** `node scripts/disk-clean.mjs --dry-run --volumes` shows the steps of a `machine` cleaning. For Docker's caches, images and logs, npm and the journal it says only `dry-run`, with no list. Without `--dry-run` the same command cleans, whatever `diskClean` says, and without `--volumes` the Docker volumes stay.
- **The alert.** When the disk is still at 92% after the cleaning, the owner gets an urgent item with the biggest consumers, and the automation's owner gets a message. Start with `df -h /`, `docker system df` and `du -sh /tmp ~/.local/state`. Look inside a named volume before you delete it.

## Backups of hq.db

- **Every hour** `hq` takes a consistent snapshot, compresses it and saves it as `backups/hq-<stamp>.db.zst`. It keeps the newest 5, and the newest of each of the last 7 days that have one (`backups.hourly` and `backups.daily` in `hq.config.json`). `company update` adds a backup of its own before it starts.
- **Now:** `node packages/hq/src/main.ts backup`.
- **Apply the retention now:** `node packages/hq/src/main.ts backup-prune`. It deletes the backups outside the policy.
- **Check a backup without touching hq:** `node packages/hq/src/main.ts restore <backup> <new-file>`. It unpacks to a new file, checks its integrity and counts the messages in it. It does not open the live database.

The installer's daily snapshot, which also has the company's own files, is in [install.md](install.md#backups).

### Restore

```sh
ls -lt ~/.local/state/agent-company/backups | head
scripts/hq-restore.sh ~/.local/state/agent-company/backups/hq-<stamp>.db.zst
```

The script unpacks and checks the backup before it touches anything. Then it stops `hq`, moves the current `hq.db` aside to `hq.db.before-restore-<stamp>`, puts the restored one in place, starts `hq` and waits until it answers. The sessions keep running. What happened after the backup is not in the restored database, but it stays in the file that was moved aside.
If `hq` does not start, go back. Move the restored database aside **with its `-wal` and `-shm`** before the old one returns: a `-wal` of one database next to another can damage it.

```sh
S=~/.local/state/agent-company; stamp=<stamp>   # of hq.db.before-restore-<stamp>
if [ ! -e "$S/hq.db.before-restore-$stamp" ]; then echo "no such file: check the stamp"
else
  systemctl --user stop agent-company-hq
  for s in '' -wal -shm; do [ -e "$S/hq.db$s" ] && mv "$S/hq.db$s" "$S/hq.db.failed-$stamp$s"; done
  for s in '' -wal -shm; do [ -e "$S/hq.db.before-restore-$stamp$s" ] && mv "$S/hq.db.before-restore-$stamp$s" "$S/hq.db$s"; done
  systemctl --user start agent-company-hq
fi
```

## A copy on another machine

The backups above are on the same disk as the database. On a server deployed from a checkout, `scripts/offsite-backup.mjs` copies them every night to another machine over ssh. It runs only when `hq.config.json` has `offsite`:

```json
"offsite": { "ssh": "backup@backup.example.com", "dir": "hq-backup", "identityFile": "~/.ssh/backup_ed25519" }
```

`keepDbs` (7), `bwlimit` (`8M`) and `reserveGb` (10) are optional. On the other machine:

- `db/` has the newest finished backups.
- `uploads/` only grows: what is deleted here stays there.
- `db/last-success` is touched only when everything worked and the backup is less than a day old. That is the file to monitor.

If the copy would leave less than `reserveGb` free there, nothing is copied. By hand: `systemctl --user start agent-company-offsite-backup`, and the output is in its journal.

**Not in this copy:** the code, the company's files and the memory (they are in git), `artifacts/`, and the keys and logins. After a restore on a new machine you sign in to the accounts and pair the devices again.

### When the server is gone

Use the same user name and the same home directory on the new machine, because the database stores full paths to the uploads. Do this **before the first start of `hq`**: when it starts, it deletes files in `uploads/` that the database does not know.

```sh
rsync -a <ssh>:<dir>/ ~/restored/        # ssh and dir from `offsite`
db=$(ls ~/restored/db/hq-*.db.zst | tail -1)
zstd -d "$db" -o ~/restored/hq.db
sqlite3 ~/restored/hq.db 'PRAGMA integrity_check; SELECT count(*) FROM messages'
S=~/.local/state/agent-company; mkdir -p -m 700 "$S"
if [ -e "$S/hq.db" ] || [ -e "$S/uploads" ]; then echo "there is data here already: stop and look"
else cp ~/restored/hq.db "$S/hq.db" && cp -a ~/restored/uploads "$S/uploads"; fi
```

Then set up `hq` as usual. The ssh key that reached the backup machine was on the lost server, so add a new one there first.
