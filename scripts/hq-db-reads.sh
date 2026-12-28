#!/usr/bin/env bash
# Runs hq-db-reads.bt on the running hq (task 2335): which SQL steps of its main thread wait on the disk, and how long the
# WAL checkpoints take. Output on stdout. Read-only. Usage: scripts/hq-db-reads.sh [seconds, default 900]
set -euo pipefail
secs="${1:-900}"
pid="$(systemctl --user show -p MainPID --value agent-company-hq)"
[ -n "$pid" ] && [ "$pid" != 0 ] || { echo "hq is not running" >&2; exit 1; }
lib="$(grep -m1 -o '/[^ ]*better_sqlite3\.node' "/proc/$pid/maps")" || { echo "better-sqlite3 is not loaded in hq ($pid)" >&2; exit 1; }
bt="$(mktemp)"
trap 'rm -f "$bt"' EXIT
sed "s#@LIB@#${lib}#g" "$(dirname "$0")/hq-db-reads.bt" > "$bt"
sudo BPFTRACE_MAP_KEYS_MAX=200000 timeout "$secs" bpftrace -B line -p "$pid" "$bt" "$pid"
