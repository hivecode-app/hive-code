# Install

Hive Code runs on a Linux server you own, as your regular user, with your Claude subscription. Nothing outside your server gets access to it.

## Requirements

- **A Linux server:** Ubuntu or Debian with systemd, x86_64 or arm64. At least 16 GB of memory (about six workers at once; more memory runs more) and about 40 GB of free disk.
- **A regular user with sudo.** The installer itself runs without sudo. When it needs something that does (for example `loginctl enable-linger`), it stops and prints the command. Run it, then run the installer again.
- **On the server:** `git`, `curl` and `tar`. If Node 22.18 or newer or the GitHub CLI `gh` is missing, the installer puts a pinned version of each in your user directory, checked against its SHA-256. `ffmpeg`, `pdftoppm` and `tesseract` are optional: without them workers cannot read voice notes, PDFs or text in images.
- **A Claude Pro or Max subscription.** The installer signs in to it once, in your browser.
- **A GitHub account.** The installer signs `gh` in with a one-time code you enter at `github.com/login/device`. Workers open pull requests with it.
- **A way for your phone to reach the server,** one of:
  1. **Tailscale Funnel** (the default when you have no domain): a free Tailscale account, Tailscale on the server, and MagicDNS and HTTPS turned on in your tailnet. You get a stable `https://<server>.<tailnet>.ts.net` address.
  2. **Cloudflare Tunnel:** a domain managed by Cloudflare and a tunnel token. The tunnel needs two public hostnames, both to `HTTP` `127.0.0.1:7480`: your address, and one for documents (below).
  3. **Your own domain** pointing at the server, with ports 80 and 443 open. It needs two DNS records to the server: your address, and one for documents (below). Caddy gets a certificate for each.

  Documents that workers show you (`show`) always open on an origin of their own, which holds none of the app's data and answers only signed document links:

  | Address | The app | Documents |
  |---|---|---|
  | Funnel | `https://<server>.<tailnet>.ts.net` | the same name on port 8443 |
  | Tunnel, a name in your zone | `https://hq.example.com` | `https://art-hq.example.com` |
  | Tunnel, the zone itself | `https://example.com` | `https://art.example.com` |
  | Your own domain | `https://hq.example.com` | `https://art.hq.example.com` |

  With a tunnel, `app.example.com` gets `art.example.com`. The tunnel's name is a sibling because Cloudflare's free certificate covers only one level under your zone.
- **A phone:** Android has an app. On iPhone, use the browser.

## Run the installer

```sh
curl -fsSL https://raw.githubusercontent.com/hivecode-app/hive-code/main/scripts/install.sh | bash
```

Pass options after `bash -s --`, for example `| bash -s -- --address funnel`. `--help` lists all of them.

To read the plan first without changing anything:

```sh
curl -fsSL https://raw.githubusercontent.com/hivecode-app/hive-code/main/scripts/install.sh | bash -s -- --dry-run
```

The installer prints each of its eight steps as it goes. Its output is in Hebrew today; only the consent text in step 2 comes in English (the default) or Hebrew (`--language he`). An English version of the rest is planned. `--dry-run` prints the plan in English.

1. **Requirements.** If something is missing it says what, and stops.
2. **Full access and responsibility.** Workers run with full permissions on the server: they can delete files, run commands, deploy and work in your repositories. You type a confirmation to continue.
3. **Engine.** Hive Code is installed under `~/.local/share/agent-company`, from the latest release, checked against its `SHA256SUMS`.
4. **Claude Code and GitHub.** Claude Code is installed at the version this release is tested with, and you sign in: a link opens, you sign in in the browser and paste the code back. A one-minute check follows. A `claude` you already have is left as it is. Then `gh` signs in to GitHub with a one-time code, unless it already is.
5. **Company.** Your company is created in `~/company` as a local git repository.
6. **Public address.** You choose Funnel, Tunnel or your own domain. The installer works out the address for documents and names the DNS record or public hostname it needs.
7. **`hq` and the browser.** The workers' browser is installed too: Chromium, Playwright MCP and browser-memory, which keeps what workers learn about each site and the sign-ins you give them. It runs headless on the server, reachable only from the server itself. If Chromium is missing system libraries, the installer stops and prints one `sudo` command that installs them. Everything runs as systemd user services, with a daily backup and disk cleanup, so it keeps running after you log out and after a reboot. With Funnel, the installer turns on two Funnel ports: 443 for the app, and 8443 for documents (only signed document links answer there). It may print a link to approve Funnel in your tailnet: open it, approve, and run the installer again. An installation from before port 8443 gets it when you run the installer again. At the end of this step it prints a QR code to pair your phone.
8. **Check from outside.** The installer checks that the address answers, and that the documents' address does. If only the documents' address is missing, the installation still completes, and the installer says what to add. An installation from before documents had an address with a tunnel or a domain gets it this way: update with `company update`, run the installer again, and add the record or hostname it names.

