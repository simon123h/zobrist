#!/usr/bin/env bash
# Enforces the dependency direction between the workspace crates. The lists below are the rule.
# Usage: scripts/check-deps.sh. Exit 0 when every direct dependency is allowed.
set -u -o pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2

# Every crate that the workspace may contain. A crate may be listed before it exists.
workspace_crates="
zobrist-core
zobrist-board
zobrist-store
zobrist-online
zobrist-engine
zobrist-engine-server
zobrist-stockfish
zobrist-browser
zobrist-cli
zobrist-app
zobrist-server
"
# Allowed edges, one per line: a crate, then a workspace crate that it may depend on.
internal_edges="
zobrist-board zobrist-core
zobrist-board zobrist-engine
zobrist-store zobrist-core
zobrist-online zobrist-core
zobrist-online zobrist-store
zobrist-engine zobrist-core
zobrist-engine zobrist-stockfish
zobrist-engine-server zobrist-engine
zobrist-browser zobrist-board
zobrist-browser zobrist-core
zobrist-browser zobrist-engine
zobrist-cli zobrist-core
zobrist-cli zobrist-store
zobrist-cli zobrist-online
zobrist-cli zobrist-engine
zobrist-app zobrist-board
zobrist-app zobrist-core
zobrist-app zobrist-store
zobrist-app zobrist-online
zobrist-app zobrist-engine
zobrist-server zobrist-core
zobrist-server zobrist-store
zobrist-server zobrist-engine
"
# External crates that zobrist-core may depend on, one per line. Empty means none.
core_allowed="
pgn-reader
shakmaty
"
owner_of_tauri=zobrist-app

# --no-deps limits the check to direct dependencies. A null kind is a normal dependency.
# Dev-dependencies are left out so that tests may use what they need.
metadata=$(cargo metadata --format-version 1 --locked --no-deps) || exit 2
members=$(jq -r '.packages[].name' <<<"$metadata") || exit 2
edges=$(jq -r '.packages[] | .name as $n | .dependencies[] | select(.kind == null or .kind == "build") | "\($n) \(.name)"' <<<"$metadata") || exit 2

failed=0
fail() {
  echo "check-deps: $*" >&2
  failed=1
}

grep -qxF zobrist-engine <<<"$members" || fail "Add crates/engine to the workspace members"

while read -r member; do
  [ -z "$member" ] && continue
  grep -qxF "$member" <<<"$workspace_crates" \
    || fail "$member is not a known workspace crate. Add it to workspace_crates and its allowed edges to internal_edges in scripts/check-deps.sh"
done <<<"$members"

while read -r crate dep; do
  [ -z "$crate" ] && continue
  case "$dep" in
    zobrist-*)
      grep -qxF "$dep" <<<"$members" || fail "$crate depends on $dep, which is not a workspace crate"
      grep -qx "$crate $dep" <<<"$internal_edges" || fail "$crate may not depend on $dep" ;;
    rusqlite)
      fail "$crate may not depend on $dep. Use the game store for persistence" ;;
    reqwest)
      [ "$crate" = "zobrist-online" ] || fail "only zobrist-online may depend on $dep. Put requests to outside sites in crates/online" ;;
    tauri | tauri-*)
      [ "$crate" = "$owner_of_tauri" ] || fail "only $owner_of_tauri may depend on $dep, not $crate" ;;
  esac
  if [ "$crate" = zobrist-core ]; then
    case "$dep" in
      zobrist-*) ;;
      *) grep -qxF "$dep" <<<"$core_allowed" \
           || fail "zobrist-core may not depend on $dep. Add it to core_allowed in scripts/check-deps.sh only after the maintainer explicitly approves it" ;;
    esac
  fi
done <<<"$edges"

exit "$failed"
