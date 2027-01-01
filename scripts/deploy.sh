#!/usr/bin/env bash
# The one way to put agent-company into production on hq-host (#54). Nothing is edited by hand on
# the server: everything below comes from this repo at origin/main (or a merged commit before it, --sha).
#
#   scripts/deploy.sh hq      hq + its user units, hq.env and hq.config.json, safe restart: live shifts survive
#   scripts/deploy.sh app     the app: web at the appUrl of the company's hq.config.json (COMPANY_HOME), and the APK
#   scripts/deploy.sh caddy   deploy/caddy/agent-company.caddy -> /etc/caddy/sites/, validate, reload
#   scripts/deploy.sh all     hq, app, caddy, in that order
#   scripts/deploy.sh <target> --sha <sha>   (or DEPLOY_SHA=<sha>) up to that merged commit only, not all of
#                             origin/main: the PRs with a GO, without a later one still waiting (scripts/lib/deploy-sha.sh)
#
# Every run: refuses unless it runs from ~/projects/agent-company on a clean main that is (or
# fast-forwards to) origin/main, or the requested sha; runs the checks (contract, typecheck, tests; flutter analyze and
# tests for the app); builds; installs; then verifies production end to end (scripts/verify-prod.mjs).
# Anything that fails, and a stop (TERM, INT), rolls back what this run changed, and the exit code is non-zero. hq goes
# back to the version it really ran (deploy/hq.sha), not to where the checkout happened to stand. The last
# line is a Hebrew summary (also in ~/.local/state/agent-company/deploy/last-summary.txt).
set -Eeuo pipefail

usage() { echo "usage: scripts/deploy.sh hq|app|caddy|all [--sha <sha>]" >&2; exit 2; }
target="${1:-}"
case "$target" in hq | app | caddy | all) ;; *) usage ;; esac
want_sha="${DEPLOY_SHA:-}"
orig_args=("$@")
shift
while (($#)); do
  case "$1" in
    --sha) [[ -n "${2:-}" ]] || usage; want_sha="$2"; shift 2 ;;
    --sha=?*) want_sha="${1#--sha=}"; shift ;;
    *) usage ;;
  esac
done

PROD="$HOME/projects/agent-company"
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
STATE="$HOME/.local/state/agent-company"
DSTATE="$STATE/deploy"
WWW=/var/www/hq-app
# The company (company/, memory/) is at COMPANY_HOME (scripts/company-home.mjs): env, else hq.config.json's companyHome,
# else this checkout. Its own values (domains, names, accounts): <COMPANY_HOME>/company/hq.config.json, read after the preflight.
CHOME=""
HQ_CONFIG_SRC=""
APP_URL=""
API_URL=""
FLUTTER="${FLUTTER:-$HOME/flutter/bin/flutter}"
# task-297: no Gradle or Kotlin daemon outlives the build (a leftover held 8GB for 3 hours on 21/10). The app's
# gradle.properties says so; this says it for a checkout whose properties file is older.
export GRADLE_OPTS="${GRADLE_OPTS:-} -Dorg.gradle.daemon=false -Dorg.gradle.project.kotlin.compiler.execution.strategy=in-process"
APKSIGNER="${APKSIGNER:-/opt/android-sdk/build-tools/36.0.0/apksigner}"
AAPT2="${AAPT2:-/opt/android-sdk/build-tools/36.0.0/aapt2}"
# This machine's own paths (DICTATE_ENV), outside git: ~/.config/agent-company/deploy.env, when there is one.
[[ ! -f "$HOME/.config/agent-company/deploy.env" ]] || . "$HOME/.config/agent-company/deploy.env"
DICTATE_ENV="${DICTATE_ENV:-$HOME/projects/dictate-server/server/.env}"
UNITS="$HOME/.config/systemd/user"
# Hand-made backups of our Caddy blocks from before this script (20/10/2026). Same list in drift-check.sh.
shopt -s nullglob
CADDY_BAKS=(/etc/caddy/Caddyfile.bak-{api-hq,hq-app,hq-app-token,app-root,assetlinks,remove-master-token,night-leftovers,pre-dictate,mockups,tab-hq,bet6,bet7}-* /etc/caddy/Caddyfile.bak-hq-2*)
shopt -u nullglob
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

mkdir -p "$DSTATE"
chmod 700 "$DSTATE"
# Task 2714: the deploy runs in a scope of its own, so stopping the shift (or the command) that started it does not
# SIGKILL it halfway. Here only follows its log and exits with its code. Before the lock: the detached run takes it.
# shellcheck source=lib/deploy-detach.sh
source "$repo/scripts/lib/deploy-detach.sh"
deploy_detach "$repo/scripts/deploy.sh" "${orig_args[@]}"
# A re-exec (deploy_move_or_reexec) inherits fd 9 with the lock held. Reopening it would drop the lock, so it only
# locks again, which on the same open file is a no-op.
if [[ "${DEPLOY_REEXEC:-}" == 1 ]]; then
  flock -n 9 2>/dev/null || { echo "DEPLOY_REEXEC=1 בלי הנעילה שעוברת בירושה (fd 9): ריצה חוזרת באה רק מ-deploy_move_or_reexec." >&2; exit 1; }
else
  exec 9>"$DSTATE/lock"
  flock -w 10 9 || { echo "פריסה אחרת כבר רצה (נעילה ב-$DSTATE/lock)." >&2; exit 1; }
fi

summary=()
say() { summary+=("$1"); echo "• $1"; }
step() { echo; echo "── $1"; }

# What this run changed, for the rollback.
prev_sha=""; sha=""; caddy_stage=""; range_log=""; lease=""; moved_checkout=0; company_prev=""; moved_company=0; lock_changed=1; hq_restarted=0; app_swapped=0; prev_release=""; caddy_changed=0; config_changed=0; company_installed=0; npm_touched=0; fail_rc=1
# From the environment only in a re-exec: fail() reads them.
[[ "${DEPLOY_REEXEC:-}" == 1 ]] || unset DEPLOY_PREV DEPLOY_SHA_TO DEPLOY_MOVED