If it stops halfway, fix what it reported and run the same command again. It continues from what is already installed.

Workers run with full permissions, except for [a few commands](#what-workers-cannot-run) that are always refused.

## What workers cannot run

The same in every installation and on every agent engine. The check runs before the command starts, and the refusal tells the worker what was blocked and what to do instead. Workers' instructions do not repeat this list.

1. **Deleting the system or a home:** a recursive delete of `/`, a home directory or a system directory (`rm -rf /`, `~`, `/etc`).
2. **Formatting a filesystem:** `mkfs*`.
3. **Writing directly to a disk:** `dd of=/dev/sd*`, or a redirect to it.
4. **A fork bomb.**
5. **Shutting down or rebooting the server:** `shutdown`, `reboot`, `poweroff`, `halt`. It stops `hq` and every running shift.
6. **Deleting a git branch by force, or removing a git worktree:** `git branch -D`, `git worktree remove`. Another worker may be in it. `hq` cleans up when a task closes, and `git branch -d` works.
7. **Pushing directly to the main branch:** `git push origin main`. Code gets there through a pull request. Pushing another branch and `gh pr merge` work.

It is a guard against mistakes, not a sandbox: a script file is not read. The code is `packages/hooks/src/authority.ts`. Two more checks run at the same point: no edits in the [main checkouts](architecture.md#the-company-repository), and no merge without an approving review and green CI.

## Pair your phone

- **The QR code** in the terminal carries a pairing code that is valid for 10 minutes. Scan it with your phone's camera.
- **On Android,** if the app is not installed yet, download it from `https://<your address>/agent-company.apk`. It does not come from Google Play, so Android asks you to allow installs from this source. Then scan again. You can also choose to continue in the browser.
- **On iPhone,** continue in the browser.

If the code expires before you scan it, get a new one:

```sh
company pair
```

Then continue with [getting started](getting-started.md).

## Everyday commands

| Command | What it does |
|---|---|
| `company status` | Shows whether the local server is up, and how far the company setup in the app has gone |
| `company pair` | A new pairing code and QR, to connect another device |
| `company update` | Installs a newer release, checks it, restarts safely and rolls back if the check fails |
| `company doctor` | Writes one file with everything support needs (below) |
| `company check` | Checks your company's files (`~/company`) for mistakes |
| `company sync` | Brings `~/company` to the latest merged version now, or says what is in the way. The server also does this by itself after a merge |

If `company` is not found, open a new terminal or run `~/.local/bin/company`.

## Live dictation (optional)

With live dictation the words appear in the message field while you speak, and you edit them before you send. It is off until you turn it on.

**Read this first.** It uses the speech service behind Claude's own voice input. That service has no public documentation and no promise of support: it can change, stop working or refuse at any time. `hq` connects to it with the login of a Claude account on your server, so there is a risk to that account, up to a restriction by Anthropic. Use only your own account, and only if you accept that risk.

To turn it on, add the name of one of your accounts to `~/.local/state/agent-company/hq.config.json`, beside what is already there, and restart `hq`. (If you deploy with `scripts/deploy.sh`, put it in your company's `company/hq.config.json` instead: the deploy overwrites the other file.)

```json
"dictate": { "live": { "account": "claude" } }
```

`claude` is the account the installer signed in, unless you listed your own under `accounts`.

```sh
systemctl --user restart agent-company-hq
```

- **The audio** goes from the app to `hq` and from there to Anthropic. The account's login never leaves the server.
- **The language** is your company's `owner_language`.
- **A long dictation** goes on as long as you speak: every 13 minutes or so the app starts a new connection, without stopping the microphone. When a connection drops, the words stay, the recording goes on, and the app connects again and sends the sound from its start, at most five connections to the speech service per 13 minutes.
- **After 60 seconds with no new words** the microphone turns off by itself, as in [Claude Code](https://code.claude.com/docs/en/voice-dictation), and a line above the message field says so. The words stay in the field, nothing is sent, and tapping the microphone goes on from the cursor. Time without a connection does not count, and every new connection starts the count again. Without live dictation there are no words to count, and the recording goes on until you stop it.
- **When it fails for good,** the app sends the saved recording to your own `dictate-server` (`dictate.url`), as without live dictation. Without a `dictate-server`, or when that fails too, the text that already appeared stays in the message field, and a message above it says which part of the recording is missing and why. A failure the service reported shows at once. When the service goes quiet, or nothing answers, the app opens one more connection after you stop and sends the sound again, and only then says so.
- **A recording that failed** is kept on the device for a while. **Try again**, in that message, sends it once more. The message goes away by itself after 5 seconds, or at once when you swipe it, start a new recording or send a message, and it is not shown again. (With a screen reader it stays 30 seconds; Android's "Time to take action" setting, when it is set, decides instead.) After three taps that failed, or at the first failure 24 hours or more after it was recorded, the recording is deleted. The message says so, unless the failure was already shown and you left it. A recording that an earlier run of the app left, and one that is over 24 hours old, gets one try by itself when the app or a conversation opens.
- **When another try cannot help,** the message gives the reason without **Try again**: the service refused, the device is signed out, or live dictation is off and there is no `dictate-server`. When the device was signed out or there was no service, the recording is tried again each time the app starts or signs in, until it goes through or the 24 hours pass.
- **When no speech is heard,** the app says so. Without a `dictate-server` to check the recording, it is not kept. When the microphone turned off by itself, the speech service's answer is enough: the recording is dropped, with no other message.
- **It works only while Claude Code keeps that account signed in.** `hq` reads the login and never renews it. With an expired login, dictation goes on through the recording if you have a `dictate-server`, with no message about it.
- **When the service refuses a valid login,** live dictation turns itself off and the manager is told. There are no repeated attempts.
- **An update checks it.** `company update` opens live dictation once, with no audio, and goes back to the previous version if it does not open: for example when the account name is wrong or the account is not signed in. An expired login is only skipped. To update anyway, turn off its switch first.
- **To turn it off** without a restart, turn off the live dictation switch (`dictation-live`) on the app's Automations screen.

## When something does not work

```sh
company doctor
```

It writes `company-doctor-<date>.txt` in the current directory, with versions, service status, the address, whether the documents' address answers, recent logs and an install check. Conversations are not included, and it masks the secrets it recognizes, but it cannot recognize every secret. The file is not sent anywhere. Read it before you share it.

## Backups

Every day the installer's timer saves a snapshot under `~/.local/state/agent-company/daily-backups/`: the database (`hq.db`), your company as a git bundle (`company.bundle`) and an archive of it (`company.tar.gz`).

The backup is **on the same disk**. It does not protect you from losing the disk or the machine, and it can contain secrets. Copy it to protected storage if you want an off-machine copy. To restore, clone the bundle and extract the archive into the clone, then open the database and check its integrity before you replace a stopped installation. Do not copy a live SQLite file without its WAL.

A second timer cleans up only incomplete backups left by processes that died. It does not touch Docker, `/tmp` or your journal.

## Uninstall

1. Stop `hq` first, so it does not start new shifts: `systemctl --user disable --now agent-company-hq.service`.
2. Stop the workers' sessions: for each shift that `systemctl --user list-units --all 'company-shift@*'` lists, run `systemctl --user disable --now <name>`.
3. Stop and disable the rest: `systemctl --user list-unit-files 'agent-company*'` lists the services and timers, and for each one run `systemctl --user disable --now <name>`.
4. Remove the unit files from `~/.config/systemd/user/`: the `agent-company*` files, `app-shifts.slice` and `company-shift@.service`. Then run `systemctl --user daemon-reload`.
5. Remove `~/.local/share/agent-company`, `~/.local/state/agent-company`, `~/.config/agent-company` and the links `~/.local/bin/company` and `~/.local/bin/company-run`.
6. If you used Tailscale Funnel, turn it off with `tailscale funnel reset`.

Your company in `~/company` is a regular git repository: keep it or delete it.
