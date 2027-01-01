# Which repo production may take the engine from. Sourced by scripts/deploy.sh and scripts/node-install.sh.
# The engine may be developed in one repo and run from another. `engineRepo` ("owner/name" on GitHub) in the company's
# hq.config.json names the one production runs from, and an `origin` that points anywhere else is refused before a fetch.
# Without `engineRepo` nothing is checked: origin is what it is.

# engine_repo_slug <url>: "owner/name" of a github.com url (https or ssh, with or without .git), or nothing.
engine_repo_slug() {
  sed -nE 's#^(https://([^/@]*@)?github\.com(:443)?/|ssh://git@github\.com(:22)?/|git@github\.com:/?)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/?$#\5#p' <<<"$1" | sed -E 's#\.git$##'
}

# engine_repo_expected <hq.config.json>: its engineRepo, or nothing when the file or the key is not there. Returns 1
# with ENGINE_REPO_ERR when it cannot be read or is not "owner/name": a typo there must not turn the check off.
engine_repo_expected() {
  ENGINE_REPO=""; ENGINE_REPO_ERR=""
  [[ -f "$1" ]] || return 0
  ENGINE_REPO="$(node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).engineRepo;
    if (v === undefined) process.exit(0);
    if (typeof v !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(v)) process.exit(1);
    console.log(v.replace(/\.git$/, ""));' "$1" 2>/dev/null)" \
    || { ENGINE_REPO=""; ENGINE_REPO_ERR="engineRepo ב-$1 לא נקרא: הקובץ צריך להיות JSON תקין, והערך בצורה owner/name"; return 1; }
}

# engine_repo_check <origin url> <where>: 0 when nothing is expected (engine_repo_expected first) or the url is that repo.
# Otherwise 1 with ENGINE_REPO_ERR, one Hebrew line. GitHub names are case-insensitive. A password in the url is not printed.
engine_repo_check() {
  ENGINE_REPO_ERR=""
  [[ -n "$ENGINE_REPO" ]] || return 0
  local got shown
  got="$(engine_repo_slug "$1")"
  [[ "${got,,}" != "${ENGINE_REPO,,}" ]] || return 0
  shown="${got:-$(sed -E 's#://[^/@]*@#://#' <<<"$1")}"
  ENGINE_REPO_ERR="ה-origin של $2 הוא ${shown:-(אין origin)}, והשרת מתעדכן רק מ-$ENGINE_REPO (engineRepo ב-hq.config.json)"
  return 1
}