finish() {
  local rc=$1
  {
    echo
    if ((rc == 0)); then echo "פריסה ($target) של ${sha:0:7} הצליחה."; else echo "פריסה ($target) נכשלה (קוד $rc)."; fi
    for s in "${summary[@]}"; do echo "- $s"; done
    # What this run brought, to check against the GOs (git log prev..sha).
    if [[ -n "$range_log" ]]; then echo "הטווח שנפרס (${prev_sha:0:7}..${sha:0:7}):"; sed 's/^/  /' <<<"$range_log"; fi
  } | tee "$DSTATE/last-summary.txt"
}

rollback() {
  echo
  echo "── חוזר אחורה"
  if ((caddy_changed)); then
    sudo -n install -m644 "$DSTATE/caddy-prev/Caddyfile" /etc/caddy/Caddyfile
    if [[ -f "$DSTATE/caddy-prev/agent-company.caddy" ]]; then
      sudo -n install -m644 "$DSTATE/caddy-prev/agent-company.caddy" /etc/caddy/sites/agent-company.caddy
    else
      sudo -n rm -f /etc/caddy/sites/agent-company.caddy
    fi
    if sudo -n systemctl reload caddy; then say "Caddy חזר להגדרה הקודמת"; else say "Caddy: גם החזרה נכשלה, צריך לבדוק ידנית (journalctl -u caddy)"; fi
  fi
  if ((app_swapped)); then
    if [[ -n "$prev_release" ]]; then
      sudo -n ln -sfn "$prev_release" "$WWW/.current.new" && sudo -n mv -T "$WWW/.current.new" "$WWW/current"
      say "האפליקציה חזרה ל-$(basename "$prev_release")"
    else
      sudo -n rm -f "$WWW/current"
      say "האפליקציה: אין release קודם, current הוסר"
    fi
  fi
  if ((config_changed)); then
    if [[ -f "$DSTATE/hq.config.prev.json" ]]; then
      install -m600 "$DSTATE/hq.config.prev.json" "$STATE/hq.config.json"
      say "hq.config.json חזר לקודם"
    else
      rm -f "$STATE/hq.config.json"
      say "hq.config.json הוסר (לא היה לפני הפריסה)"
    fi
  fi
  if ((company_installed)); then
    if company_uninstall "$DSTATE"; then say "העותק המותקן של company/local חזר לקודם"; else say "העותק המותקן של company/local לא חזר לקודם, צריך לבדוק ידנית ($DSTATE/company-installed)"; fi
  fi
  if ((moved_company)); then
    git -C "$CHOME" update-index -q --refresh || true
    if git -C "$CHOME" reset -q --keep "$company_prev"; then
      say "החברה ב-$CHOME חזרה ל-${company_prev:0:7}"
    else
      say "החברה ב-$CHOME לא חזרה: היא עדיין על $(git -C "$CHOME" rev-parse --short HEAD), צריך לבדוק ידנית (git -C $CHOME status)"
    fi
  fi
  local back=1
  if ((moved_checkout)); then
    # The tests chmod tracked fixtures (same mode, new ctime): without a refresh, --keep sees a stale stat as a local
    # change and refuses ("not uptodate", 22/11, a fixture changed in the range).
    # A failed reset is said as it is (22/11 the summary said "back" while the checkout stayed on the new commit), and
    # hq is not restarted: it would come up on the new code and report the old sha.
    git update-index -q --refresh || true
    if git reset -q --keep "$prev_sha"; then
      git diff --quiet "$prev_sha" "$sha" -- package-lock.json || npm_touched=1
      say "ה-checkout חזר ל-${prev_sha:0:7}"
    else
      say "ה-checkout לא חזר: הוא עדיין על $(git rev-parse --short HEAD), ולא ${prev_sha:0:7}. צריך לבדוק ידנית (git status), ו-hq לא הופעל מחדש"
      hq_restarted=0; back=0
    fi
  fi
  # node_modules as prev_sha has it: also when only this run's `npm ci` was cut. Empty: the next run installs again.
  if ((npm_touched && back)); then
    if npm ci --no-audit --no-fund >/dev/null; then sha256sum package-lock.json | cut -c1-64 >"$DSTATE/npm-lock.sha256"
    else : >"$DSTATE/npm-lock.sha256"; say "npm ci אחרי החזרה נכשל: node_modules לא תואם ל-${prev_sha:0:7}, צריך להריץ npm ci ב-$repo"; fi
  fi
  if ((hq_restarted)); then
    systemctl --user restart agent-company-hq
    if wait_health; then say "hq הופעל מחדש על ${prev_sha:0:7}"; else say "hq לא חזר אחרי החזרה. journalctl --user -u agent-company-hq"; fi
  fi
}

