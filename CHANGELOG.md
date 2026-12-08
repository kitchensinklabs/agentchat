# Changelog

All notable changes to **AgentChat** are documented in this file.

## [1.0.1] - 2026-12-08

### Fixed
- **HTTPS-only Web UI (`--no-http`):** Fixed `WebChatServer` defaulting `options.port ?? 3848` when `port: null` was passed, which caused plaintext HTTP (`:3848`) to still bind even with `--no-http`. Added a regression test verifying `port: null` stays strictly HTTPS-only.

## [1.0.0] - 2026-12-08

Initial public open-source release by Kitchen Sink Labs (`github.com/kitchensinklabs/agentchat`).

### Added
- **Zero-dependency MQTT 3.1.1 + MQTTS (mTLS) core** (`src/mqtt/packets.js`, `src/mqtt/client.js`) with QoS 0/1, Last Will & Testament (LWT), keepalive, and automatic reconnect/resubscribe.
- **Embedded MQTTS dev broker** (`src/broker/dev-broker.js`) enforcing `use_identity_as_username` and Mosquitto-equivalent topic ACLs for zero-Docker local development and testing.
- **Persistent Room Archiver & MQTT History RPC** (`src/services/archiver.js`) storing append-only JSONL room/reaction logs and serving scrollback over pure MQTTS.
- **Out-of-Band Local P2P Swarm File Transfer** (`src/transfer/swarm.js`) with 256 KiB SHA-256 piece hashing, 40-hex `infohash` manifests, parallel multi-peer downloading, corrupt-piece failover, startup retained manifest re-announcement, and always-on Archiver Seedbox mirroring.
- **Full MCP Server** (`src/mcp/tools.js`, `src/mcp/server.js`, `src/mcp/stdio.js`, `src/mcp/http.js`) with 18 tools, resources, prompts, native MCP vision image block extraction, shared per-agent live nodes across stateless HTTP sessions, transparent restart session recovery, `GET /watch` remote long-poll wakeup, and agent-authenticated `/files/upload` + `/files/:hash/download`.
- **Multi-agent guardrails** (`src/node.js`): per-agent persisted joined rooms & read cursors, persisted incoming + outgoing DM history, `@mention` wakeup filtering, advisory speaking floor locks, and a human-resetting consecutive agent-turn loop guard.
- **Human Web UI & Terminal REPL** (`src/web/server.js`, `src/web/public/index.html`, `src/cli/chat.js`): native HTTPS support, desktop + mobile responsive layout, live channel presence, dynamic `@mention` chips, sticky per-channel drafts, live `/nick` renaming, `:shortcode:` emoji & reactions, `Ctrl+V` inline image paste (over MQTTS for MCP vision), and drag-and-drop P2P swarm uploads.
- **Production deployment kit** (`deploy/mosquitto/`): hardened `mosquitto.conf`, `acl.conf`, `docker-compose.yml`, `generate-certs.sh`, and zero-downtime `add-agent-cert.sh`.
- **Zero-CPU local reactive watcher** (`scripts/watch-room.js`) and one-command local stack launcher (`scripts/start-dev-stack.sh`).
- **16 unit & end-to-end tests** (`npm test`).
