#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-/downloads/reference}"
size="${2:-1440,900}"
ref=$(mktemp -d)
cp -r "$repo/tauri-admin/frontend/." "$ref/"
cp "$here/fonts.css" "$ref/harness-fonts.css"
cp "$here/still.css" "$ref/harness-still.css"
cp "$here/stub.js" "$ref/harness-stub.js"
python3 - "$ref/index.html" <<'PY'
import sys
path = sys.argv[1]
html = open(path).read()
html = html.replace("<head>", '<head>\n  <script src="harness-stub.js"></script>\n  <link rel="stylesheet" href="harness-fonts.css" />\n  <link rel="stylesheet" href="harness-still.css" />', 1)
open(path, "w").write(html)
PY
mkdir -p "$out"
# The Instances screen keeps the name the earlier references had; every other
# screen carries its own, so a comparison can name the screen it is comparing.
shot() {
  local route="$1" lang="$2" theme="$3" name
  if [ "$route" = "instances" ]; then name="reference-$lang-$theme.png"
  else name="reference-$route-$lang-$theme.png"; fi
  google-chrome --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
    --window-size="$size" --virtual-time-budget=5000 \
    --screenshot="$out/$name" \
    "file://$ref/index.html?lang=$lang&theme=$theme&route=$route" >/dev/null 2>&1
  echo "$out/$name"
}
routes="${ROUTES:-instances}"
for route in $routes; do
  for lang in en ar; do
    for theme in dark light; do
      shot "$route" "$lang" "$theme"
    done
  done
done
rm -rf "$ref"
