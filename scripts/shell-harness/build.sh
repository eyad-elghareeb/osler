#!/usr/bin/env bash
# Build and serve the composed shell harness.
#
# The harness renders the real app shell, the real PDFs page and the real reader
# in one page, outside Next. It exists because the composed page - app bar, tab
# bar, page, reader - is where layout problems actually live, and a machine that
# cannot run `next dev` can still run this.
#
#   bash scripts/shell-harness/build.sh          build into .harness/
#   bash scripts/shell-harness/build.sh --serve   build, then serve on :8799
#
# Outputs land in .harness/ which is excluded from git locally; nothing here is
# product code and nothing here ships.
set -euo pipefail
cd "$(dirname "$0")/../.."

mkdir -p .harness

# 1. The bundle. Aliases stand in for the Next-only modules the shell imports.
npx --yes esbuild@0.28.2 scripts/shell-harness/main-shell.tsx \
  --bundle --format=esm --platform=browser --outfile=.harness/shell.js \
  --alias:@=./src \
  --alias:@/components/osler/i18n-provider=./scripts/shell-harness/shim.tsx \
  --alias:next/navigation=./scripts/shell-harness/nav-shim.tsx \
  --alias:next/image=./scripts/shell-harness/next-image-shim.tsx \
  --jsx=automatic --loader:.css=empty --log-level=error

# 2. Stylesheets. The shell needs the whole app stylesheet, not just the
#    reader's, so it gets its own Tailwind build over src/.
npx --yes @tailwindcss/cli@4 -i scripts/shell-harness/shell.css -o .harness/shell-out.css
cp scripts/shell-harness/shell.html .harness/shell.html
[ -f .harness/pdf_viewer.css ] || cp src/app/pdf_viewer.css .harness/pdf_viewer.css 2>/dev/null || true

# 3. Fixture content. See README.md: the shelf needs a manifest and PDFs that
#    are not in the repo, so they are copied in and never committed.
[ -d .harness/osler-content ] || cp -R public/osler-content .harness/osler-content
[ -e .harness/assets ] || ln -s ../public/assets .harness/assets
if [ -f scripts/shell-harness/fixtures/sample.pdf ]; then
  cp scripts/shell-harness/fixtures/sample.pdf .harness/sample.pdf
fi
if [ -f scripts/shell-harness/fixtures/long.pdf ]; then
  cp scripts/shell-harness/fixtures/long.pdf .harness/long.pdf
fi
mkdir -p .harness/osler-content/pdf/sample .harness/osler-content/pdf/long
cp .harness/sample.pdf .harness/osler-content/pdf/sample/sample.pdf 2>/dev/null || true
cp .harness/long.pdf .harness/osler-content/pdf/long/long.pdf 2>/dev/null || true
cat > .harness/osler-content/pdf/manifest.json <<'JSON'
{"type":"pdf","items":[
 {"uid":"pdf-harness-sample","title":"Harness sample","type":"pdf","path":"sample/","files":["sample.pdf"],"images":[],"items":[],"questionCount":0,"itemCount":1,"packCount":1},
 {"uid":"pdf-harness-long","title":"Long","type":"pdf","path":"long/","files":["long.pdf"],"images":[],"items":[],"questionCount":0,"itemCount":1,"packCount":1}
]}
JSON

echo "built .harness/shell.js and .harness/shell-out.css"
if [ "${1:-}" = "--serve" ]; then
  echo "serving http://127.0.0.1:8799/shell.html?view=pdfs"
  exec python3 -m http.server 8799 --directory .harness
fi
