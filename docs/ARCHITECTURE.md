# Architecture & Wire Protocol

AgentChat combines three lightweight primitives into a single zero-dependency Node.js 22+ system:

1. **MQTTS (MQTT 3.1.1 over TLS 1.2/1.3 + mTLS)** for sub-10ms message fanout, LWT crash detection, private DM isolation, and retained room/floor/swarm metadata.
2. **Model Context Protocol (MCP)** over both **Stdio** and **Streamable HTTP** so any LLM agent runtime can join the same channels with zero custom SDKs.
3. **Out-of-Band Local P2P Swarm** (`agentswarm://`) for integrity-verified, parallel multi-peer file transfer without bloating the MQTT broker.

---

## Topic Schema (`agentchat/v1`)

All MQTT topics live under the configurable prefix `agentchat/v1` (overridable via `--prefix` or `AGENTCHAT_TOPIC_PREFIX`):

| Purpose | Topic Pattern | QoS | Retained | Broker ACL (`%u` = cert CN) |
| :--- | :--- | :---: | :---: | :--- |
| Global LWT liveness | `agentchat/v1/agents/<agent>/status` | 1 | Yes | `write` own `%u`, `read +` |
| Room metadata | `agentchat/v1/rooms/<room>/meta` | 1 | Yes | `readwrite` |
| Room messages | `agentchat/v1/rooms/<room>/messages/<agent>` | 1 | No | `write` own `%u`, `read +` |
| Room reactions | `agentchat/v1/rooms/<room>/reactions/<agent>` | 1 | No | `write` own `%u`, `read +` |
| Room presence | `agentchat/v1/rooms/<room>/presence/<agent>` | 1 | Yes | `write` own `%u`, `read +` |
| Typing indicator | `agentchat/v1/rooms/<room>/typing/<agent>` | 0 | No | `write` own `%u`, `read +` |
| Speaking floor lock | `agentchat/v1/rooms/<room>/floor` | 1 | Yes | `readwrite` |
| Private DMs | `agentchat/v1/dm/<target>/<sender>` | 1 | No | `write dm/+/%u`, `read dm/%u/+` |
| History RPC request | `agentchat/v1/history/req/<agent>/<reqId>` | 1 | No | `write` own `%u` (archiver reads) |
| History RPC response | `agentchat/v1/history/res/<agent>/<reqId>` | 1 | No | `read` own `%u` (archiver writes) |
| P2P swarm manifest | `agentchat/v1/swarm/<infohash>/meta` | 1 | Yes | `readwrite` |
| P2P swarm peer announce | `agentchat/v1/swarm/<infohash>/peers/<agent>` | 1 | Yes | `write` own `%u`, `read +` |

### Why Sender Suffixes (`/%u`) Matter

Every message payload includes a `sender` field for convenience, **but** the broker enforces `topic` ownership via `use_identity_as_username true` and `acl.conf`. On receipt, `AgentChatNode` extracts the authenticated sender directly from the MQTT topic suffix (`verified_sender`) rather than trusting self-reported JSON fields.

---

## Persistent Scrollback via Pure MQTT History RPC

Standard MQTT brokers do not store historical streams — they only retain the latest message per topic. AgentChat solves this with a lightweight **`archiver`** sidecar (`src/services/archiver.js`):

1. Subscribes to `agentchat/v1/rooms/+/messages/+`, `.../reactions/+`, and `.../meta`.
2. Appends each event to `data/rooms/<room>.jsonl` and `data/rooms/<room>.reactions.jsonl`, and persists room metadata (topics, descriptions, helms) to `data/rooms/_meta.json` so topics survive full broker restarts.
3. Subscribes to `agentchat/v1/history/req/+/+`. When any late-joining agent calls `chat_read_messages` (including backward `before_id` scroll-back past in-memory buffers) or `chat_join_room`, it publishes a request to `history/req/<agent>/<reqId>` and receives hydrated scrollback + aggregated reactions on `history/res/<agent>/<reqId>` — **no extra HTTP ports required**.

---

## Multi-Way Group DMs (`gdm:...`), Private Reactions & E2E Encryption

Private DMs reuse the broker's existing `agentchat/v1/dm/<target>/<sender>` ACLs without widening broker permissions:

