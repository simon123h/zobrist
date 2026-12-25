#!/usr/bin/env bash
# Fetches the source of Stockfish and its network, which crates/stockfish compiles into the phone
# app. Usage: scripts/fetch-stockfish.sh. Prints the folder for ZOBRIST_STOCKFISH.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

version=19
source_hash=519b653d0d1ffb96531d982ccbe5c6a19425e8388e0e3c2f70f34b424ab32d76
network=nn-1a298aa575a0.nnue
network_hash=1a298aa575a085434d29027978dc36867fe9c5bcea9376654b7a8eba1e52dfc2

folder=$PWD/target/stockfish-$version
if [ ! -e "$folder/complete" ]; then
  rm -rf "$folder"
  mkdir -p "$folder"
  fetch() { curl --fail --silent --show-error --location --retry 3 --max-time 300 --output "$1" "$2"; }
  fetch "$folder/source.tar.gz" "https://github.com/official-stockfish/Stockfish/archive/refs/tags/sf_$version.tar.gz"
  fetch "$folder/$network" "https://tests.stockfishchess.org/api/nn/$network"
  sha256sum --check --quiet >&2 <<<"$source_hash  $folder/source.tar.gz
$network_hash  $folder/$network"
  tar --extract --gzip --strip-components=1 --directory "$folder" --file "$folder/source.tar.gz"
  touch "$folder/complete"
fi
echo "$folder"
