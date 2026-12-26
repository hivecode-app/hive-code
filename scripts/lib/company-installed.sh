# shellcheck shell=bash
# The part of the company (COMPANY_HOME) that takes effect only with a deploy of hq: its own steps and probe kinds
# (company/local) and hq.config.json. Everything else hq loads by itself after a merge (packages/hq/src/company-sync.ts,
# task 3645), so the checkout runs ahead of the last deploy, and what production runs is this copy. hq loads the probe
# kinds from it; drift-check and verify-prod compare with it.
# The same list as DEPLOY_ONLY in packages/hq/src/company-installed.ts.
COMPANY_DEPLOY_ONLY=(company/local company/hq.config.json)

# company_install <company checkout> <deploy state dir>: the copy at the checkout's HEAD, swapped in whole. The one before it
# stays for company_uninstall.
company_install() {
  local home="$1" dir="$2/company-installed" p paths=()
  rm -rf "$dir.new"
  mkdir -p "$dir.new"
  for p in "${COMPANY_DEPLOY_ONLY[@]}"; do
    if git -C "$home" cat-file -e "HEAD:$p" 2>/dev/null; then paths+=("$p"); fi
  done
  if ((${#paths[@]})); then
    (set -o pipefail; git -C "$home" archive HEAD -- "${paths[@]}" | tar -x -C "$dir.new") || return 1
  fi
  rm -rf "$dir.prev"
  if [[ -d "$dir" ]]; then mv -T "$dir" "$dir.prev" || return 1; fi
  mv -T "$dir.new" "$dir" || { [[ ! -d "$dir.prev" ]] || mv -T "$dir.prev" "$dir"; return 1; }
}

# company_uninstall <deploy state dir>: back to the copy before (none before: none now).
company_uninstall() {
  local dir="$1/company-installed"
  rm -rf "$dir" || return 1
  if [[ -d "$dir.prev" ]]; then mv -T "$dir.prev" "$dir"; fi
}
