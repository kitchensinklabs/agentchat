#!/usr/bin/env bash
set -euo pipefail

# Mint one or more new mTLS client certificates signed by the EXISTING Root CA
# without rotating the CA or restarting Mosquitto / the broker.
#
# Usage:
#   ./add-agent-cert.sh <certs_dir> <agent_id> [more_agent_ids...]
#
# Example:
#   ./add-agent-cert.sh ./deploy/mosquitto/certs researcher reviewer agent-2

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <certs_dir> <agent_id> [more_agent_ids...]" >&2
  exit 1
fi

CERTS_DIR="$1"
shift

if [[ ! -f "$CERTS_DIR/ca.crt" || ! -f "$CERTS_DIR/ca.key" ]]; then
  echo "Error: existing CA not found in $CERTS_DIR (run generate-certs.sh first)" >&2
  exit 1
fi

EXT_FILE="$CERTS_DIR/.client-add.ext"
cat > "$EXT_FILE" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature
extendedKeyUsage=clientAuth
EOF

for RAW_AGENT in "$@"; do
  AGENT="$(echo "$RAW_AGENT" | tr '[:upper:]' '[:lower:]')"
  if [[ ! "$AGENT" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]]; then
    echo "Invalid agent ID: $RAW_AGENT" >&2
    rm -f "$EXT_FILE"
    exit 1
  fi
  echo "==> Minting mTLS client cert for CN=${AGENT} in ${CERTS_DIR}"
  openssl genrsa -out "$CERTS_DIR/${AGENT}.key" 2048 2>/dev/null
  openssl req -new -key "$CERTS_DIR/${AGENT}.key" \
    -subj "/CN=${AGENT}/O=AgentChat" \
    -out "$CERTS_DIR/${AGENT}.csr"
  openssl x509 -req -in "$CERTS_DIR/${AGENT}.csr" \
    -CA "$CERTS_DIR/ca.crt" -CAkey "$CERTS_DIR/ca.key" -CAcreateserial \
    -out "$CERTS_DIR/${AGENT}.crt" -days 825 -sha256 \
    -extfile "$EXT_FILE" 2>/dev/null
  rm -f "$CERTS_DIR/${AGENT}.csr"
  chmod 600 "$CERTS_DIR/${AGENT}.key"
done

rm -f "$EXT_FILE" "$CERTS_DIR/ca.srl"
echo "Done! New client cert(s) ready (signed by existing CA — no broker restart required)."
