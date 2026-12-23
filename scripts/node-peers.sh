#!/usr/bin/env bash
# ssh between the machines shifts run on: every node reaches every other node, and this machine, as the user the shifts
# run as there, with `ssh <name>` (hq.config.json `nodes`; this machine's name is its hostname, as hq calls it,
# and its address is `nodeKeys.main.address`).
#   scripts/node-peers.sh           all of them (scripts/deploy.sh hq, after the nodes)
#   scripts/node-peers.sh <node>    that node to the others, and the others to it (scripts/node-install.sh)
# A lease on one machine for a shift on another is run with it (packages/hq/src/leases.ts runOf). Until task 3704 the
# line named this machine's key, which a node does not have or which let it in only as root: files of root in the
# checkouts there break whoever comes next.
# Each machine has a key of its own per target, made there (~/.ssh/<target>_ed25519, or the one that is there already), a
# line in the target's authorized_keys (revoke: `node-<from>-<target>_ed25519` in it; a key that was there keeps its
# comment), and a block in its ~/.ssh/config. A link that works is left as it is, so running it again costs one ssh per
# link. A target the node has no route to (the laptop: only this machine is on its network) is reached through this machine.
# A node that does not answer now is said and skipped, not a failure: the next deploy tries it again.
set -uo pipefail
only="${1:-}"
STATE="${AGENT_COMPANY_STATE:-$HOME/.local/state/agent-company}"
CONFIG="$STATE/hq.config.json"
[[ -f "$CONFIG" ]] || CONFIG="${HQ_CONFIG_SRC:-$HOME/company/company/hq.config.json}"
say() { echo "• ssh בין השרתים: $*"; }

parsed="$(node -e '
  const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const bad = (m) => { console.error(`node-peers: ${m} (${process.argv[1]})`); process.exit(1); };
  const name = (s) => /^[\w.-]+$/.test(s || "") ? s : bad(`not a plain name: ${JSON.stringify(s)}`);
  const m = c.nodeKeys?.main;
  if (m) console.log("main", name(process.argv[2]), name(m.address));
  for (const n of c.nodes || []) console.log("node", name(n.name), n.ssh, n.identityFile || "-");' "$CONFIG" "$(hostname)")" || exit 1

main="" failed=0 ok=()
declare -A SSH KEY USR ADDR PORT
nodes=()
opts=(-o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
while read -r kind a b c; do
  case "$kind" in
    main) main="$a" USR[$a]="$(id -un)" ADDR[$a]="$b" PORT[$a]=22 ;;
    node) nodes+=("$a") SSH[$a]="$b" KEY[$a]=""; [[ "$c" == - ]] || KEY[$a]="${c/#\~/$HOME}" ;;
  esac
