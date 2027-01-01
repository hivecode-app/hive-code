# Which commit scripts/deploy.sh puts live, and moving the checkout there. Sourced by deploy.sh (and its test,
# scripts/deploy-sha.test.mjs). A deploy is origin/main by default; `--sha <sha>` (or DEPLOY_SHA) deploys a commit in
# the middle of the range instead, so the PRs that got a GO go live without the ones after them that did not (22/10:
# #186 with GO, #188 without, #191 with). Fast-forward only: the commit is on origin/main and the checkout is at or
# before it. A later plain deploy continues from there.
#
# deploy_sha_move <want or empty>: run in the checkout, after `git fetch origin main`. Sets DEPLOY_PREV (HEAD before),
# DEPLOY_SHA_TO (HEAD after) and DEPLOY_MOVED (1 when HEAD moved). On a refusal: DEPLOY_SHA_ERR (one Hebrew line),
# returns 1 and moves nothing. Every command is guarded, so it is safe under `set -Eeuo pipefail` with an ERR trap.
deploy_sha_move() {
  # Not `target`: that is the deploy's own, which its trap reads when it fires in here.
  local want="${1:-}" to main
  DEPLOY_SHA_ERR=""; DEPLOY_MOVED=0
  DEPLOY_PREV="$(git rev-parse HEAD)"
  main="$(git rev-parse origin/main)"
  if [[ -z "$want" ]]; then
    to="$main"
  else
    to="$(git rev-parse -q --verify "$want^{commit}" 2>/dev/null)" \
      || { DEPLOY_SHA_ERR="אין commit יחיד בשם $want (לא קיים, או sha קצר מדי ודו-משמעי)"; return 1; }
    git merge-base --is-ancestor "$to" "$main" \
      || { DEPLOY_SHA_ERR="${to:0:7} לא נמצא ב-origin/main: פורסים רק מה שמוזג"; return 1; }
  fi
  if [[ "$DEPLOY_PREV" != "$to" ]]; then
    if ! git merge-base --is-ancestor "$DEPLOY_PREV" "$to"; then
      if [[ -z "$want" ]]; then DEPLOY_SHA_ERR="main המקומי התפצל מ-origin/main"
      elif git merge-base --is-ancestor "$to" "$DEPLOY_PREV"; then DEPLOY_SHA_ERR="${to:0:7} לפני מה שכבר בפרודקשן (${DEPLOY_PREV:0:7}): פריסה לא חוזרת אחורה"
      else DEPLOY_SHA_ERR="ה-checkout (${DEPLOY_PREV:0:7}) לא אב של ${to:0:7}"; fi
      return 1
    fi
    # A stop (TERM, INT) waits for git to finish: killed in the middle it leaves half a tree. deploy.sh's trap runs right after.
    (trap '' TERM INT; exec git merge -q --ff-only "$to") || { DEPLOY_SHA_ERR="git merge --ff-only ${to:0:7} נכשל"; return 1; }
    DEPLOY_MOVED=1
  fi
  DEPLOY_SHA_TO="$(git rev-parse HEAD)"
}

# deploy_prev_running <hq.sha file>: what a failed deploy of hq goes back to is what hq really runs, not where the checkout
# stood: a deploy stopped after the move leaves the checkout on a version hq never ran, and the next one would take it for
# the previous one. Run in the checkout, after DEPLOY_PREV and DEPLOY_SHA_TO are set.
# When the file names a commit that is an ancestor of DEPLOY_SHA_TO, DEPLOY_PREV becomes it, and DEPLOY_MOVED says whether
# HEAD has to go back. Else nothing changes. DEPLOY_PREV_NOTE: one Hebrew line when there is something to say, else empty.
deploy_prev_running() {
  local running moved=1
  DEPLOY_PREV_NOTE=""
  [[ -f "$1" ]] || return 0
  running="$(tr -d '[:space:]' <"$1")" || running=""
  [[ "$running" != "$DEPLOY_PREV" ]] || return 0
  if [[ ! "$running" =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "$running^{commit}" 2>/dev/null; then
    DEPLOY_PREV_NOTE="ב-$1 אין commit תקין: בכישלון חוזרים ל-${DEPLOY_PREV:0:7}, איפה שה-checkout היה"
  elif ! git merge-base --is-ancestor "$running" "$DEPLOY_SHA_TO"; then
    DEPLOY_PREV_NOTE="hq רץ על ${running:0:7} (לפי hq.sha), שלא נמצא לפני ${DEPLOY_SHA_TO:0:7}: בכישלון חוזרים ל-${DEPLOY_PREV:0:7}, איפה שה-checkout היה"
  else
    DEPLOY_PREV_NOTE="ה-checkout היה על ${DEPLOY_PREV:0:7}, אבל hq רץ על ${running:0:7} (לפי hq.sha): בכישלון חוזרים ל-${running:0:7}"
    [[ "$running" != "$DEPLOY_SHA_TO" ]] || moved=0
    # One command, so a trap cannot land between the two.
    DEPLOY_PREV="$running" DEPLOY_MOVED="$moved"
  fi
}

# deploy_move_or_reexec <script> [args...]: deploy_sha_move (with $want_sha), and when the move brought a new
# scripts/deploy.sh or scripts/lib/, run that version instead of this one (#209). bash reads a script as it goes, so
# after the checkout moves the old copy would go on with the old steps (22/10: it linked a unit the new commit had
# removed, and the deploy rolled back). The new run gets DEPLOY_PREV/DEPLOY_SHA_TO/DEPLOY_MOVED in its environment
# and does not move again; it also inherits the lock (fd 9, which deploy.sh then does not reopen). DEPLOY_REEXEC=1 marks that run, so it cannot loop.
# Returns 1 with DEPLOY_SHA_ERR on a refusal, like deploy_sha_move.
deploy_move_or_reexec() {
  local script="$1"; shift
  if [[ "${DEPLOY_REEXEC:-}" == 1 ]]; then
    DEPLOY_SHA_ERR=""
    if [[ -z "${DEPLOY_PREV:-}" || "${DEPLOY_SHA_TO:-}" != "$(git rev-parse HEAD)" ]]; then
      DEPLOY_SHA_ERR="הרצה חוזרת (DEPLOY_REEXEC) בלי DEPLOY_PREV/DEPLOY_SHA_TO שמתאימים ל-HEAD"
      return 1
    fi
    # Values for this run only: the checks and builds it starts are not re-execs.
    export -n DEPLOY_REEXEC DEPLOY_PREV DEPLOY_SHA_TO DEPLOY_MOVED
    return 0
  fi
  deploy_sha_move "${want_sha:-}" || return 1
  local rc=0
  git diff --quiet "$DEPLOY_PREV" "$DEPLOY_SHA_TO" -- scripts/deploy.sh scripts/lib || rc=$?
  # 1 is "changed"; anything else is git failing, and then the new copy is the safe side.
  ((rc <= 1)) || echo "git diff על הסקריפטים נכשל (קוד $rc): ממשיך עם הגרסה החדשה ליתר ביטחון" >&2
  if ((rc != 0)); then
    echo "scripts/deploy.sh או scripts/lib השתנו בטווח: ממשיך עם הגרסה של ${DEPLOY_SHA_TO:0:7}"
    export DEPLOY_REEXEC=1 DEPLOY_PREV DEPLOY_SHA_TO DEPLOY_MOVED
    exec bash "$script" "$@"
  fi
}
