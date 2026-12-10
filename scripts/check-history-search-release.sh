#!/usr/bin/env bash
# Qualify the exact standalone directory staged by release assembly. No sibling
# extension, workspace node_modules, or extension checkout is a build input.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
revision=${1:-HEAD}
tree=$(git -C "$root" rev-parse --verify --end-of-options "${revision}^{tree}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/source" "$scratch/build" "$scratch/home"
git -C "$root" archive "$tree" -- pi-history-search | tar -xf - -C "$scratch/source"
stage="$scratch/source/pi-history-search"
[[ ! -e "$scratch/source/pi-private" ]] || { echo 'Unexpected private extension in release input' >&2; exit 1; }
cd "$scratch"
export HOME="$scratch/home" XDG_STATE_HOME="$scratch/state"
# These are Pi runtime packages provided by the host, not relative source deps.
# Bun must resolve every other import inside the archive itself.
bun build "$stage/index.ts" "$stage/worker-entry.ts" --target=node --format=esm \
  --external '@earendil-works/*' --external typebox --outdir "$scratch/build"
bun "$root/scripts/history-search-release-fixture.mjs" "$stage" "$scratch"
printf 'Standalone history-search release archive passed (%s)\n' "$tree"
