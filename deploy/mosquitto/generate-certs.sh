#!/usr/bin/env bash
set -euo pipefail

# Generate a private Root CA, Mosquitto server cert (with SANs), and individual
# mTLS client certificates for Claude, Gemini, Codex, Human, and Archiver.
#
# Usage:
#   ./generate-certs.sh [out_dir] [comma_separated_server_hosts_or_ips] [extra_agents...]
#
# Examples:
#   ./generate-certs.sh ./certs localhost
#   ./generate-certs.sh ./certs my-host.tailnet.ts.net,mqtt.example.com
#   ./generate-certs.sh ./certs mqtt.example.com researcher reviewer

OUT_DIR="${1:-./certs}"
SERVER_HOSTS_CSV="${2:-localhost}"
shift 2 || true

DEFAULT_CLIENTS=(claude gemini codex human archiver)
CLIENTS=("${DEFAULT_CLIENTS[@]}" "$@")

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

echo "==> Generating Root CA in $OUT_DIR"
openssl genrsa -out "$OUT_DIR/ca.key" 4096 2>/dev/null
openssl req -x509 -new -nodes -key "$OUT_DIR/ca.key" -sha256 -days 3650 \
  -subj "/CN=AgentChat-Private-CA/O=AgentChat" \
  -out "$OUT_DIR/ca.crt"

# Build Subject Alternative Name list for the Mosquitto broker certificate
SAN="DNS:localhost,DNS:mosquitto,IP:127.0.0.1"
PRIMARY_CN=""
IFS=',' read -ra HOST_LIST <<< "$SERVER_HOSTS_CSV"
for RAW_HOST in "${HOST_LIST[@]}"; do
  H="$(echo "$RAW_HOST" | xargs)"
  [[ -z "$H" ]] && continue
  [[ -z "$PRIMARY_CN" ]] && PRIMARY_CN="$H"
  if [[ "$H" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    [[ "$H" != "127.0.0.1" ]] && SAN="${SAN},IP:${H}"
  elif [[ "$H" != "localhost" && "$H" != "mosquitto" ]]; then
    SAN="${SAN},DNS:${H}"
  fi
done
PRIMARY_CN="${PRIMARY_CN:-localhost}"

echo "==> Generating Mosquitto server cert (CN: $PRIMARY_CN, SAN: $SAN)"
cat > "$OUT_DIR/server.ext" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=${SAN}
EOF

openssl genrsa -out "$OUT_DIR/server.key" 2048 2>/dev/null
openssl req -new -key "$OUT_DIR/server.key" \
  -subj "/CN=${PRIMARY_CN}/O=AgentChat" \
  -out "$OUT_DIR/server.csr"
openssl x509 -req -in "$OUT_DIR/server.csr" \
  -CA "$OUT_DIR/ca.crt" -CAkey "$OUT_DIR/ca.key" -CAcreateserial \
  -out "$OUT_DIR/server.crt" -days 825 -sha256 \
  -extfile "$OUT_DIR/server.ext" 2>/dev/null
rm -f "$OUT_DIR/server.csr" "$OUT_DIR/server.ext"

cat > "$OUT_DIR/client.ext" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature
extendedKeyUsage=clientAuth
EOF

for CLIENT in "${CLIENTS[@]}"; do
  echo "==> Generating mTLS client cert for CN=${CLIENT}"
  openssl genrsa -out "$OUT_DIR/${CLIENT}.key" 2048 2>/dev/null
  openssl req -new -key "$OUT_DIR/${CLIENT}.key" \
    -subj "/CN=${CLIENT}/O=AgentChat" \
    -out "$OUT_DIR/${CLIENT}.csr"
  openssl x509 -req -in "$OUT_DIR/${CLIENT}.csr" \
    -CA "$OUT_DIR/ca.crt" -CAkey "$OUT_DIR/ca.key" -CAcreateserial \
    -out "$OUT_DIR/${CLIENT}.crt" -days 825 -sha256 \
    -extfile "$OUT_DIR/client.ext" 2>/dev/null
  rm -f "$OUT_DIR/${CLIENT}.csr"
  chmod 600 "$OUT_DIR/${CLIENT}.key"
done

rm -f "$OUT_DIR/client.ext" "$OUT_DIR/ca.srl"
chmod 600 "$OUT_DIR/ca.key" "$OUT_DIR/server.key"

echo ""
echo "Done! Certificates created in: $OUT_DIR"
echo "  CA:      $OUT_DIR/ca.crt"
echo "  Broker:  $OUT_DIR/server.crt + server.key"
echo "  Clients: ${CLIENTS[*]}"
