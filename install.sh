#!/bin/sh
# fai installer — zero dependencies, works from a cloned repo or curl|sh.
# Usage: sh install.sh            (from repo root)
#        curl -fsSL <url>/install.sh | sh
set -eu

PREFIX="${PREFIX:-$HOME/.local}"
SRC_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd)" || SRC_DIR=""

if [ -z "$SRC_DIR" ] || [ ! -f "$SRC_DIR/src/cli.mjs" ]; then
  echo "fetching fai sources from GitHub..." >&2
  TMP="$(mktemp -d)"
  curl -fsSL "https://codeload.github.com/BigBossRabbit/fai-site/tar.gz/refs/heads/main" | tar xz -C "$TMP" || {
    echo "could not fetch sources; run from a cloned repo instead" >&2; exit 1; }
  SRC_DIR="$TMP/fai-site-main"
fi

mkdir -p "$PREFIX/bin" "$PREFIX/lib/fai"
cp "$SRC_DIR"/src/*.mjs "$PREFIX/lib/fai/"
cat > "$PREFIX/bin/fai" <<'EOF'
#!/usr/bin/env node
import('../lib/fai/cli.mjs')
EOF
chmod +x "$PREFIX/bin/fai"

echo "installed: $PREFIX/bin/fai"
case ":$PATH:" in *":$PREFIX/bin:"*) ;; *) echo "add $PREFIX/bin to your PATH" ;; esac

node "$PREFIX/lib/fai/cli.mjs" init || true
echo ""
echo "next: node $PREFIX/lib/fai/cli.mjs index --limit 25 && node $PREFIX/lib/fai/cli.mjs seed"