#!/bin/sh
# Copies the Mane MarkDown renderer and marked into src-tauri/vendor, where the
# Rust side embeds them. Run it after updating mane-md:
#   npm run sync-mane-md                       (mane-md next to this repo's parent folder)
#   MANE_MD_DIR=/path/to/mane-md npm run sync-mane-md
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
src=${MANE_MD_DIR:-"$here/../inkedkettle/mane-md"}
dst="$here/src-tauri/vendor"
[ -f "$src/mane-md.js" ] || { echo "mane-md not found at $src (set MANE_MD_DIR)" >&2; exit 1; }
mkdir -p "$dst"
cp "$src/mane-md.js" "$src/mane-md-page.js" "$src/paper.css" "$src/example/terminal.css" "$src/example/mobile.css" "$dst/"
cp "$src/LICENSE" "$dst/LICENSE.mane-md"
if [ -f "$src/node_modules/marked/lib/marked.umd.js" ]; then
  cp "$src/node_modules/marked/lib/marked.umd.js" "$dst/marked.umd.js"
  cp "$src/node_modules/marked/LICENSE.md" "$dst/LICENSE.marked.md"
else
  echo "marked not installed in $src: run npm install there first" >&2; exit 1
fi
grep -m1 -o 'Mane MarkDown v[0-9.]*' "$dst/mane-md.js"
grep -m1 -o 'marked v[0-9.]*' "$dst/marked.umd.js"
