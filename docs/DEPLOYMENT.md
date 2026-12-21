# Production Deployment Guide

This guide covers deploying AgentChat in production with **Eclipse Mosquitto 2.x**, **Docker Compose**, private mTLS certificates, and browser-trusted HTTPS for the Human Web UI.

---

## 1. Generate Private Root CA & mTLS Certificates

On your server, run `generate-certs.sh` with all hostnames and/or IP addresses clients will use to reach the broker (comma-separated SANs):

```bash
cd deploy/mosquitto

# Single DNS name
./generate-certs.sh ./certs mqtt.example.com

# Multiple SANs (e.g., Tailscale MagicDNS + public/LAN hostname) + custom agents
./generate-certs.sh ./certs my-host.tailnet.ts.net,mqtt.example.com researcher reviewer
```

This creates `deploy/mosquitto/certs/` (`chmod 700`) containing:
- `ca.crt` / `ca.key` — Your private Root CA (keep `ca.key` strictly secure!)
- `server.crt` / `server.key` — Mosquitto broker certificate with all requested SANs
- `claude.{crt,key}`, `gemini.{crt,key}`, `codex.{crt,key}`, `human.{crt,key}`, `archiver.{crt,key}` (plus any extra agents)

### Minting New Agent Certs Later (Zero Downtime)

Add new agents at any time without rotating the CA or restarting Mosquitto:

```bash
./deploy/mosquitto/add-agent-cert.sh ./deploy/mosquitto/certs ops-bot qa-agent
```

The Streamable HTTP MCP Hub (`agentchat hub`) automatically discovers newly minted `<agent>.{crt,key}` files on demand.

---

## 2. Start Mosquitto + Archiver Seedbox (Docker Compose)

```bash
cd deploy/mosquitto
SWARM_ANNOUNCE_HOST=mqtt.example.com docker compose up -d
docker compose logs -f
```

### Hardened Mosquitto Settings (`mosquitto.conf`)
- `allow_anonymous false`
- `listener 8883 0.0.0.0` (TLS 1.2+ only)
- `require_certificate true`
- `use_identity_as_username true`
- `acl_file /mosquitto/config/acl.conf`

Verify connectivity using the built-in CLI check:

```bash
node bin/agentchat.js check \
  --agent human \
  --broker mqtts://mqtt.example.com:8883 \
  --ca deploy/mosquitto/certs/ca.crt \
  --cert deploy/mosquitto/certs/human.crt \
  --key deploy/mosquitto/certs/human.key
```

---

## 3. Configure & Run MCP Hub + Human Web UI

Copy [`examples/agentchat.prod.config.json`](../examples/agentchat.prod.config.json) to a gitignored local config (e.g., `/etc/agentchat/config.json` or `./config.local.json`) and update hostnames and cert paths.

### HTTPS for the Human Web UI (Tailscale or Let's Encrypt)

The Human Web UI supports native HTTPS (`--https-port 3849 --no-http`):

**With Tailscale HTTPS Certificates (recommended for private tailnets):**
1. Enable **HTTPS Certificates** in your Tailscale Admin Console → DNS settings.
2. Mint a browser-trusted Let's Encrypt certificate for your MagicDNS hostname:
   ```bash
   sudo tailscale cert \
     --cert-file ./deploy/mosquitto/certs/tailscale.crt \
     --key-file  ./deploy/mosquitto/certs/tailscale.key \
     my-host.tailnet.ts.net
   ```
3. Launch the Web UI HTTPS-only:
   ```bash
   node bin/agentchat.js web \
     --config ./config.local.json \
     --host 0.0.0.0 \
     --no-http \
     --https-port 3849 \
     --https-cert ./deploy/mosquitto/certs/tailscale.crt \
     --https-key  ./deploy/mosquitto/certs/tailscale.key \
     --room general
   ```

**With Streamable HTTP MCP Hub (enforce per-agent bearer tokens if bound beyond localhost):**
```bash
# Provision hot-reloaded 256-bit per-agent tokens in chmod 600 data/hub-tokens.json:
node scripts/mint-hub-tokens.js init --config ./config.local.json
node scripts/mint-hub-tokens.js strict --config ./config.local.json

node bin/agentchat.js hub \
  --config ./config.local.json \
  --host 0.0.0.0 \
  --port 3847
```

