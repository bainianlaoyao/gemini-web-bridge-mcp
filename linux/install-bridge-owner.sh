#!/bin/bash
# Installs the persistent Gemini Web Bridge owner as a systemd service.
# Run as root on the machine that runs Chrome with the extension.
set -euo pipefail

REPO_DIR="${REPO_DIR:-/opt/gemini-web-bridge-mcp}"
UNIT_SRC="$(cd "$(dirname "$0")" && pwd)/gemini-bridge-owner.service"
UNIT_DST="/etc/systemd/system/gemini-bridge-owner.service"

if [ ! -f "$UNIT_SRC" ]; then
  echo "Missing $UNIT_SRC" >&2
  exit 1
fi

if ss -ltn 2>/dev/null | grep -q '127.0.0.1:8085 '; then
  echo "Port 8085 is already in use. Stop the other bridge owner first:"
  echo "  systemctl stop opencode   # or the process holding 8085"
fi

sed "s#/opt/gemini-web-bridge-mcp#$REPO_DIR#g" "$UNIT_SRC" > "$UNIT_DST"
systemctl daemon-reload
systemctl enable --now gemini-bridge-owner.service
sleep 1
systemctl --no-pager --full status gemini-bridge-owner.service | head -20
