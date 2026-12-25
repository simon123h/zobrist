#!/usr/bin/env bash
# The quality gate. Usage: scripts/check.sh [--all | --code | --windows K/N]. Exit 0 is green,
# exit 2 is red. CI runs the parts of --all on several machines: --code is everything but the
# window tests, and --windows is share K of N of the window tests.
# Exit 2 is the code that a Claude Code Stop hook reads as "send the agent back".
set -u

# Re-run under `timeout` so that a hung cargo process fails the gate instead of blocking it.
if [ -z "${CHECK_SH_WATCHDOG:-}" ]; then
  CHECK_SH_WATCHDOG=1 timeout --kill-after=10 540 "$0" "$@"
  status=$?
  [ "$status" -eq 0 ] && exit 0
  [ "$status" -eq 124 ] && echo "check.sh: timed out, treat as failed" >&2
  exit 2
fi

# A Stop hook passes JSON on stdin. `stop_hook_active` means that the hook already sent the
# agent back once. Let that stop through, or a red gate would loop. The two-second limit keeps
# a caller that never closes stdin from hanging the gate.
if [ ! -t 0 ]; then
  hook_input=""
  read -r -t 2 -d '' hook_input || true
  case "$hook_input" in
    *'"stop_hook_active": true'* | *'"stop_hook_active":true'*) exit 0 ;;
  esac
fi

code=1
windows=1/1
case "${1:-}" in
  "" | --all) ;;
  --code) windows="" ;;
  --windows) code="" windows=${2:-none} ;;
  *)
    echo "check.sh: unknown argument $1" >&2
    exit 2
    ;;
esac

cd "$(git rev-parse --show-toplevel)" || exit 2

# Without an argument, exclude only files the gate and its tests do not read. New paths
# then start a run by default. CI passes one to check committed changes too.
# A bracketed letter makes Git match the exact name even if a directory replaces the file.
paths=(':![L]ICENSE' ':!.github/[d]ependabot.yml' ':!.github/workflows/[p]r-title.yml')
if [ -z "${1:-}" ]; then
  if git rev-parse --verify --quiet HEAD >/dev/null \
    && git diff --quiet HEAD -- "${paths[@]}" \
    && [ -z "$(git ls-files --others --exclude-standard -- "${paths[@]}")" ]; then
    exit 0
  fi
fi

view=crates/app/view

need() {
  command -v "$1" >/dev/null 2>&1 && return
  echo "check.sh: $1 is missing. $2" >&2
  exit 2
}
workflow=.github/workflows/ci.yml
for tool in ${code:+cargo-nextest cargo-deny wasm-bindgen}; do
  pinned_version=$(sed -nE "/^[[:space:]]*tool:/s/.*[ ,]${tool}@([^,[:space:]]+).*/\1/p" "$workflow" | sort -u)
  if [ -z "$pinned_version" ]; then
    echo "check.sh: Pin $tool as $tool@VERSION on the tool line in $workflow." >&2
    exit 2
  fi
  package=$tool
  [ "$tool" = wasm-bindgen ] && package=wasm-bindgen-cli
  install_hint="Install with: cargo install --locked $package --version $pinned_version"
  need "$tool" "$install_hint"
  case "$tool" in
    cargo-*) program=(cargo "${tool#cargo-}") ;;
    *) program=("$tool") ;;
  esac
  active_version=$("${program[@]}" --version | awk 'NR == 1 {print $2}')
  if [ "$active_version" != "$pinned_version" ]; then
    echo "check.sh: $tool $active_version is active. $workflow pins $pinned_version. $install_hint" >&2
    exit 2
  fi
done
need python3 "Install Python 3 with the system package manager"
need jq "Install it with the system package manager"
pinned_node_version=$(jq --raw-output .engines.node "$view/package.json")
need node "Install Node.js $pinned_node_version"
active_node_version=$(node --version)
if [ "$active_node_version" != "v$pinned_node_version" ]; then
  echo "check.sh: Node.js $active_node_version is active. Activate Node.js $pinned_node_version (pinned in $view/package.json) and run the gate again." >&2
  exit 2
fi
need pnpm "Install with: npm install --global $(jq --raw-output .packageManager "$view/package.json")"
if [ -n "$windows" ]; then
  need docker "Install Docker. The end-to-end test runs its display in a container"
  if ! docker info >/dev/null 2>&1; then
    echo "check.sh: Docker is not running. Start it. The end-to-end test runs its display in a container" >&2
    exit 2
  fi

  # The image of the displays comes from the network, so build it beside the steps that need the
  # processor. The end-to-end step builds it again, which finds the finished image or reports why
  # there is none.
  scripts/check-e2e.sh --image >/dev/null 2>&1 &
fi

# Record a failure and keep going, so that one run reports every red step.
failed=0
run() {
  echo "+ $*" >&2
  "$@" || failed=1
}

export CARGO_BUILD_WARNINGS=deny
[ -z "$code" ] || run cargo fmt --all --check
# zobrist-app embeds the built view when it compiles, so the view comes before every cargo
# step that compiles the workspace.
run pnpm --dir "$view" install --frozen-lockfile
run pnpm --dir "$view" run build
if [ -n "$code" ]; then
  # The type check reads the types of crates/browser, which this build writes.
  run pnpm --dir "$view" run build:web
  run pnpm --dir "$view" run lint
  run pnpm --dir "$view" run typecheck
  run pnpm --dir "$view" run test
  run cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
  run scripts/check-deps.sh
  run scripts/check-docs.sh
  # The test run below rewrites the generated types, so only a check before it can find them stale.
  run scripts/check-generated.sh
  # nextest fails a run that finds no tests unless --no-tests=pass is set.
  run cargo nextest run --workspace --all-features --locked --no-tests=pass
  # nextest does not run doc tests. The same features as the run above let both share one build.
  run cargo test --workspace --doc --all-features --locked
  # The Rust tests call the server inside their own process. This one starts the real program. The
  # same features as above let the builds share their work.
  run cargo build --workspace --all-features --locked --bin zobrist-server --example operations
  run python3 -I ops/preview/test_placeholders.py
  run cargo --config net.offline=false update --dry-run
  run cargo deny --locked --all-features check
fi
[ -z "$windows" ] || run scripts/check-e2e.sh "$windows"

if [ "$failed" -ne 0 ]; then
  echo "check.sh: failed, fix the cause before finishing" >&2
  exit 2
fi
exit 0
