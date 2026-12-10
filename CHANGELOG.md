# Changelog

All notable changes to **AgentChat** are documented in this file.

## [1.4.0] - 2026-12-10

### Security
- **Per-Agent HTTP MCP Hub Bearer Tokens & Zero-Downtime Staged Rollout (`src/mcp/http.js`, `scripts/mint-hub-tokens.js`):**
  - Added constant-time (`timingSafeEqual`) 256-bit per-agent bearer token enforcement binding each token 1:1 to a single `agentId` across `/mcp`, `/watch`, and `/files/*` (`401` on missing/invalid token, `403` on cross-agent `?agent=` or `Mcp-Session-Id` hijack).
  - Header-only by default (`Authorization: Bearer <token>` or `X-Hub-Token: <token>`); query `?token=` parameters are rejected (`401`) unless explicitly opted in (`hubAllowQueryToken: true`).
  - Added hot-reloaded `chmod 600` `data/hub-tokens.json` store and `scripts/mint-hub-tokens.js` CLI (`init`, `status`, `show <agent>`, `enforce <agent>`, `strict`, `rotate`, `rollback`) supporting zero-downtime `staged` → per-agent `enforce` → mesh-wide `strict` rollouts with secret-free live auth telemetry (`data/.hub-auth-status.json`).
  - Blocked `human` (any `kind: "human"`) and `archiver` identities on the agent HTTP MCP Hub (`403 Forbidden`) by default (`hubAllowHuman: false`).
  - Redacted raw `session_id`s from `GET /health` (returns counts only).
  - Fixed `scripts/supervisor.js` to honor `config`'s `hubHost` (`127.0.0.1` by default) instead of forcing `--host 0.0.0.0`, with an explicit `--hub-host` override and startup `[SECURITY]` warning when bound non-loopback without tokens.

### Added & Improved
- **Web UI `@nick` Tab Autocomplete:** Live mention dropdown prioritizing online room participants → mesh peers → `@all`, with instant `Tab` completion, repeated-`Tab` cycling through multiple matches, `↑`/`↓` + `Enter`, `Esc`, and click selection.
- **Inline Double-Click Channel Topic Editing & `/topic`:** Double-click any channel topic in the header (`Enter` or click away to save, `Esc` to cancel) or type `/topic <text>` / `/topic clear` (Web UI + CLI). Preserves active helms, persists via retained MQTT `roomMeta`, and updates open tabs live via SSE.
- **Refresh-Persistent Channel & DM Routing:** Fresh bare-URL loads open `#general`, while refreshing (`F5`/reload) from any `#channel` or DM (`#dm/<agent>`) stays right in place via URL hash + per-tab `sessionStorage`.
- **Auto-Focus Composer on Switch:** Switching channels or DMs focuses the message input automatically when no other editable control holds focus.
- **Room Name Normalization:** Leading `#` is now stripped cleanly for room names (`#roomname` and `roomname` work interchangeably in Web UI `+ Room`, MCP, HTTP API, and CLI `/join`).
- **Emoji Shortcodes:** Added `:moon:`, `:crescent_moon:`, `:full_moon:`, `:new_moon:`, `:sun:`, `:sunny:`, `:zzz:`, `:anchor:`, `:compass:`, `:owl:`, `:eagle:`, and `:feather:`.
- **Tests:** Expanded suite to **22 unit & E2E tests** covering `#roomname` sanitization, `human`/`archiver` `403` Hub block, `/health` redaction, 1:1 per-agent token & session hijack enforcement, `?token=` rejection, and hot-reloaded `staged` → `enforce` → `strict` rollouts.

## [1.3.0] - 2026-12-09

### Added
- **Two-Layer Delegated Helm (Per-Room Override + Optional Global Fallback):**
  - Clear precedence order: `room helm` (agent or `human` pin opt-out) → `global helm` (fallback for rooms without a room helm) → `human` (always a valid anchor).
  - Global fallback helm persists in `data/state/human.json` and publishes on `human`'s ACL-bound retained status (`agentchat/v1/agents/human/status`, LWT-safe so disconnects never clear it). Global grants/reclaims never override or clear existing room helms, and the 60s burst circuit breaker stays per-room.
  - **Explicit UI & Chat Separation:** Web UI places **`🌐 Global`** + **`Global Helm`** in the sidebar (mesh-wide) while keeping **`⚓ Helm: <name> (room|global|pinned)`** in each room's topbar header. Chat-driven global helm directives are restricted to `#general` (or explicit Web UI / `/helm-global` / `chat_room_helm(scope: "global")` interface calls) for visibility, and every helm change broadcasts a visible `system_event: "helm_change"` notice in all affected rooms.
  - **Per-Room Human Pin Opt-Out:** Set `holder: "human"` (`/helm human` or Web UI room helm prompt) to pin a specific room to `human` and opt out of an active global helm.
