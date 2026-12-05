#!/usr/bin/env bash
# Updates this host: the latest published music-utils (mu) installed globally, and the bash
# completions of mu / music-utils and music-audit written again, so new flags complete.
# music-audit itself runs from this checkout: pull to update it.
# Run with: pnpm run update-host

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPLETIONS="${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions"

npm install -g @hansogj/music-utils@latest --prefer-online

# Written to a temporary file first: a failing command leaves the old completion in place.
write_completion() {
  local name="$1"
  shift
  if ! "$@" >"$COMPLETIONS/.$name.tmp"; then
    rm -f "$COMPLETIONS/.$name.tmp"
    echo "  completion: $name failed, the old one kept" >&2
    return 1
  fi
  mv "$COMPLETIONS/.$name.tmp" "$COMPLETIONS/$name"
  echo "  completion: $COMPLETIONS/$name"
}

mkdir -p "$COMPLETIONS"
write_completion music-utils music-utils completion bash
# bash-completion loads a file named after the command: mu uses the same script.
ln -sf music-utils "$COMPLETIONS/mu"
echo "  completion: $COMPLETIONS/mu → music-utils"
# completion.ts imports nothing: node runs it as it is (no tsx).
write_completion music-audit node "$REPO/scripts/audit/src/completion.ts" bash

echo "Done: $(music-utils --version)"
if command -v music-audit >/dev/null; then echo "      $(music-audit --version)"; fi
echo "Open a new shell (or source the files above) for the completions."
