#!/usr/bin/env bash
# Install a pinned Codex CLI into a private prefix, never touching a `codex` on PATH, then (optionally) run its canary
# and move `current`. Workers run only `current`, so a version that failed the canary is never used.
#   scripts/install-codex.sh [<version>] [--activate]      default version: the one this engine is pinned to
# Codex is optional: the installer does not run this. The canary needs the ChatGPT login (`<prefix>/codex login`).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
ver=""; activate=0
for a in "$@"; do if [ "$a" = "--activate" ]; then activate=1; else ver="$a"; fi; done
ver="${ver:-$(node "$here/engine.mjs" pinned-codex)}"
root="$HOME/.local/share/agent-company/codex"
prefix="$root/$ver"
mkdir -p "$prefix"
npm install --prefix "$prefix" --no-audit --no-fund --no-save --loglevel=error "@openai/codex@$ver" >/dev/null
native="$(ls -d "$prefix"/node_modules/@openai/codex-linux-*/vendor/*/bin/codex 2>/dev/null | head -1 || true)"
[ -x "$native" ] || { echo "native binary not found under $prefix" >&2; exit 1; }
ln -sfn "${native#"$prefix"/}" "$prefix/codex"
"$prefix/codex" --version
if [ "$activate" = 1 ]; then
  node "$here/canary-codex.mjs" --bin "$prefix/codex" --expect "$ver" || {
    echo "canary failed: current stays $(readlink "$root/current" 2>/dev/null || echo "not set"). If codex_login failed, sign in with: $prefix/codex login" >&2
    exit 1
  }
  ln -sfn "$ver" "$root/.current.new" && mv -T "$root/.current.new" "$root/current"
  echo "current -> $ver"
fi