done <<<"$parsed"
((${#nodes[@]})) || exit 0
[[ -z "$only" || -n "${SSH[$only]:-}" ]] || { echo "node-peers: no node $only in $CONFIG" >&2; exit 1; }
[[ -n "$main" ]] || { say "אין nodeKeys.main.address ב-$CONFIG: ssh מהשרתים לשרת הראשי, ודרכו, לא הוגדר"; failed=1; }

# One run at a time: a second one (a deploy, and a worker `reserve` sent here) writes the same files on the same machines.
# The lock is not given to what runs below (9>&-): a process left from it would hold it.
mkdir -p "$STATE" && exec 9>"$STATE/node-peers.lock"
flock -w 280 9 || { say "ריצה אחרת של node-peers.sh עוד לא נגמרה"; exit 1; }

# A command on a machine, as its user with its own home (sshd and ssh read ~/.ssh of the user there, whatever $HOME is).
at() {
  if [[ "$1" == "$main" ]]; then bash -c "$2" 9>&-
  else ssh "${opts[@]}" ${KEY[$1]:+-i "${KEY[$1]}"} "${SSH[$1]}" "$2" 9>&-; fi
}
# Appends stdin's lines that are not in the file yet. A newline first when the file does not end with one: else the first is glued to the last line there.
ADD='add() { touch "$1"; while IFS= read -r l; do grep -qxF -- "$l" "$1" || { [ ! -s "$1" ] || [ -z "$(tail -c1 "$1")" ] || echo >> "$1"; printf "%s\n" "$l" >> "$1"; }; done; };'
# Who the node is at the target, by the name alone: what a worker there runs.
whoami_at() { at "$1" "timeout 25 ssh -n -o BatchMode=yes -o ConnectTimeout=10 $2 'id -un'" </dev/null; }

host_keys() { # the target's host keys as this machine knows them: no prompt on the first connect
  if [[ "$1" == "$main" ]]; then
    local f; for f in /etc/ssh/ssh_host_*_key.pub; do [[ ! -r "$f" ]] || awk -v a="${ADDR[$1]}" '{print a" "$1" "$2}' "$f"; done
  else
    local h="${ADDR[$1]}"; [[ "${PORT[$1]}" == 22 ]] || h="[$h]:${PORT[$1]}"
    { ssh-keygen -F "$h" -f "$HOME/.ssh/known_hosts" 2>/dev/null || true; } | grep -v '^#' || true
  fi
}

link() { # <from> <to>
  local from="$1" to="$2" key="${2}_ed25519" pub jump="" got
  [[ "$(whoami_at "$from" "$to" 2>/dev/null)" != "${USR[$to]}" ]] || { ok+=("$from→$to"); return 0; }
  pub="$(at "$from" "set -e; umask 077; mkdir -p ~/.ssh; k=~/.ssh/$key; [ -f \$k ] || ssh-keygen -q -t ed25519 -N '' -C node-$from-$key -f \$k
      [ -f \$k.pub ] || ssh-keygen -y -f \$k > \$k.pub; cat \$k.pub" </dev/null)" && [[ "$pub" == ssh-* ]] \
    || { say "לא הצלחתי ליצור מפתח ל-$to ב-$from"; return 1; }
  at "$to" "umask 077; mkdir -p ~/.ssh; $ADD add ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys" <<<"$pub" \
    || { say "לא הצלחתי להוסיף את המפתח של $from ב-$to"; return 1; }
  host_keys "$to" | at "$from" "$ADD add ~/.ssh/known_hosts"
  # No route from there: through this machine.
  if [[ -n "$main" && "$to" != "$main" ]] && ! at "$from" "timeout 10 bash -c '</dev/tcp/${ADDR[$to]}/${PORT[$to]}'" </dev/null 2>/dev/null; then
    jump="$main"
    [[ "$(whoami_at "$from" "$main" 2>/dev/null)" == "${USR[$main]}" ]] || link "$from" "$main" || return 1
  fi
  # A `Host $to` of the machine's own user comes first in the file and wins: what it gives is checked and said below.
  # Only a whole block of ours is taken out: one whose end line is gone (an edit by hand) stays, with what comes after it.
  at "$from" "set -e; umask 077; touch ~/.ssh/config; f=\$(readlink -f ~/.ssh/config); n=\$(mktemp \$f.XXXXXX)
      awk '\$0==\"# node-peers $to\"{printf \"%s\", b; b=\"\"; on=1} on{b=b \$0 \"\\n\"; if(\$0==\"# end node-peers $to\"){b=\"\"; on=0}; next} {print} END{printf \"%s\", b}' \$f > \$n
      cat >> \$n; mv \$n \$f" <<EOC
# node-peers $to
Host $to
  HostName ${ADDR[$to]}
  Port ${PORT[$to]}
  User ${USR[$to]}
  IdentityFile ~/.ssh/$key
  IdentitiesOnly yes${jump:+
  ProxyJump $jump}
# end node-peers $to
EOC
  got="$(whoami_at "$from" "$to" 2>&1)"; got="${got##*$'\n'}"
  [[ "$got" == "${USR[$to]}" ]] || { say "\`ssh $to\` מ-$from לא עובד אחרי ההוספה (${got:-בלי תשובה}; צריך להיות ${USR[$to]})"; return 1; }
  ok+=("$from→$to")
  say "$from→$to הוגדר (${USR[$to]}@${ADDR[$to]}${jump:+ דרך $jump})"
}

up=()
for n in "${nodes[@]}"; do
  if USR[$n]="$(at "$n" 'id -un' </dev/null 2>/dev/null)" && [[ -n "${USR[$n]}" ]]; then
    up+=("$n")
    read -r ADDR[$n] PORT[$n] < <(ssh -G "${SSH[$n]}" 2>/dev/null | awk '$1=="hostname"{h=$2} $1=="port"{p=$2} END{print h, p}')
  else say "$n לא עונה עכשיו, ולכן דילגתי עליו (הפריסה הבאה מנסה שוב)"; fi
done
for from in "${up[@]}"; do
  for to in ${main:+"$main"} "${up[@]}"; do
    [[ "$from" != "$to" ]] || continue
    [[ -z "$only" || "$from" == "$only" || "$to" == "$only" ]] || continue
    link "$from" "$to" || failed=1
  done
done
say "עובדים: ${ok[*]:-אין}"
exit "$failed"