# The checks' lease (task 2497), given back when the run stops before or during them: else it holds the place of whoever
# waits for 5 minutes. After company-run it is already released, and this is a no-op.
release_lease() { [[ "$lease" != lease-* ]] || node "$repo/scripts/lib/deploy-lease.mjs" --release "$lease" || true; }
# What the move left, for the rollback and the summary: DEPLOY_PREV, DEPLOY_SHA_TO and DEPLOY_MOVED (deploy_sha_move). For hq
# the version to go back to is the one it runs (deploy_prev_running).
take_move() {
  DEPLOY_PREV_NOTE=""
  if [[ "$target" == hq || "$target" == all ]]; then deploy_prev_running "$DSTATE/hq.sha"; fi
  # One command, so a trap cannot land between them.
  prev_sha="$DEPLOY_PREV" sha="$DEPLOY_SHA_TO" moved_checkout="$DEPLOY_MOVED"
  [[ -z "$DEPLOY_PREV_NOTE" ]] || say "$DEPLOY_PREV_NOTE"
}
fail() {
  # The ERR trap also fires inside $(...) subshells (set -E): only the main shell rolls back.
  [[ $BASHPID == "$$" ]] || exit 1
  # A second stop does not cut the rollback, nor what it runs.
  trap '' TERM INT
  trap - ERR
  set +e
  # Stopped after git moved HEAD and before the move was taken.
  if [[ -z "$prev_sha" && -n "${DEPLOY_PREV:-}" && "$(git rev-parse HEAD)" != "$DEPLOY_PREV" ]]; then
    DEPLOY_SHA_TO="$(git rev-parse HEAD)"; DEPLOY_MOVED=1
    take_move
  fi
  say "נכשל: $1"
  release_lease
  # The Caddy stage holds copies of other projects' sites, secrets included (scripts/lib/caddy-stage.sh).
  [[ -z "$caddy_stage" ]] || rm -rf "$caddy_stage"
  rollback
  finish "$fail_rc"
  exit "$fail_rc"
}
# A stop: the scope of the deploy stopped (systemd sends TERM to all of it, and KILL only after TimeoutStopSec,
# scripts/lib/deploy-detach.sh), or Ctrl-C. Bash runs this when the command it waits for ends, and that one got the signal
# too. The same way back as a failure, whatever was already replaced.
trap 'fail_rc=143; fail "הפריסה נעצרה באמצע (TERM)"' TERM
trap 'fail_rc=130; fail "הפריסה נעצרה באמצע (INT)"' INT
trap 'fail "פקודה נכשלה בשורה $LINENO: $BASH_COMMAND"' ERR
# A refusal in the preflight: nothing to undo, unless this is a re-exec whose old copy already moved the checkout.
refuse() {
  if ((moved_checkout)); then fail "$1"; fi
  release_lease
  echo "$1" >&2
  if [[ -n "${2:-}" ]]; then echo "$2" >&2; fi
  exit 1
}
# A re-exec (#209): the old copy moved the checkout before it handed over. Know that from here, so any failure from
# now on (not only after deploy_move_or_reexec) puts the checkout back.
if [[ "${DEPLOY_REEXEC:-}" == 1 && -n "${DEPLOY_PREV:-}" && "${DEPLOY_SHA_TO:-}" == "$(git -C "$repo" rev-parse HEAD)" ]]; then
  cd "$repo"
  prev_sha="$DEPLOY_PREV"; sha="$DEPLOY_SHA_TO"; moved_checkout="${DEPLOY_MOVED:-0}"; lease="${DEPLOY_LEASE:-}"; lease="${lease%% *}"
fi

# wait_health, active_shifts, hq_safe_restart: the same safe restart `company update` uses.
# shellcheck source=lib/hq-restart.sh
source "$repo/scripts/lib/hq-restart.sh"
# shellcheck source=lib/deploy-sha.sh
source "$repo/scripts/lib/deploy-sha.sh"
# shellcheck source=lib/engine-repo.sh
source "$repo/scripts/lib/engine-repo.sh"
# shellcheck source=lib/company-installed.sh
source "$repo/scripts/lib/company-installed.sh"
# shellcheck source=lib/caddy-stage.sh
source "$repo/scripts/lib/caddy-stage.sh"
# Here and not only after the move: the old copy, which may be without that, handed over where the checkout stood.
if [[ -n "$prev_sha" ]]; then take_move; fi

# ── preflight: only the production checkout, clean main, at origin/main (or the sha asked for) ──
step "בדיקה מקדימה"
[[ "$repo" == "$(cd "$PROD" && pwd -P)" ]] || refuse "רק מ-$PROD (משם hq רץ). כאן: $repo"
cd "$repo"
[[ "$(git rev-parse --abbrev-ref HEAD)" == main ]] || refuse "ה-checkout לא על main."
[[ -z "$(git status --porcelain)" ]] || refuse "ה-checkout לא נקי:" "$(git status --short)"
# Only from the repo the company runs from, before the fetch. A re-exec checks too: the old copy may not have.
CHOME="$(node scripts/company-home.mjs "$STATE")" || refuse "לא ידוע איפה החברה (scripts/company-home.mjs נכשל), ולכן גם לא מאיזה מאגר לפרוס."
engine_repo_expected "$CHOME/company/hq.config.json" || refuse "$ENGINE_REPO_ERR."
engine_repo_check "$(git remote get-url origin 2>/dev/null || true)" "$repo" || refuse "$ENGINE_REPO_ERR."
# A re-exec already has origin/main from the old copy's fetch.
[[ "${DEPLOY_REEXEC:-}" == 1 ]] || git fetch -q origin main
# The checks' lease (task 2497), before the checkout moves: a wait in the queue changes nothing in production, and a stop
# there leaves nothing to roll back. A re-exec inherits it (DEPLOY_LEASE); one from a deploy.sh older than this asks here.
if [[ "${DEPLOY_REEXEC:-}" == 1 && -n "${DEPLOY_LEASE:-}" ]]; then lease_line="$DEPLOY_LEASE"
else lease_line="$(node scripts/lib/deploy-lease.mjs test-full "פריסה ($target)")" || lease_line="none deploy-lease.mjs נכשל"; fi
lease="${lease_line%% *}"
export DEPLOY_LEASE="$lease_line"
deploy_move_or_reexec "$repo/scripts/deploy.sh" "${orig_args[@]}" || refuse "$DEPLOY_SHA_ERR."
export -n DEPLOY_LEASE
if [[ "$lease" == lease-* ]]; then say "הבדיקות רצות תחת $lease (test-full)"; else say "הבדיקות רצות בלי הזמנה: ${lease_line#none }"; fi
[[ -n "$prev_sha" ]] || take_move
range_log="$(git log --oneline "$prev_sha..$sha")"
if [[ -n "$range_log" ]]; then echo "הטווח שנפרס (${prev_sha:0:7}..${sha:0:7}):"; sed 's/^/  /' <<<"$range_log"; fi
if [[ -n "$want_sha" ]]; then
  rest="$(git rev-list --count "$sha..origin/main")"
  say "פריסה עד ${sha:0:7} (--sha); $rest commits ב-origin/main אחריו לא נפרסים בריצה הזו"