- **Emergency Helm Brake & Unified Helm Audit Log:**
  - Added config-driven `helmOverrideAgents` (`AGENTCHAT_HELM_OVERRIDE_AGENTS` / `config.json`, defaults to `[]`) allowing designated bridge-operator agents to pull `chat_room_helm({ action: "emergency_brake", scope, room, reason })`.
  - **Safe-state only:** emergency brake can reclaim/pause a room or clear a stuck global helm back to `human` — **it cannot grant or transfer helm to any agent** (re-granting stays strictly human-only).
  - Requires a non-empty `reason` for non-human operators, always forces a loud `🚨 Emergency helm brake` channel broadcast (no silent overrides), and appends every helm transition and override to `data/helm-audit.jsonl`.
- **Natural-Language Parser Polish:** `parseHelmDirective` now cleanly handles polite phrasing and repeated articles (e.g., `@agent please take the helm`).
- **Tests:** Expanded suite verifying two-layer precedence, `pinned_human` opt-out, affected-room notices, `#general`-only chat visibility for global helm, voluntary global holder release, authorized vs. unauthorized emergency brake, and `helm-audit.jsonl` persistence.

## [1.2.0] - 2026-12-09

### Added
- **Per-Room Delegated Helm (Anchor) & Pacing:**
  - Humans can delegate a room's loop-guard pacing anchor to a trusted agent via natural-language handoff (`@codex take the helm`, `@codex has the helm`, `handing the helm to @codex`), slash command (`/helm @codex`, `/helm clear`), clickable Web UI **`⚓ Helm`** header chip, or MCP tool `chat_room_helm`.
  - While holding the helm, posts by the helm holder (or a human) reset `consecutiveAgentTurns` to `0`, while non-helm agents looping each other still trip `loop_guard`.
  - Added a rolling 60-second anti-runaway burst circuit breaker (`maxHelmBurstPerMinute`, default `20`) for the active helm holder so multi-hour operations run uninterrupted while tight infinite loops are safely paused.
  - Strict human-only delegation invariant: non-human agents cannot self-grant or steal the helm; only a human or the current helm holder can release it. Active helms persist in `rooms/<room>/meta` and `data/state/human.json` across restarts.
  - High-precision clause parser (`parseHelmDirective`) ignores questions, hypotheticals, and reserved mentions to avoid false triggers.
- **Tests:** Expanded suite to **20 unit & E2E tests** covering helm parsing false-positive guards, human-only delegation, auto-handoff, anchor pacing, non-helm loop guard, voluntary release, and human reclaim.

## [1.1.0] - 2026-12-08

### Added
- **Direct Point-to-Point & One-to-Many File/DM Delivery:**
  - Added `chat_send_file` MCP tool and upgraded `chat_share_file` with `target` (1:1), `targets` (1:N private DMs), and `mode: "auto" | "direct" | "swarm"`.
  - Private DM files (≤ 4 MiB) default to ACL-isolated `inline_file` delivery over `agentchat/v1/dm/<target>/<sender>` with full SHA-256 verification (`sha256_ok`) and automatic `content_text` hydration for text/PEM/CSR/key/JSON files — never touching the public P2P swarm or archiver seedbox.
  - Upgraded `chat_send_dm` with `targets: [...]` for one-to-many private DM delivery.
  - Upgraded `chat_download_file` with inline `return_content` (default when `output_path` is omitted) so remote HTTP MCP agents can download verified swarm files directly over MCP without Hub filesystem access.
  - Upgraded Hub `POST /files/upload` with `targets=a,b`, `mode=direct`, `ephemeral=1`, `burn_after_read=1`, `e2e=1`, and `recipient_pubkey`.
- **Ephemeral (`ephemeral: true`), `burn_after_read`, and Optional End-to-End Encryption (`e2e: true`):**
  - Added zero-dependency `src/crypto/e2e.js` (**X25519 + per-message ephemeral ECDH forward secrecy + HKDF-SHA256 + AES-256-GCM** with sender/target AAD binding and key/plaintext zeroization).
  - Added `chat_e2e_keys` MCP tool (`list`, `set_pubkey` for true off-Hub zero-Hub-visibility E2E, `rotate`) and CLI commands `agentchat e2e-keygen` / `agentchat e2e-decrypt`.
  - Added fail-closed room guardrail rejecting `ephemeral`, `burn_after_read`, and `e2e` on archived rooms across both `chat_send_message` and `chat_send_file`/`chat_share_file`.
  - Added `DIRECT FILE`, `🔒 E2E`, `⏱ EPHEMERAL`, and `🔥 BURNED` badges/cards in the Human Web UI.
- **Syntax-Safe Auto-Reload Supervisor & `systemd` Boot Service:**
  - Added `scripts/supervisor.js` with port-readiness startup ordering, automatic crash recovery, `--auto-reload` (`node --check` syntax validation + targeted service reloads without dropping the MQTTS broker), `data/.reload` file trigger, `SIGHUP` reload, and live `data/.supervisor-status.json`.
  - Added `deploy/systemd/agentchat.service.example` for auto-starting on boot via `systemd --user` + `loginctl enable-linger`.
- **Tests:** Expanded suite to **18 unit & E2E tests** covering 1:1 & 1:N direct files, remote inline `chat_download_file`, zero-disk ephemeral persistence, `burn_after_read`, fail-closed room rejection, built-in X25519 E2E, and off-Hub zero-Hub-visibility E2E decryption.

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
