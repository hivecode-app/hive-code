# The other projects' Caddy sites, copied into the stage that `caddy validate` checks. Sourced by deploy.sh (and its
# test, scripts/caddy-stage.test.mjs). Some of them are root:caddy 640 on purpose, with a secret inside
# (nws-staging.caddy, 15/12/2026: a plain cp failed with Permission denied and the deploy rolled back): they are read
# as root, and the copy is 600 in a 700 stage, so the secret is not left readable to everyone. deploy.sh removes the
# stage when it is done, a failure included.
#
# caddy_stage_sites <sites dir> <stage sites dir>: every *.caddy except agent-company.caddy, which deploy.sh writes
# from the engine.
caddy_stage_sites() {
  local src="$1" dst="$2" f
  for f in "$src"/*.caddy; do
    [[ -e "$f" && "$(basename "$f")" != agent-company.caddy ]] || continue
    (umask 077 && sudo -n cat -- "$f" >"$dst/$(basename "$f")")
  done
}