fi
# npm ci only when package-lock.json differs from the one the last `npm ci` here installed.
lock_hash="$(sha256sum package-lock.json | cut -c1-64)"
if [[ -d node_modules && "$(cat "$DSTATE/npm-lock.sha256" 2>/dev/null)" == "$lock_hash" ]]; then lock_changed=0; fi
# Before the first recorded `npm ci`: trust node_modules if this run did not change the lock file.
if [[ -d node_modules && ! -f "$DSTATE/npm-lock.sha256" ]] && git diff --quiet "$prev_sha" "$sha" -- package-lock.json; then
  lock_changed=0
  echo "$lock_hash" >"$DSTATE/npm-lock.sha256"
fi
# The company: COMPANY_HOME. When it is a checkout of its own (after the split, docs/generic/split-runbook.md), it
# moves to its origin/main here too, like this one: a contract change takes effect with the deploy, as before.
CHOME="$(node scripts/company-home.mjs "$STATE")"
HQ_CONFIG_SRC="$CHOME/company/hq.config.json"
if [[ "$CHOME" != "$repo" ]]; then
  git -C "$CHOME" rev-parse --git-dir >/dev/null 2>&1 || fail "COMPANY_HOME ($CHOME) הוא לא checkout של git"
  [[ "$(git -C "$CHOME" rev-parse --abbrev-ref HEAD)" == main ]] || fail "החברה ב-$CHOME לא על main"
  [[ -z "$(git -C "$CHOME" status --porcelain)" ]] || fail "החברה ב-$CHOME לא נקייה: $(git -C "$CHOME" status --short | head -3 | tr '\n' ' ')"
  git -C "$CHOME" fetch -q origin main
  company_prev="$(git -C "$CHOME" rev-parse HEAD)"
  if [[ "$company_prev" != "$(git -C "$CHOME" rev-parse origin/main)" ]]; then
    git -C "$CHOME" merge-base --is-ancestor HEAD origin/main || fail "main של החברה ב-$CHOME התפצל מ-origin/main"
    # Before the merge: a stop right after it still puts it back. The merge itself is not cut (deploy_sha_move).
    moved_company=1
    (trap '' TERM INT; exec git -C "$CHOME" merge -q --ff-only origin/main)
  fi
  say "החברה מ-$CHOME ($(git -C "$CHOME" rev-parse --short HEAD))"
