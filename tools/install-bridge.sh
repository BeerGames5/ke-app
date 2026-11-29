#!/usr/bin/env bash
# Zet ke-bridge op de printer (vanaf de PC, via SSH-alias "ke").
# Gebruik (Git Bash):  bash tools/install-bridge.sh [ssh-host]
# Vereist: bridge/printer_key.txt (zie README) en Moonraker op de printer.
set -euo pipefail

HOST="${1:-ke}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RELAY="https://ke-relay.beergames5.workers.dev"
KEYFILE="$ROOT/bridge/printer_key.txt"

[ -s "$KEYFILE" ] || { echo "bridge/printer_key.txt ontbreekt" >&2; exit 1; }

echo "» Moonraker op de printer controleren"
ssh -o BatchMode=yes "$HOST" 'wget -q -O - -T 5 http://127.0.0.1:7125/server/info >/dev/null' \
  || { echo "Moonraker reageert niet op de printer (poort 7125). Eerst Moonraker installeren." >&2; exit 1; }

echo "» Bestanden kopiëren"
ssh -o BatchMode=yes "$HOST" 'mkdir -p /usr/data/ke-bridge'
ssh -o BatchMode=yes "$HOST" 'cat > /usr/data/ke-bridge/ke_bridge.py' < "$ROOT/bridge/ke_bridge.py"
ssh -o BatchMode=yes "$HOST" 'cat > /etc/init.d/S99ke_bridge && chmod +x /etc/init.d/S99ke_bridge' < "$ROOT/bridge/S99ke_bridge"

echo "» Configuratie schrijven (sleutel wordt niet getoond)"
SNAP="${SNAPSHOT_URL:-}"
node -e '
  const fs = require("fs");
  const key = fs.readFileSync(process.argv[1], "utf8").trim();
  process.stdout.write(JSON.stringify({
    relay_url: process.argv[2], printer_key: key,
    moonraker_url: "ws://127.0.0.1:7125/websocket",
    snapshot_url: process.argv[3] || "", cam_fps: 2,
    log_file: "/usr/data/printer_data/logs/ke-bridge.log",
  }, null, 2));
' "$KEYFILE" "$RELAY" "$SNAP" | ssh -o BatchMode=yes "$HOST" 'umask 077; cat > /usr/data/ke-bridge/config.json'

echo "» Syntax controleren en (her)starten"
ssh -o BatchMode=yes "$HOST" 'python3 -m py_compile /usr/data/ke-bridge/ke_bridge.py && /etc/init.d/S99ke_bridge restart && sleep 4 && /etc/init.d/S99ke_bridge status && tail -n 5 /usr/data/printer_data/logs/ke-bridge.log'
echo "✓ Klaar"
