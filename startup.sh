#!/usr/bin/env bash
set -euo pipefail
PORT=3000

# Kill any running tsx watcher / node server first
pkill -f "tsx watch src/index.ts" 2>/dev/null || true
pkill -f "node dist/index.js" 2>/dev/null || true
command -v fuser >/dev/null 2>&1 && fuser -k "${PORT}/tcp" 2>/dev/null || true
sleep 1