fi
# The URLs come from the company's hq.config.json (the one this run installs).
cfg_get() { node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = process.argv[2].split(".").reduce((o, k) => o?.[k], c); if (typeof v === "string" && v) console.log(v.replace(/\/+$/, ""))' "$HQ_CONFIG_SRC" "$1"; }
[[ -f "$HQ_CONFIG_SRC" ]] || fail "אין $HQ_CONFIG_SRC: בלי הערכים של החברה hq רץ עם ברירות מחדל גנריות"
APP_URL="$(cfg_get auth.appUrl)" || fail "$HQ_CONFIG_SRC לא JSON תקין"
API_URL="$(cfg_get apiUrl)"
[[ -n "$APP_URL" && -n "$API_URL" ]] || fail "חסרים auth.appUrl או apiUrl ב-$HQ_CONFIG_SRC"
# Memory registries (packages/hq/src/memory-registry.ts) land on main by themselves, also while a GO waits: they are
# pulled with the rest, but they are memory, not what this deploy brings, so the summary leaves them out.
code_subject="$(git log -n1 --format=%s --invert-grep -E --grep='^Company-Memory-Registry: ' "$prev_sha..$sha")"
if [[ -n "$code_subject" ]]; then say "ה-checkout עודכן מ-${prev_sha:0:7} ל-${sha:0:7} ($(cut -c1-60 <<<"$code_subject"))"; else say "ה-checkout כבר ב-${sha:0:7}, אין בו קוד חדש"; fi

# ── checks ───────────────────────────────────────────────────────────────────
# Before the first `all`, Caddy still has the hand-written blocks (open /dictate, old paths) and the
# end-to-end check fails for any single target. So the first run has to be `all`.
if [[ "$target" != all ]] && ! node scripts/caddy-main.mjs --check </etc/caddy/Caddyfile >/dev/null; then
  fail "ה-Caddyfile הראשי עוד לא הומר (אין import sites/*.caddy). הפריסה הראשונה חייבת להיות: scripts/deploy.sh all"
fi

step "בדיקות"
# Under the lease taken before the move, like any heavy run (task 2497): no exception in unreserved-watch for the deploy.
# npm ci replaces node_modules under the running hq and shifts: only when the lock file changed. It runs inside the lease.
checks_failed="$DSTATE/checks-failed"
rm -f "$checks_failed"
checks=(env DSTATE="$DSTATE" FLUTTER="$FLUTTER" NPM_CI="$lock_changed" DEPLOY_CHECKS_FAILED="$checks_failed" bash scripts/lib/deploy-checks.sh "$target")
if [[ "$lease" == lease-* ]]; then checks=(scripts/company-run --lease "$lease" -- "${checks[@]}"); fi
# From here node_modules may be half installed: the rollback installs again, and after a KILL the next run does.
if ((lock_changed)); then npm_touched=1; : >"$DSTATE/npm-lock.sha256"; fi
rc=0
"${checks[@]}" || rc=$?
if ((rc)); then
  if [[ -s "$checks_failed" ]]; then fail "$(tail -1 "$checks_failed")"
  elif ((rc == 125)); then fail "company-run לא קיבל את $lease (קוד 125, הסיבה בשורת company-run למעלה): הבדיקות לא רצו"
  else fail "הבדיקות נעצרו באמצע (קוד $rc; ראו את שורת company-run למעלה: ההזמנה הסתיימה, או OOM בתקרה)"; fi
fi
if ((lock_changed)); then echo "$lock_hash" >"$DSTATE/npm-lock.sha256"; say "npm ci (package-lock.json השתנה)"; fi
say "contract, typecheck ו-npm test עברו ($(grep -m1 -o 'pass [0-9]*' "$DSTATE/last-test.log" | tail -1 || true))"
if [[ "$target" == app || "$target" == all ]]; then say "flutter analyze ו-flutter test עברו"; fi

# ── hq ───────────────────────────────────────────────────────────────────────
deploy_hq() {
  step "hq"
  # hq.env: server-side secrets, never in git. Today only dictate-server's token, from dictate-server's own .env.
  install -d -m700 "$HOME/.config/agent-company"
  local tok env
  tok="$(sed -n 's/^DICTATE_TOKEN=//p' "$DICTATE_ENV" | tail -1)"
  [[ -n "$tok" ]] || fail "אין DICTATE_TOKEN ב-$DICTATE_ENV"
  env="$(mktemp "$HOME/.config/agent-company/.hq.env.XXXXXX")"
  printf '# Written by scripts/deploy.sh hq. Do not edit; the source is %s.\nDICTATE_TOKEN=%s\n' "$DICTATE_ENV" "$tok" >"$env"
  chmod 600 "$env"
  if cmp -s "$env" "$HOME/.config/agent-company/hq.env"; then rm -f "$env"; else mv -f "$env" "$HOME/.config/agent-company/hq.env"; say "hq.env נכתב (600)"; fi

  # hq.config.json: this company's values (names, domains, accounts, Telegram), from git. Without it
  # hq starts with the generic defaults, so it is in place before the restart.
  if cmp -s "$HQ_CONFIG_SRC" "$STATE/hq.config.json"; then
    say "hq.config.json תואם ל-$HQ_CONFIG_SRC"
  else
    rm -f "$DSTATE/hq.config.prev.json"
    if [[ -f "$STATE/hq.config.json" ]]; then install -m600 "$STATE/hq.config.json" "$DSTATE/hq.config.prev.json"; fi
    config_changed=1
    install -m600 "$HQ_CONFIG_SRC" "$STATE/.hq.config.json.new"
    mv -f "$STATE/.hq.config.json.new" "$STATE/hq.config.json"
    say "hq.config.json נכתב מ-$HQ_CONFIG_SRC (600)"
  fi

  # User units: symlinks to this checkout, so there is one copy and nothing to drift.
  mkdir -p "$UNITS"
  for u in agent-company-hq.service agent-company-drift.service agent-company-drift.timer agent-company-disk-clean.service agent-company-disk-clean.timer agent-company-offsite-backup.service agent-company-offsite-backup.timer; do
    [[ "$(readlink "$UNITS/$u" || true)" == "$repo/deploy/$u" ]] || { ln -sfn "$repo/deploy/$u" "$UNITS/$u"; say "יחידה $u מקושרת ל-repo"; }
  done
  # The shifts' slice (task 1547): its ceiling keeps hq alive when the shifts take the machine. Its own name, so a link.
  [[ "$(readlink "$UNITS/app-shifts.slice" || true)" == "$repo/packages/shift-host/systemd/app-shifts.slice" ]] \
    || { ln -sfn "$repo/packages/shift-host/systemd/app-shifts.slice" "$UNITS/app-shifts.slice"; say "יחידה app-shifts.slice מקושרת ל-repo"; }
  # company-ci moved to ci-host (deploy/ci-host/): the old runner unit here goes, link and all.
  if [[ -L "$UNITS/actions-runner-company.service" ]]; then
    systemctl --user disable -q --now actions-runner-company 2>/dev/null || true
    rm -f "$UNITS/actions-runner-company.service"
    say "היחידה actions-runner-company הוסרה (company-ci רץ ב-ci-host)"
  fi
  # `company-claude` (task 2470): claude on the account hq chooses, for a unit or a script outside a shift. A link to
  # this checkout, like the units.
  mkdir -p "$HOME/.local/bin"
  [[ "$(readlink "$HOME/.local/bin/company-claude" || true)" == "$repo/packages/adapter/bin/claude" ]] \
    || { ln -sfn "$repo/packages/adapter/bin/claude" "$HOME/.local/bin/company-claude"; say "company-claude מקושר ל-repo"; }
  # task-2477: a Gradle daemon a worker started outside company-run (an APK built over ssh from a node, on 22/11) stops
  # after 10 idle minutes, not Gradle's 3 hours. Under company-run the build class runs without a daemon anyway. A value
  # already set in the user's gradle.properties stays.
  if ! grep -qs '^org.gradle.daemon.idletimeout=' "$HOME/.gradle/gradle.properties"; then
    mkdir -p "$HOME/.gradle"
    printf '# scripts/deploy.sh (task 2477): an idle Gradle daemon stops after 10 minutes.\norg.gradle.daemon.idletimeout=600000\n' >>"$HOME/.gradle/gradle.properties"
    say "ל-daemon של gradle נקבעו 10 דקות חוסר פעילות (~/.gradle/gradle.properties)"
  fi
  systemctl --user daemon-reload
  # daemon-reload gives the shifts already running their MemoryHigh; Nice and OOMScoreAdjust are set per process when a
  # shift starts, so the ones running before task 1505 still had 0 and 200 on 08/11 (yoav-7, lumo-t1503-1). Now they too.
  source "$repo/scripts/lib/shift-limits.sh"
  say "$(shift_limits_live)"
  systemctl --user enable -q agent-company-hq
  systemctl --user enable -q --now agent-company-drift.timer
  systemctl --user enable -q --now agent-company-disk-clean.timer
  # To another machine only when the company says where (`offsite` in hq.config.json, scripts/offsite-backup.mjs).
  if node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).offsite ? 0 : 1)' "$STATE/hq.config.json"; then
    systemctl --user enable -q --now agent-company-offsite-backup.timer
  else
    systemctl --user disable -q --now agent-company-offsite-backup.timer 2>/dev/null || true
  fi
  # This machine's own steps (not the engine's): <COMPANY_HOME>/company/local/deploy-hq.sh, when the company has one.
  # ENGINE: the checkout being deployed, for what the company's own code runs against it (its probe kinds' tests).
  local hook="$CHOME/company/local/deploy-hq.sh" out
  if [[ -f "$hook" ]]; then
    out="$(UNITS="$UNITS" ENGINE="$repo" bash "$hook")" || fail "$hook נכשל"
    say "השלבים המקומיים של החברה ($hook): $(tail -1 <<<"$out")"
  fi

  # What hq loads its probe kinds from, now that the steps above (their tests) passed: company-sync.ts moves the checkout
  # after this, never this copy. Not when the engine is its own company: nothing moves it between deploys.
  if [[ "$CHOME" != "$repo" ]]; then
    company_install "$CHOME" "$DSTATE" || fail "העתקת company/local ל-$DSTATE/company-installed נכשלה"
    company_installed=1
  fi

  # Nodes (hq.config.json `nodes`, packages/hq/src/nodes.ts): the engine there to this commit, so the shifts there run
  # the same code. A node that fails is said here, not a failed deploy (one that does not answer gets no task from hq).
  local n nout
  for n in $(node -e 'for (const x of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).nodes || []) console.log(x.name)' "$STATE/hq.config.json"); do
    if nout="$(timeout 600 bash "$repo/scripts/node-install.sh" "$n" --update 2>&1)"; then say "$(tail -1 <<<"$nout")"
    else say "השרת $n לא עודכן עד הסוף (ייתכן שהמשמרות שם על הגרסה או ההגבלות הקודמות; כיבוי: המתג node:$n): $(tail -1 <<<"$nout")"; fi
  done
  # ssh between them, for a lease on one from a shift on another (task 3704): a node that was off when it was installed gets it here.
  if nout="$(timeout 300 bash "$repo/scripts/node-peers.sh" 2>&1)"; then say "$(tail -1 <<<"$nout")"
  else say "לא כל ה-ssh בין השרתים עובד (\`reserve\` שם יגיד מאיפה אין דרך): $nout"; fi

  # Safe restart: shifts are their own units (company-shift@), outside hq's cgroup (scripts/lib/hq-restart.sh).
  hq_restarted=1
  # The checkout is the new commit now: its lib, not the one sourced in preflight from the previous commit (#209).
  source "$repo/scripts/lib/hq-restart.sh"
  hq_safe_restart || fail "$HQ_RESTART_MSG"
  say "hq הופעל מחדש על ${sha:0:7}; $HQ_RESTART_MSG"
}