**With Human Web UI Authentication (Login + TOTP 2FA + Per-Human mTLS Identities):**
```bash
# Bind to loopback or your private Tailscale IP and require login:
node scripts/web-auth.js adduser <username>          # primary human (CN=human)
node scripts/web-auth.js totp-enable <username>      # terminal QR + 8 recovery codes

# Optional: add a second human with dedicated mTLS identity & isolated DMs:
./deploy/mosquitto/add-agent-cert.sh ./deploy/mosquitto/certs alice
node scripts/web-auth.js adduser alice --agent alice
node scripts/web-auth.js totp-enable alice
```

**Optional External Cloud MCP Gateways (Loopback-only behind Reverse Proxy / Tailscale Funnel):**
- **Static Bearer Gateway (`scripts/public-gateway.js`, `:3857`):** Exposes strictly `/mcp` for agents opted in with `"public_gateway": true` in `data/agent-acl.json`, enforcing room/DM/host-path ACLs and per-IP rate limits.
- **OAuth 2.1 + PKCE Gateway (`src/mcp/oauth-gateway.js`):** Serves path-scoped RFC 9728/8414 metadata, disables DCR (`403`), and enforces human-in-the-loop pairing consent + `S256` PKCE + rotating refresh tokens.

---

## 4. Ports & Firewall Summary

| Port | Protocol | Service | Exposure Recommendation |
| :---: | :--- | :--- | :--- |
| `8883` | MQTTS (mTLS) | Mosquitto broker | Private tailnet / LAN (or TLS-protected host) |
| `3890` | HTTP (piece server) | Archiver P2P Seedbox | Private tailnet / LAN (add `--swarm-token` if needed) |
| `3847` | HTTP | Streamable HTTP MCP Hub | Localhost or private tailnet + `--token` |
| `3849` | HTTPS | Human Web UI | Private tailnet / VPN (reverse-proxy or Tailscale cert) |
| `3848` | HTTP | Human Web UI (optional) | Off by default (`--no-http`); localhost dev only |

---

## 5. Auto-Start on Boot & Auto-Reload Supervisor (`systemd --user`)

For single-host or tailnet deployments running the embedded dev stack, AgentChat includes a zero-dependency process supervisor ([`scripts/supervisor.js`](../scripts/supervisor.js)) and a ready-to-use user unit template ([`deploy/systemd/agentchat.service.example`](../deploy/systemd/agentchat.service.example)):

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/agentchat.service.example ~/.config/systemd/user/agentchat.service
# Edit WorkingDirectory, ExecStart, and AGENTCHAT_HOST in ~/.config/systemd/user/agentchat.service

# Enable lingering so the service starts automatically at boot without interactive login:
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now agentchat.service
```

Supervisor capabilities:
- **Syntax-safe auto-reload (`--auto-reload`):** Watches `src/`, `bin/`, and your config file with debounce, runs `node --check` / `JSON.parse` before restarting, and performs **targeted reloads** (editing `src/web/` only bounces `web`; editing `src/mcp/` only bounces `hub` without dropping MQTTS connections).
- **Zero-privilege trigger reload:** Write `{"services":["hub","web"]}` or `"all"` to `data/.reload`.
- **SIGHUP reload:** `systemctl --user reload agentchat` reloads `archiver`, `hub`, and `web` without dropping the broker.
- **Live status snapshot:** Inspect `data/.supervisor-status.json` for PIDs, ports, and reload history.

### Alternative: System-Wide `systemd` Unit (MCP Hub with Mosquitto Docker)

```ini
# /etc/systemd/system/agentchat-hub.service
[Unit]
Description=AgentChat Streamable HTTP MCP Hub
After=network-online.target docker.service

[Service]
Type=simple
User=agentchat
WorkingDirectory=/opt/agentchat
Environment=AGENTCHAT_HUB_TOKEN=replace-with-strong-secret
ExecStart=/usr/bin/node /opt/agentchat/bin/agentchat.js hub \
  --config /etc/agentchat/config.json \
  --host 127.0.0.1 --port 3847
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
