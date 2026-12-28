#!/usr/bin/env bash
# `mcp-entry.sh <entry> args…`: runs packages/mcp-company/src/<entry>.ts on every machine (agent-company#650). On the laptop
# `company-run` died with ERR_UNKNOWN_FILE_EXTENSION ".ts": its node (18, and a 22 before 22.18) does not run TypeScript,
# and only hq-host's does. A node that runs TypeScript runs the source, as before; any other runs the build (dist/, which
# node-install builds after every checkout there), with `--conditions=company-dist` so @company/shared resolves to its
# build too. Neither: a line that says what to run.
set -euo pipefail
entry="${1:?usage: mcp-entry.sh <entry> [args…]}"; shift
engine="$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd -P)"
pkg="$engine/packages/mcp-company"
# node-install's own node, on a machine whose node is older than ours: a non-interactive ssh reads no profile that has it.
# Only for this line: the command under company-run keeps the PATH it was given.
node=node; [[ -x "$HOME/.local/share/agent-company/bin/node" ]] && node="$HOME/.local/share/agent-company/bin/node"
src="$pkg/src/$entry.ts" dist="$pkg/dist/$entry.js"
ts="$("$node" -p 'process.features.typescript || ""' 2>/dev/null || true)"
if [[ -n "$ts" && "$ts" != false ]]; then exec "$node" "$src" "$@"; fi
if [[ -f "$dist" ]]; then exec "$node" --conditions=company-dist "$dist" "$@"; fi
if "$node" --experimental-strip-types -e 0 >/dev/null 2>&1; then exec "$node" --experimental-strip-types --disable-warning=ExperimentalWarning "$src" "$@"; fi
echo "$entry: node $("$node" -v 2>/dev/null || echo '(אין)') לא מריץ TypeScript, ואין build ב-$pkg/dist. לבנות: cd $engine && npx tsc -b packages/shared/tsconfig.json packages/mcp-company/tsconfig.json" >&2
exit 127