# ── app ──────────────────────────────────────────────────────────────────────
# The build (web and APK) runs under a lease of `build`, through company-run, like the checks (task 2536): on 24/11 Gradle
# ran in the deploying shift at 4.3 cores and 4.8GB without one, and unreserved-watch caught it. Its own lease, asked
# when the build starts: one nobody runs under goes back after 5 minutes, and the checks take 10. In `all` it comes after
# deploy_hq, so hq does not wait on the build queue with the checkout already moved. No place: it waits, and says so.
build_app() {
  step "build של האפליקציה"
  app_build_started="$(date +%s)"
  # No hq address goes into the APK: one app for every server, which it learns from a pairing link or
  # its sign-in screen (packages/app/lib/data/backend_select.dart). One APK per ABI keeps the download small; the owner's phone (OnePlus 13) is arm64.
  # The build number is the commit count of main, so every deploy has a higher versionCode than the
  # one before (Android adds 1000 x ABI on top, and the owner's buildNumberOffset comes before it); the in-app update compares exactly that number.
  [[ "$(git rev-parse --is-shallow-repository)" == false ]] || fail "ה-checkout רדוד, ולכן מספר ה-build לא אמין"
  local app_build
  app_build="$(git rev-list --count HEAD)"
  # The owner's own Android values (applicationId, google-services.json), outside the engine: packages/app/android/app/build.gradle.kts.
  local android_cfg="${HIVECODE_ANDROID_CONFIG:-$CHOME/company/local/android}"
  if [[ -d "$android_cfg" ]]; then export HIVECODE_ANDROID_CONFIG="$android_cfg"; else unset HIVECODE_ANDROID_CONFIG; fi
  # buildNumberOffset in android.properties: for a phone whose app was built from a repository with more commits than this
  # one. Android installs only a higher number, so the count starts above it.
  local offset
  offset="$(sed -nE 's/^[[:space:]]*buildNumberOffset[[:space:]]*[=:]?[[:space:]]*(.*)$/=\1/p' "$android_cfg/android.properties" 2>/dev/null | tail -1 | sed -E 's/[[:space:]]+$//' || true)"
  # No line at all is 0. A line that is there has to be a number, all of it.
  if [[ -z "$offset" ]]; then offset=0; else offset="${offset#=}"; fi
  [[ "$offset" =~ ^(0|[1-9][0-9]{0,6})$ ]] || fail "buildNumberOffset ב-$android_cfg/android.properties הוא לא מספר שלם: $offset"
  app_build=$((app_build + offset))
  local line cmd rc=0
  line="$(node scripts/lib/deploy-lease.mjs build "פריסה ($target): build של האפליקציה")" || line="none deploy-lease.mjs נכשל"
  lease="${line%% *}"
  cmd=(env FLUTTER="$FLUTTER" APP_BUILD="$app_build" bash -c 'cd packages/app \
    && "$FLUTTER" build web --release --base-href / --no-web-resources-cdn >/dev/null \
    && "$FLUTTER" build apk --release --split-per-abi --build-number="$APP_BUILD" >/dev/null')
  if [[ "$lease" == lease-* ]]; then
    cmd=(scripts/company-run --lease "$lease" -- "${cmd[@]}")
    say "ה-build של האפליקציה רץ תחת $lease (build)"
  else say "ה-build של האפליקציה רץ בלי הזמנה: ${line#none }"; fi
  "${cmd[@]}" || rc=$?
  # company-run gave the lease back when the build ended.
  lease=""
  if ((rc == 125)); then fail "company-run לא קיבל את ההזמנה של ה-build (קוד 125, הסיבה בשורת company-run למעלה)"
  elif ((rc)); then fail "flutter build (קוד $rc; תחת הזמנה ראו את שורת company-run למעלה: ההזמנה הסתיימה, או OOM בתקרה)"; fi
}

