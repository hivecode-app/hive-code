# Deploy

This is for a server that runs from a checkout. A server set up with `install.sh` gets its releases, with the Android app, from GitHub Actions: [docs/releasing.md](../docs/releasing.md).

**There is one way to deploy, and it is `scripts/deploy.sh`.** Nothing is edited by hand on the server: not `/etc/caddy`, not systemd units, and not `/var/www/hq-app`. Every change goes in through a PR, and after the merge you run:

```bash
cd ~/projects/agent-company
scripts/deploy.sh all          # or hq | app | caddy
scripts/deploy.sh hq --sha <sha>   # only up to a given commit on main (or DEPLOY_SHA=<sha>)
```

The runbook: [docs/RUNBOOK.md](../docs/RUNBOOK.md).

## What the script does

1. **Preflight.** Runs only from `~/projects/agent-company` (hq runs from there), on a clean `main`. When `company/hq.config.json` has an `engineRepo` (`owner/name`), the checkout's `origin` must be that repository on GitHub (https or ssh), or the deploy stops before the fetch; `node-install.sh` checks the same here and on the other server. Without `engineRepo` nothing is checked. If `origin/main` is ahead, it fast-forwards. With `--sha` it fast-forwards only up to that commit, which must be on `origin/main` and after what is already in production, and prints the range that goes in (`git log prev..sha`) so it can be checked against the GOs. If the branch diverged or there are local changes, it stops. The first deploy must be `all`, because that is the one that converts the main Caddyfile. `npm ci` runs only when `package-lock.json` changed, so as not to replace `node_modules` under a running hq.
2. **Checks.** `npm ci`, contract, `test:deploy`, typecheck and `npm test`. For `app` and `all` also `flutter analyze` and `flutter test`.
3. **Deploy** of the target:
   - **`hq`:** writes `~/.config/agent-company/hq.env` (mode 600) from the `.env` of dictate-server. Links `agent-company-hq`, `agent-company-drift`, `agent-company-disk-clean` and `agent-company-offsite-backup` (service and timer; the timer of the last one is enabled only when `hq.config.json` has `offsite`) into `~/.config/systemd/user`, and removes the old `actions-runner-company` if it is still there (company-ci moved to ci-host, `deploy/ci-host/`). After `daemon-reload` it runs the company's local steps, if any (below; they run their own `daemon-reload` if they add units). Then it restarts hq. At the end it checks that `/health` is back, and that every `company-shift@` unit that ran before the restart is still running.
   - **`app`:** builds web at the root and an APK (arm64, with no server address: the app learns it from the pairing link or the sign-in screen). The owner's `applicationId` and `google-services.json` come from `<COMPANY_HOME>/company/local/android/` when that folder exists (otherwise `app.hivecode` without FCM). It checks the size, the release signature (against the `android:apk-key-hash` in `auth.origins` of the company's hq.config.json) and that the applicationId is the one of the APK already live, then writes a release to `/var/www/hq-app/releases/<sha>/` (web and `agent-company.apk`; hq serves `assetlinks.json`). The switch is an atomic `current` symlink. The current release, the previous one and the last three are kept. `buildNumberOffset=<number>` in its `android.properties` is added to the build number: a phone whose app was built from a repository with more commits needs it, because Android installs only a higher number. Never lower it. A build from `scripts/release.sh` does not have it, so a phone with an offset is not offered one.
   - **`caddy`:** installs `deploy/caddy/agent-company.caddy` to `/etc/caddy/sites/agent-company.caddy`. In the main Caddyfile it makes sure there is exactly one `import sites/*.caddy` line and no company block (`scripts/caddy-main.mjs`). Blocks of other sites (desk, dictate, calltr, k8s) stay as they are. The config is checked with `caddy validate` before install, then `reload`.
4. **End-to-end verification** (`scripts/verify-prod.mjs`), from outside, like a phone:
   - `/health` answers.
   - Without a token, `/api/board`, the WS and dictation are blocked.
   - A pairing code becomes a device token. With it `/api/board` answers 200, the WS opens, and dictation goes through hq. When `dictate.live.account` is set, its switch is on and the account's login is not over, the live dictation WS opens too (closed at once, no audio sent). At the end the test device is revoked, and its token is blocked.
   - The app loads at the root, assetlinks is served, and the APK downloads, at a reasonable size and signed with a key hq knows.
   - `tab.hq` reaches hq's tab handoff (`127.0.0.1:7422`), and only `/h/` and `/ws/`.
