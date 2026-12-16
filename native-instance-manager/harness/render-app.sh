#!/usr/bin/env bash
# Render the native app itself, once per language and theme, at the window size
# the Tauri app opens with (tauri.conf.json: 1440x900, decorations off, so the
# webview is the whole window). Screenshots go to the output directory.
#
#   ./render-app.sh /downloads/native
#
# The app reads OSLER_LANG and OSLER_THEME, so each run is one window, no clicks.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
crate="$(cd "$here/.." && pwd)"
bin="$crate/target/release/osler-instance-manager"
out="${1:-/downloads/native}"
size="${2:-1440x900}"
mkdir -p "$out"

[ -x "$bin" ] || { echo "build first: cargo build --release in $crate" >&2; exit 1; }

export DISPLAY=:99
if ! xdpyinfo -display :99 >/dev/null 2>&1; then
  Xvfb :99 -screen 0 "${size}x24" -nolisten tcp >/tmp/xvfb.log 2>&1 &
  sleep 1
fi

export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe

for lang in en ar; do
  for theme in dark light; do
    OSLER_LANG="$lang" OSLER_THEME="$theme" OSLER_ROOT=/tmp/osler-demo-instance "$bin" >/tmp/app-$lang-$theme.log 2>&1 &
    pid=$!
    sleep 9
    xwd -root -display :99 | ffmpeg -loglevel error -y -i - "$out/native-$lang-$theme.png"
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    echo "$out/native-$lang-$theme.png"
  done
done