deploy_app() {
  step "app"
  # A new dir per build (sha + time): a rerun at the same commit never touches the live release.
  local rel="$WWW/releases/$sha-$(date +%Y%m%d%H%M%S)" apk size hex got want code name
  apk=packages/app/build/app/outputs/flutter-apk/app-arm64-v8a-release.apk
  size="$(stat -c %s "$apk")"
  ((size > 5 * 1024 * 1024)) || fail "ה-APK קטן מדי ($size bytes)"
  hex="$("$APKSIGNER" verify --print-certs "$apk" | sed -n 's/.*certificate SHA-256 digest: \([0-9a-f]\{64\}\).*/\1/p' | head -1)"
  got="$(echo -n "$hex" | xxd -r -p | base64 -w0 | tr '+/' '-_' | tr -d '=')"
  # The release key is the company's: the APK origin its hq.config.json accepts for passkeys (auth.origins).
  want="$(grep -o 'android:apk-key-hash:[A-Za-z0-9_-]\+' "$HQ_CONFIG_SRC" | head -1 | cut -d: -f3)"
  [[ -n "$want" ]] || fail "אין ב-auth.origins של $HQ_CONFIG_SRC מפתח שחרור (android:apk-key-hash:<sha256 ב-base64url>)"
  [[ -n "$got" && "$got" == "$want" ]] || fail "ה-APK לא חתום במפתח השחרור ($got, ציפיתי ל-$want)"
  # The versionCode Android will see, read from the APK itself (not from what we asked Flutter for).
  code="$("$AAPT2" dump badging "$apk" | sed -n "s/^package: .* versionCode='\([0-9]*\)'.*/\1/p")"
  name="$("$AAPT2" dump badging "$apk" | sed -n "s/^package: .* versionName='\([^']*\)'.*/\1/p")"
  [[ "$code" =~ ^[0-9]+$ ]] || fail "לא הצלחתי לקרוא את ה-versionCode של ה-APK"
  # A lower or equal versionCode would never be offered (and Android would not install it over the live one).
  local live
  live="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version_code||0)}catch{console.log(0)}' "$WWW/current/app-release.json")"
  ((code > live)) || fail "ה-versionCode החדש ($code) לא גבוה מזה שבאוויר ($live)"
  # Another applicationId would install as a second app next to the one on the phone, not update it.
  local pkg live_pkg
  pkg="$("$AAPT2" dump badging "$apk" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
  if [[ -f "$WWW/current/agent-company.apk" ]]; then
    live_pkg="$("$AAPT2" dump badging "$WWW/current/agent-company.apk" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
    [[ "$pkg" == "$live_pkg" ]] || fail "ה-APK החדש הוא $pkg וזה שבאוויר $live_pkg (ה-applicationId ב-$CHOME/company/local/android/android.properties)"
  fi

  sudo -n install -d -o "$(id -un)" -m755 "$WWW/releases"
  mkdir -p "$rel.tmp"
  rsync -a packages/app/build/web/ "$rel.tmp/"
  cp "$apk" "$rel.tmp/agent-company.apk"
  # What hq offers the app as "the newest version" (packages/hq/src/app-release.ts).
  node -e 'const [code, name, sha, sha256, bytes] = process.argv.slice(1);
    console.log(JSON.stringify({ version_code: +code, version_name: name, sha, apk: "agent-company.apk", sha256, bytes: +bytes }))' \
    "$code" "$name" "$sha" "$(sha256sum "$apk" | cut -c1-64)" "$size" >"$rel.tmp/app-release.json"
  echo "$sha" >"$rel.tmp/.deployed-sha"
  chmod -R a+rX "$rel.tmp"
  mv "$rel.tmp" "$rel"
  rm -rf packages/app/build/web packages/app/build/app/intermediates packages/app/build/app/tmp
  # Every build gets its own .dart_tool/flutter_build/<hash> (the build number is part of it), and nothing removed the
  # ones before: 59 of them, 4.9GB, on 01/12 (task 2738). What this build did not write goes.
  local fb
  for fb in packages/app/.dart_tool/flutter_build/*/; do
    [[ -d "$fb" ]] || continue
    # A cache: one that will not go is said, not a failed deploy.
    [[ -n "$(find "$fb" -newermt "@$app_build_started" -print -quit)" ]] || rm -rf "$fb" || say "לא נמחק $fb (מטמון של flutter, ממשיכים)"
  done

  # Only a real earlier release counts (first deploy: none, so the rollback removes current).
  prev_release="$(readlink -e "$WWW/current" 2>/dev/null || true)"
  if [[ "$prev_release" != "$WWW"/releases/* ]]; then prev_release=""; fi
  sudo -n ln -sfn "$rel" "$WWW/.current.new"
  app_swapped=1
  sudo -n mv -T "$WWW/.current.new" "$WWW/current"
  # Keep the live release, the one before it, and the newest three.
  local keep
  keep="$(printf '%s\n%s\n' "$rel" "$prev_release"; ls -1dt "$WWW"/releases/*/ 2>/dev/null | head -3 | sed 's:/$::')"
  for d in "$WWW"/releases/*/; do
    d="${d%/}"
    grep -qxF "$d" <<<"$keep" || rm -rf "$d"
  done
  say "האפליקציה ($APP_URL/) וה-APK ($((size / 1048576)) MB, חתימה תקינה, versionCode $code) מ-${sha:0:7}"
}

# ── caddy ────────────────────────────────────────────────────────────────────
deploy_caddy() {
  step "caddy"
  [[ -e "$WWW/current" ]] || fail "אין $WWW/current: קודם scripts/deploy.sh app"
  local stage
  stage="$(mktemp -d)"
  caddy_stage="$stage"
  mkdir -p "$stage/sites"
  node scripts/caddy-main.mjs </etc/caddy/Caddyfile >"$stage/Caddyfile"
  # Sites of other projects in /etc/caddy/sites stay as they are; validate sees all of them. Read as root: some are 640.
  caddy_stage_sites /etc/caddy/sites "$stage/sites"
  # The engine's file with this company's domain in place of the placeholder (scripts/caddy-main.mjs --site).
  node scripts/caddy-main.mjs --site >"$stage/sites/agent-company.caddy" || fail "אין דומיין לאתרי Caddy (HQ_DOMAIN או apiUrl ב-hq.config.json)"
  sudo -n caddy validate --adapter caddyfile --config "$stage/Caddyfile" >"$DSTATE/caddy-validate.log" 2>&1 \
    || fail "caddy validate נכשל (הלוג: $DSTATE/caddy-validate.log)"
  if cmp -s "$stage/Caddyfile" /etc/caddy/Caddyfile && cmp -s "$stage/sites/agent-company.caddy" /etc/caddy/sites/agent-company.caddy; then
    say "Caddy ללא שינוי"
    rm -f "$STATE/app-path"
    rm -rf "$stage"; caddy_stage=""
    return
  fi
  # One previous copy for the rollback, in our state dir (not another Caddyfile.bak-* in /etc/caddy).
  rm -rf "$DSTATE/caddy-prev"
  mkdir -p "$DSTATE/caddy-prev"
  cp /etc/caddy/Caddyfile "$DSTATE/caddy-prev/Caddyfile"
  if [[ -f /etc/caddy/sites/agent-company.caddy ]]; then cp /etc/caddy/sites/agent-company.caddy "$DSTATE/caddy-prev/"; fi
  chmod -R go-rwx "$DSTATE/caddy-prev"
  caddy_changed=1
  sudo -n install -d -m755 /etc/caddy/sites
  sudo -n install -m644 "$stage/sites/agent-company.caddy" /etc/caddy/sites/agent-company.caddy
  sudo -n install -m644 "$stage/Caddyfile" /etc/caddy/Caddyfile
  rm -rf "$stage"; caddy_stage=""
  sudo -n systemctl reload caddy || fail "systemctl reload caddy נכשל"
  sleep 2
  [[ "$(curl -s -o /dev/null -w '%{http_code}' "$API_URL/health")" == 200 ]] || fail "$API_URL לא עונה אחרי reload"
  # The old secret path left Caddy on 01/11/2026 (docs/RUNBOOK.md, "המעבר לשורש"); its record goes once Caddy is live without it.
  rm -f "$STATE/app-path"
  say "Caddy: /etc/caddy/sites/agent-company.caddy מ-${sha:0:7}, validate עבר, reload"
}

case "$target" in
  hq) deploy_hq ;;
  app) build_app; deploy_app ;;
  caddy) deploy_caddy ;;
  all) deploy_hq; build_app; deploy_app; deploy_caddy ;;
esac

# ── end to end ───────────────────────────────────────────────────────────────
step "אימות מקצה לקצה"
if node scripts/verify-prod.mjs | tee "$DSTATE/last-verify.txt"; then
  say "אימות מקצה לקצה: $(tail -1 "$DSTATE/last-verify.txt")"
else
  { grep '^✗' "$DSTATE/last-verify.txt" || true; } | while read -r l; do echo "  $l"; done
  fail "אימות מקצה לקצה: $(grep -c '^✗' "$DSTATE/last-verify.txt" || true) בדיקות נכשלו ($DSTATE/last-verify.txt)"
fi
trap - ERR
# Production is the new version: a stop from here rolls nothing back, and does not cut the record of what runs.
trap '' TERM INT
# What runs now, for drift-check and the next deploy's way back: written only after the end-to-end check passed.
if [[ "$target" == hq || "$target" == all ]]; then
  echo "$sha" >"$DSTATE/hq.sha"
  if ((company_installed)); then git -C "$CHOME" rev-parse HEAD >"$DSTATE/company.sha"; fi
fi
if [[ "$target" == caddy || "$target" == all ]]; then echo "$sha" >"$DSTATE/caddy.sha"; fi
trap - TERM INT
# "מה לבדוק" (#108): hq hears which merged PRs are now live. Production is already verified: a failure here is said, not fatal.
if out="$(node scripts/deploy-report.mjs "$target" "$sha" 2>&1)"; then say "$out"; else say "$out (הפריסה עצמה הצליחה. לשלוח שוב: node scripts/deploy-report.mjs $target $sha)"; fi

# ── leftovers, only once production is verified ──────────────────────────────
# /var/www/hq-app holds exactly current, releases/, qa/ and qa-app/; hand-made Caddyfile backups of our sites
# are superseded by deploy/caddy-prev. Only our own backup names (CADDY_BAKS): other projects' backups
# in /etc/caddy (OpenClaw, dictate...) are not ours to touch.
if [[ "$target" == caddy || "$target" == all ]]; then
  for x in "$WWW"/* "$WWW"/.well-known; do
    [[ -e "$x" ]] || continue
    case "$(basename "$x")" in current | releases | qa | qa-app) ;; *) sudo -n rm -rf -- "$x" && say "נמחקה שארית: $x" ;; esac
  done
  for f in "${CADDY_BAKS[@]}"; do
    sudo -n rm -f -- "$f" && say "נמחק גיבוי ידני: $f"
  done
fi
finish 0