5. **Rollback.** Any failure reverts what this run changed: Caddy from the copy in `~/.local/state/agent-company/deploy/caddy-prev/`, the app to the previous release, and the checkout to the previous commit, with an hq restart. The exit code is non-zero. For `hq` and `all`, the version it goes back to is the last one hq was deployed and checked on (`~/.local/state/agent-company/deploy/hq.sha`), also when the checkout stood on another commit, and the summary says so. A stop in the middle (TERM, as `systemctl --user stop` on the deploy's scope sends, or Ctrl-C when it runs in the foreground with no scope) also rolls back, and gives back the place the checks held. It has 5 minutes for that before the KILL.
6. **A summary in Hebrew** at the end of the output, also saved to `~/.local/state/agent-company/deploy/last-summary.txt`.

## hq: what to know

- **State:** `~/.local/state/agent-company/` (`hq.db` WAL, `api-token`, `vapid.json`, `hq.sock`, `backups/`, `shifts/`). All mode 600.
- **`hq.sock`:** the ingest of mcp-company and the hooks (`/v1/ops`, `/v1/recall`, per `packages/shared/src/company-api.ts`). No token: the permission is the file's permission.
- **Shifts:** every shift is an instance of `packages/shift-host/systemd/company-shift@.service`. hq links the template into `~/.config/systemd/user` on first start, writes `shifts/<shift>/host-args.json` (with `shift` and `shift-no` from the store), and runs `enable --now`. A shift started with enable comes back after a reboot. When a shift ends, hq runs `disable --now` on it.
- **API token:** `node packages/hq/src/main.ts token`.
- **Manual backup:** `node packages/hq/src/main.ts backup`. hq also backs up every hour on its own. What it keeps, and how to restore: [docs/RUNBOOK.md](../docs/RUNBOOK.md#backups-of-hqdb).
- **Settings:** `~/.local/state/agent-company/hq.config.json` overrides the defaults (port, timers, RSS for the capacity formula, the shift-host launch command). For example `{"healthListen": "0.0.0.0:7421"}` opens another listener that serves only `/health`.
- **The company's values** (domains, the passkey user name, Claude accounts, Telegram, dictate, the work folder, memory import) are not in the code. The defaults in the code are generic, and hq-host's values are in `company/hq.config.json`. `scripts/deploy.sh hq` installs it to `~/.local/state/agent-company/hq.config.json` (600) before the restart, `verify-prod` checks that it is identical, and `drift-check` alerts on a difference. Who the manager is, the monitoring lead, the time zone and the machines: `manager`, `monitoring_lead`, `timezone` and `machines` in `company/org.yaml`. Changing a value: a PR to `company/hq.config.json`, then a deploy. The file is not edited on the server.
- **Tab handoff (B.9):** hq also listens on `127.0.0.1:7422` (`tab.listen` in `hq.config.json`, `null` turns it off) and serves only the phone page there (`/h/<token>`, `/ws/<token>`). The `tab.hq` block in `deploy/caddy/agent-company.caddy` connects `tab.hq.example.com` to it. The CDP of the shared Chrome: `tab.cdpUrl` (default `http://127.0.0.1:9222`). browser-memory's `browser_ask_user` creates a handoff through `hq.sock`.

- **The company's checkout** (`COMPANY_HOME`, when it is a checkout of its own): hq fast-forwards it to its `origin/main` by itself after a merge, and `deploy.sh` does the same in its preflight. A contract change therefore does not wait for a deploy. These still do: `company/hq.config.json`, the local steps below and probe kinds in `company/local/hq-probes`. A rollback of a failed deploy does not hold the company back: hq moves it forward again as soon as it restarts. To hold it back, turn off the switch `company-sync` or revert the change in a PR. By hand: `company sync`. The details, and what stops it: [docs/architecture.md](../docs/architecture.md).

### How many workers run

`hq` decides by free memory and load ([how](../docs/architecture.md)). The numbers it goes by are under `capacity` in `hq.config.json`. What is not there follows the memory and the cores of the machine. A change takes effect when `hq` restarts.

| Setting | What it is | Default |
|---|---|---|
| `reserveMb` | Free memory that no worker and no heavy run is let into | a sixth of the memory |
| `runsMb` | Kept for heavy runs (builds, tests), also while none runs. No worker is let in on it, and those that already run do not grow into it ([how](../docs/architecture.md)) | a third of the memory |
| `burstMb` | Kept for the growth of all the running workers together | a twelfth of the memory |
| `workerMb` | What one more worker takes. Measured on real workers, so it does not follow the machine | 450 |
| `maxLoad` | No new worker while the load average per core is over this | 1.5 |
| `cpuWork` | Cores a worker that just started counts as, until the load shows it | 1 |
| `runsWaitMaxMin` | A new heavy run would wait longer than this: new tasks that are not urgent wait too | 20 |
| `maxSlots` | A stop for a fault that opens workers without end, not a limit for normal use | 8 per core |

For example, 8GB for heavy runs on a 24GB server, and the rest by its size: `{"capacity": {"runsMb": 8192}}`. Keep `runsMb` at no less than half the ceiling of the heaviest class you run (`build` is 8GB), or that run waits until workers leave. An entry in `nodes` takes its own `reserveMb`, `runsMb`, `burstMb`, `maxSlots` and `maxLoad`.

### How many heavy runs at once

Builds and full test runs wait in a queue until the cpus and the memory kept for them have room ([how](../docs/architecture.md)). The numbers are under `heavy` in `hq.config.json`, and a change takes effect when `hq` restarts.

| Setting | What it is | Default |
|---|---|---|
| `cpuPct` | The share of a machine's cpus that all its heavy runs take together | 75 |
| `machines.<name>.cpus` | The same for one machine, in cpus. `local` is the one `hq` runs on, the others are the names in `nodes` | by `cpuPct` |
| `budgetPct` | The share of a machine's memory that all its heavy runs may reach together | 65 |
| `machines.<name>.memMb` | The same for one machine, in MB | by `budgetPct` |
| `classes` | What one run of each kind takes: `build` 4 cpus and 8GB, `test-full` and `test-files` 2 and 3GB, `docker` 2 and 4GB, `smoke` 2 and 2GB. An entry says only what it changes | see `packages/hq/src/heavy.ts` |

For example, 6 cpus for runs, and builds that take 2 instead of 4: `{"heavy": {"machines": {"local": {"cpus": 6}}, "classes": [{"class": "build", "cpu": 2}]}}`. A project sets its own classes in the `heavy:` block of its charter.

## Secrets

- No secrets in git, and none in Caddy. hq checks every token itself.
- **`~/.config/agent-company/hq.env`** (mode 600): today only `DICTATE_TOKEN`, the token hq sends to dictate-server. The script writes it from `~/projects/dictate-server/server/.env`, so the source of truth is dictate-server.
- **hq's token** (`~/.local/state/agent-company/api-token`) and the Android signing key (`~/.local/state/agent-company/android/`) stay on the server.

## Drift check (Noga)

`scripts/drift-check.sh` checks, without changing anything, that production is exactly what `deploy.sh` would build from `origin/main`:

- The checkout is clean and on `origin/main`.
- hq and the app run main's code.
- The Caddy files match.
- The units are linked.
- hq.env has mode 600.
- There are no manual Caddyfile backups of the company, and no leftovers in `/var/www/hq-app`.
- The old secret path has not come back to Caddy, and `app-path` is gone.

`agent-company-drift.timer` runs it every night at 03:40 (server time), with `--report`. Every drift goes into the owner's inbox from Noga. The automation is `noga/drift-check` in `company/org.yaml`, and it can be turned off from the board. The fix for drift is always a deploy from the repo.

## The company's local steps

What belongs to one company's machine and not to the engine lives in the company itself, in `<COMPANY_HOME>/company/local/`:

- **`deploy-hq.sh`:** if it exists, `scripts/deploy.sh hq` runs it after the engine's units and before hq's restart. A failure in it fails the deploy and rolls it back. Its last line goes into the summary.
- **`drift-check.sh`:** if it exists, `scripts/drift-check.sh` runs it. Every line it prints is a drift.

For example: a personal tool that runs on the same machine with its own timer, or a check from another machine. What is in this folder moves with the company (also after the split), not with the engine.

## What loads without a deploy, and what waits for one

After a merge to the company's `main`, hq loads it by itself within a few minutes, with no restart (`packages/hq/src/company-sync.ts`, the switch `company-sync`; `company sync` does it on request):

- **Loads by itself:** `org.yaml`, the charters (`monitoring` too), the dossiers, the skills and the memory. The checkout moves only by fast-forward, and local changes are never overwritten: what is in the way is told to the manager. After it moves, the contract is checked with the checker of the engine that runs. One that fails is not loaded, hq goes on with the previous version, and the manager gets one message.
- **Waits for a deploy of hq:** `company/local/` (the kinds of probes and the machine's steps) and `company/hq.config.json`. The files reach the checkout with the rest, but what runs is the copy the deploy installed in `~/.local/state/agent-company/deploy/company-installed/` (`scripts/lib/company-installed.sh`). hq loads the kinds of probes from it, and `drift-check`, `verify-prod` and `caddy-main.mjs` work against it. A probe whose new entry needs a kind that is not deployed yet goes on running as before, also after a restart, and the head of monitoring gets a message.
- **Which commit the deploy installed:** `~/.local/state/agent-company/deploy/company.sha`.
- **Turning it off:** the switch `company-sync` on the board. Without it the company moves only with a deploy.
