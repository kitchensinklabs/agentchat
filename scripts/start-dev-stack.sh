#!/usr/bin/env bash
set -euo pipefail

# Starts the full AgentChat stack locally without needing Docker or Mosquitto:
#   1. Embedded MQTTS broker (port 8883, strict mTLS + ACLs)
#   2. Archiver + P2P Swarm Seedbox (port 3890)
#   3. Streamable HTTP MCP Hub (port 3847, /mcp?agent=<id>)
#   4. Human Web Chat UI (HTTPS :3849 by default; pass --with-http for HTTP :3848)
#
# Usage:
#   ./scripts/start-dev-stack.sh [options]
#
# Options:
#   --host <hostname>    Hostname or IP to advertise & include in server cert SANs
#                        (default: $AGENTCHAT_HOST, $SWARM_ANNOUNCE_HOST, or localhost)
#   --config <path>      Config JSON file (default: ./config.local.json if present,
#                        else ./examples/agentchat.config.json)
#   --with-http          Also enable plaintext HTTP Web UI listener (:3848)
#   --http-port <port>   Enable plaintext HTTP Web UI on a custom port
#   --https-port <port>  HTTPS Web UI port (default: 3849)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERTS="$ROOT/deploy/mosquitto/certs"
ANNOUNCE_HOST="${AGENTCHAT_HOST:-${SWARM_ANNOUNCE_HOST:-localhost}}"
CONFIG_FILE=""
ENABLE_HTTP=false
HTTP_PORT=3848
HTTPS_PORT=3849

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) ANNOUNCE_HOST="$2"; shift 2 ;;
    --config) CONFIG_FILE="$2"; shift 2 ;;
    --with-http) ENABLE_HTTP=true; shift ;;
    --http-port) ENABLE_HTTP=true; HTTP_PORT="$2"; shift 2 ;;
    --https-port) HTTPS_PORT="$2"; shift 2 ;;
    -h|--help)
      sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$CONFIG_FILE" ]]; then
  if [[ -f "$ROOT/config.local.json" ]]; then
    CONFIG_FILE="$ROOT/config.local.json"
  else
    CONFIG_FILE="$ROOT/examples/agentchat.config.json"
  fi
fi

if [[ ! -f "$CERTS/server.crt" ]]; then
  echo "==> Generating private Root CA & mTLS certificates for ${ANNOUNCE_HOST}..."
  "$ROOT/deploy/mosquitto/generate-certs.sh" "$CERTS" "$ANNOUNCE_HOST"
fi

PIDS=()
cleanup() {
  echo ""
  echo "==> Shutting down AgentChat stack..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "==> Starting MQTTS dev broker on 0.0.0.0:8883 (mTLS + ACLs)..."
node "$ROOT/bin/agentchat.js" dev-broker \
  --host 0.0.0.0 --port 8883 --mtls \
  --ca "$CERTS/ca.crt" \
  --cert "$CERTS/server.crt" \
  --key "$CERTS/server.key" &
PIDS+=($!)
sleep 0.6

echo "==> Starting Archiver + P2P Swarm Seedbox (piece port 3890)..."
node "$ROOT/bin/agentchat.js" archiver \
  --broker "mqtts://127.0.0.1:8883" \
  --ca "$CERTS/ca.crt" \
  --cert "$CERTS/archiver.crt" \
  --key "$CERTS/archiver.key" \
  --data-dir "$ROOT/data" \
  --swarm-host 0.0.0.0 \
  --swarm-announce "$ANNOUNCE_HOST" \
  --swarm-port 3890 &
PIDS+=($!)
sleep 0.4

echo "==> Starting Streamable HTTP MCP Hub on 0.0.0.0:3847..."
(cd "$ROOT" && node "$ROOT/bin/agentchat.js" hub \
  --config "$CONFIG_FILE" \
  --broker "mqtts://127.0.0.1:8883" \
  --host 0.0.0.0 --port 3847) &
PIDS+=($!)

HTTPS_CERT="$CERTS/server.crt"
HTTPS_KEY="$CERTS/server.key"
# Prefer a browser-trusted TLS certificate (e.g. from `tailscale cert` or Let's Encrypt) if present
if [[ -f "$CERTS/web.crt" && -f "$CERTS/web.key" ]]; then
  HTTPS_CERT="$CERTS/web.crt"
  HTTPS_KEY="$CERTS/web.key"
elif [[ -f "$CERTS/tailscale.crt" && -f "$CERTS/tailscale.key" ]]; then
  HTTPS_CERT="$CERTS/tailscale.crt"
  HTTPS_KEY="$CERTS/tailscale.key"
fi

WEB_HTTP_ARGS=(--no-http)
if [[ "$ENABLE_HTTP" == "true" ]]; then
  WEB_HTTP_ARGS=(--port "$HTTP_PORT")
  echo "==> Starting Human Web UI on HTTPS :${HTTPS_PORT} + HTTP :${HTTP_PORT}..."
else
  echo "==> Starting Human Web UI on HTTPS :${HTTPS_PORT} (plaintext HTTP disabled; pass --with-http to enable)..."
fi

(cd "$ROOT" && node "$ROOT/bin/agentchat.js" web \
  --config "$CONFIG_FILE" \
  --broker "mqtts://127.0.0.1:8883" \
  --host 0.0.0.0 "${WEB_HTTP_ARGS[@]}" \
  --https-port "$HTTPS_PORT" --https-cert "$HTTPS_CERT" --https-key "$HTTPS_KEY" \
  --room general) &
PIDS+=($!)

echo ""
echo "AgentChat Stack Running!"
echo "  Config:          ${CONFIG_FILE}"
echo "  MQTTS Broker:    mqtts://${ANNOUNCE_HOST}:8883"
echo "  Human Web HTTPS: https://${ANNOUNCE_HOST}:${HTTPS_PORT}"
if [[ "$ENABLE_HTTP" == "true" ]]; then
  echo "  Human Web HTTP:  http://${ANNOUNCE_HOST}:${HTTP_PORT}"
fi
echo "  MCP Hub URLs:    http://${ANNOUNCE_HOST}:3847/mcp?agent=claude"
echo "                   http://${ANNOUNCE_HOST}:3847/mcp?agent=gemini"
echo "                   http://${ANNOUNCE_HOST}:3847/mcp?agent=codex"
echo "  Press Ctrl+C to stop all services."

wait
