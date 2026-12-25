#!/usr/bin/env bash
# Builds the Android test app. Usage: scripts/build-android.sh [x86_64 | aarch64], after the view is
# installed. The emulator on a PC needs x86_64, which is the default, and a phone needs aarch64.
# ANDROID_HOME and NDK_HOME name the SDK and the NDK. Prints the path of the APK.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

target=${1:-x86_64}
view=$PWD/crates/app/view
tauri=$view/node_modules/@tauri-apps/cli/tauri.js
project=gen/android

ZOBRIST_STOCKFISH=$(scripts/fetch-stockfish.sh)
export ZOBRIST_STOCKFISH
# Tauri names the compiler of the NDK for the C code of the crates, but not this tool.
export "RANLIB_${target}_linux_android=$(echo "$NDK_HOME"/toolchains/llvm/prebuilt/*/bin/llvm-ranlib)"
{
  pnpm --dir "$view" run build:phone
  # The license of Stockfish requires that its text goes with the program.
  cp "$ZOBRIST_STOCKFISH/Copying.txt" target/phone/assets/stockfish-license.txt

  cd crates/app
  rm -rf "$project"
  node "$tauri" android init --ci --skip-targets-install
  # Gradle calls Tauri again from this folder, where the name alone finds nothing.
  sed -i "s|listOf(\"tauri\", |listOf(\"$tauri\", |" "$(find "$project/buildSrc" -name BuildTask.kt)"
  # The app works offline, so it does not ask for the network.
  sed -i '/android.permission.INTERNET/d' "$project/app/src/main/AndroidManifest.xml"
  cp android/*.kt "$(dirname "$(find "$project/app" -name MainActivity.kt)")"
  node "$tauri" icon icons/icon.svg --output ../../target/phone-icons
  cp -r ../../target/phone-icons/android/. "$project/app/src/main/res/"

  # Only a debug build carries a signature that needs no key of ours. Its Rust code is optimised
  # all the same, and it leaves out the debug information, which is larger than the app.
  CARGO_PROFILE_DEV_OPT_LEVEL=2 CARGO_PROFILE_DEV_DEBUG=false \
    node "$tauri" android build --ci --debug --apk --target "$target"
} >&2
realpath "$(find "$project/app/build/outputs/apk" -name '*.apk')"
