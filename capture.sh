#!/bin/sh
# Run the session digest (capture.mjs) and the distiller (distill.mjs).
# Needs a Node.js 20+ on PATH (or point NODE at one).
set -e

NODE="${NODE:-node}"
MEMORY_DIR="${MEMORY_DIR:-$HOME/.dsh/memory}"

"$NODE" "$MEMORY_DIR/tools/capture.mjs" --limit 40 --recent 5
"$NODE" "$MEMORY_DIR/tools/distill.mjs"