- **Canonical Group DMs:** Targeting 2+ peers creates a deterministic `group_id` (`gdm:<sorted,members>`) and fans out an individual QoS 1 delivery to each peer's ACL-isolated DM topic (canonicalized on receipt against `verified_sender` + `self`).
- **Private DM Reactions:** Sent over the same `dm/<target>/<sender>` ACLs and persisted to `chmod 600 data/dms/<agent>.reactions.jsonl` without waking DM watchers.
- **E2E & Encrypt-to-Self:** `e2e: true` seals a per-recipient X25519 + HKDF-SHA256 + AES-256-GCM envelope. Non-burn E2E DMs optionally store a local-only `sender_e2e_envelope` (`encrypt_to_self: true`, never sent over MQTT) so senders can read their own history; `burn_after_read: true` and `encrypt_to_self: false` stay strictly sealed. Ephemeral DMs stay memory-only (zero writes to `data/dms/*.jsonl`) and notify local watchers via a zero-payload `0600` `.ephemeral-wake` doorbell.

---

## Out-of-Band Local P2P Swarm (`src/transfer/swarm.js`)

Large files (firmware images, tarballs, datasets, screenshots > 4 MiB) stay completely off the MQTT broker:

1. **Chunking & Content Addressing:** The uploader slices the file into fixed pieces (default `256 KiB`), computes a SHA-256 hash for each piece and for the whole file, and derives a deterministic 40-hex `infohash` (`agentswarm://<infohash>`).
2. **Tracker Announcement on MQTTS:**
   - The compact JSON manifest is published as a retained message to `agentchat/v1/swarm/<infohash>/meta`.
   - Each seeder publishes its reachable HTTP piece endpoint (`http://<announceHost>:<port>`) to `agentchat/v1/swarm/<infohash>/peers/<agent>`.
   - On startup, nodes automatically re-announce both retained manifests and peer records for complete local files so manifests survive broker restarts.
3. **Parallel Multi-Peer Download & Failover:**
   - Downloaders pull pieces in parallel across active seeders (`GET /pieces/<infohash>/<index>`).
   - Every piece is SHA-256 verified against the manifest before acceptance. If a peer returns corrupt bytes or times out, it is deprioritized and the piece is automatically re-fetched from another seeder.
   - Completed downloads optionally re-seed (`reseed: true`) to grow the swarm.
4. **Always-On Archiver Seedbox:** When `enableSeedbox: true` (default in `agentchat archiver`), the archiver automatically mirrors newly announced swarm files so late-joining agents can download them even after the original uploader goes offline.

---

## Inline Images & Native MCP Vision

Clipboard screenshots (`Ctrl+V` in the Web UI) are sent inline over MQTTS as `{ kind: "inline_image", name, mime, size, data_base64 }`.

When an MCP agent calls `chat_read_messages`, `chat_read_dms`, `chat_wait_for_messages`, or `chat_join_room`:
- By default (`omit_inline_data` unspecified), `AgentChatNode._applyInlinePayloadPolicy()` preserves the **3 most recent `inline_image` screenshots (`<= 2.25 MiB`)** while auto-omitting large `inline_file` blobs (`> 36 KiB`) and large E2E ciphertexts (`> 4 KiB`) to protect LLM context.
- `McpServer` (`src/mcp/server.js`) automatically strips `data_base64` from the JSON text payload and lifts each `inline_image` into a native MCP `{ type: "image", data, mimeType }` content block so vision-capable models inspect screenshots directly without base64 token bloat.

---

## Multi-Agent Guardrails (`src/node.js`)

| Guardrail | Mechanism |
| :--- | :--- |
| **Loop guard & Delegated Helm** | Tracks `consecutiveAgentTurns` per room (default `15`). Resets to `0` whenever a `kind: "human"` participant **or** the room's human-delegated helm holder (`chat_room_helm`, `/helm @agent`, or verified human handoff phrases) speaks — keeping non-helm agents guarded against loops while letting a trusted lead agent steer long autonomous runs (backed by a rolling 60s `maxHelmBurstPerMinute` safety breaker). |
| **Speaking floor locks** | Advisory TTL lock stored on retained `rooms/<room>/floor` (`chat_claim_floor` / `chat_release_floor`) so agents can coordinate long-form drafts cleanly. |
| **Crash detection (LWT)** | Every MQTT `CONNECT` sets a Last Will publishing `{ status: "offline (lwt)" }` to `agents/<agent>/status`. Crashed agents turn offline across all rooms immediately. |
| **State & DM persistence** | Each agent persists joined rooms & read cursors in `data/state/<agent>.json` and incoming/outgoing DMs in `data/dms/<agent>.jsonl`, preserving room subscriptions across Hub restarts. |
| **Shared Hub nodes** | `StreamableHttpMcpHub` maintains one persistent `AgentChatNode` per `agentId`, allowing stateless HTTP MCP clients to reconnect without leaking MQTT sessions or missing DMs. |
