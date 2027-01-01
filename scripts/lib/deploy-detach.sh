# Sourced by scripts/deploy.sh (task 2714). A deploy does not die with whoever started it.
#
# On 25/11 at 11:31 UTC a deploy started from adi-25's Bash died with 137 in the middle of its checks: hq stopped the shift
# (owner_stop), systemd stopped company-shift@adi-25.service, and KillMode=mixed sends SIGKILL to everything left in the
# unit's cgroup, the deploy too. SIGKILL is not trapped, so a deploy killed after it moved the checkout or restarted hq
# rolls nothing back. The same holds for anything else that ends the caller's unit or process tree: a shift put to rest or
# rotated, a closed task, Claude Code stopping a command that ran past its timeout.
#
# deploy_detach <script> <args...>: runs the deploy again in a user scope of its own (agent-company-deploy-<id>.scope),
# outside the caller's cgroup, process group and session, with its output in $DSTATE/run-<id>.log. The caller follows the
# log and exits with the deploy's exit code. If the caller is killed, the deploy goes on and its log stays. Returns without
# running anything when this already is the detached run (DEPLOY_DETACHED=1), and, with a line that says so, when there is
# no systemd user manager to ask or the scope did not come up (the deploy then runs here, as before).
# Safe under `set -Eeuo pipefail`. Needs DSTATE. DEPLOY_DETACH_WAIT_S: how long the scope may take to come up (default 30).
deploy_detach() {
  [[ "${DEPLOY_DETACHED:-}" != 1 ]] || return 0
  if ! command -v systemd-run >/dev/null || ! systemctl --user show-environment >/dev/null 2>&1; then
    echo "אין systemd --user לפתוח בו scope לפריסה: היא רצה כאן, ותיהרג אם התהליך שהריץ אותה ייעצר." >&2
    return 0
  fi
  local script="$1"; shift
  local id unit log rcf stf lpf
  id="$(date +%Y%m%d-%H%M%S)-$$"
  unit="agent-company-deploy-$id"
  log="$DSTATE/run-$id.log"
  rcf="$DSTATE/run-$id.rc"   # the deploy's exit code, written by the wrapper when it ends
  stf="$DSTATE/run-$id.pid"  # the wrapper's pid, written inside the scope before the deploy starts
  lpf="$DSTATE/run-$id.launch"
  : >"$log"
  # The last 20 runs stay (a .rc and a .pid stay when the caller was killed before it read them).
  local ext
  for ext in log rc pid launch; do ls -1t "$DSTATE"/run-*."$ext" 2>/dev/null | tail -n +21 | xargs -r rm -f || true; done
  # setsid: out of the caller's process group and session. The subshell exits at once, so the deploy is nobody's child here.
  # The scope moves it out of the caller's cgroup. Whether it started and whether it lives is what the wrapper itself
  # writes (its pid), not a systemctl call that may miss it or time out on a busy bus.
  # Stopping the scope sends TERM to all of it: the wrapper lives through it (`trap :`, which the deploy does not
  # inherit) and writes the code, and the deploy has 5 minutes to roll back (npm ci, a restart of hq) before the KILL.
  ( setsid systemd-run --user --scope --quiet --collect -p TimeoutStopSec=300 --unit="$unit" --description="agent-company deploy $*" -- \
      env DEPLOY_DETACHED=1 DEPLOY_RC_FILE="$rcf" DEPLOY_PID_FILE="$stf" \
      bash -c 'trap : TERM INT; echo $$ >"$DEPLOY_PID_FILE"; bash "$@"; echo $? >"$DEPLOY_RC_FILE"' deploy "$script" "$@" \
      >>"$log" 2>&1 </dev/null &
    echo $! >"$lpf" ) </dev/null >/dev/null 2>&1

  local off=0 size pid="" waited=0 max="${DEPLOY_DETACH_WAIT_S:-30}"
  _deploy_follow() {
    size="$(stat -c %s "$log" 2>/dev/null || echo 0)"
    if ((size > off)); then tail -c +"$((off + 1))" "$log" | head -c "$((size - off))" || true; off="$size"; fi
  }
  while :; do
    _deploy_follow
    [[ -n "$pid" || ! -s "$stf" ]] || { pid="$(cat "$stf")"; echo "הפריסה רצה ב-$unit.scope, מחוץ לתהליך שהריץ אותה: היא ממשיכה גם אם המשמרת או הפקודה נעצרות. הלוג: $log"; }
    [[ ! -s "$rcf" ]] || break
    if [[ -n "$pid" ]]; then kill -0 "$pid" 2>/dev/null || break
    elif ((waited >= max)); then break; fi
    sleep 1
    waited=$((waited + 1))
  done
  _deploy_follow
  local rc
  rc="$(cat "$rcf" 2>/dev/null || true)"
  if [[ -z "$pid" && -z "$rc" ]]; then
    # The scope did not come up. Whatever systemd-run got to is stopped (the whole session setsid made: a late start
    # too), and the deploy runs here, as it did before this lib, so a deploy is never lost to a hung systemd-run.
    local lp
    lp="$(cat "$lpf" 2>/dev/null || true)"
    [[ -z "$lp" ]] || kill -9 -- "-$lp" 2>/dev/null || true
    systemctl --user stop "$unit.scope" >/dev/null 2>&1 || true
    rm -f "$lpf" "$stf"
    echo "ה-scope של הפריסה ($unit.scope) לא עלה תוך ${max} שניות: היא רצה כאן, ותיהרג אם התהליך שהריץ אותה ייעצר. הלוג של הניסיון: $log" >&2
    return 0
  fi
  rm -f "$rcf" "$stf" "$lpf"
  if [[ ! "$rc" =~ ^[0-9]+$ ]]; then
    echo "הפריסה ב-$unit.scope נגמרה בלי קוד יציאה: היא נהרגה מבחוץ. הלוג: $log" >&2
    rc=1
  fi
  exit "$rc"
}
