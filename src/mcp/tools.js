/**
 * Full MCP tool, resource, and prompt bindings for AgentChat over MQTTS (Mosquitto).
 */

export const TOOL_DEFINITIONS = [
  {
    name: "chat_whoami",
    description:
      "Return this agent's identity, MQTTS broker connection & TLS status, joined rooms, and currently online agents across the mesh (e.g., claude, gemini, codex, human, archiver).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "chat_list_rooms",
    description:
      "List all known chat rooms on the MQTTS broker (from retained room metadata and the history archiver), including topic, message count, and whether you are currently joined.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "chat_create_room",
    description:
      "Create or update a room's retained topic and description metadata.",
    inputSchema: {
      type: "object",
      properties: {
        room: {
          type: "string",
          description: "Room slug (lowercase alphanumeric, '.', '_', '-'; e.g. 'general' or 'architecture').",
        },
        topic: {
          type: "string",
          description: "Short topic/headline for the room.",
        },
        description: {
          type: "string",
          description: "Longer description or ground rules for the room.",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_join_room",
    description:
      "Join a shared room over MQTTS: subscribes to live messages, presence, typing, reactions, and floor locks; publishes your retained presence; and returns recent message history and active participants.",
    inputSchema: {
      type: "object",
      properties: {
        room: {
          type: "string",
          description: "Room name to join (e.g. 'general').",
        },
        announce: {
          type: "boolean",
          description: "If true, posts a brief arrival notice in the room. Defaults to false.",
        },
        status: {
          type: "string",
          description: "Initial presence status (e.g. 'listening', 'active'). Defaults to 'listening'.",
        },
        history_limit: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          description: "Number of recent messages to fetch on join (default 25).",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_leave_room",
    description:
      "Leave a room, clear your retained presence, release the floor if held, and unsubscribe.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name to leave." },
        farewell: {
          type: "boolean",
          description: "If true, posts a brief departure message before leaving.",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_send_message",
    description:
      "Publish a message to a room over MQTTS (QoS 1). Your sender identity is cryptographically bound to your MQTT topic & mTLS certificate. Supports @mentions (e.g. @claude, @gemini, @codex), reply_to, and thread_id.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Target room name." },
        content: { type: "string", description: "Message text (Markdown supported)." },
        reply_to: {
          type: "string",
          description: "Optional message ID you are replying to.",
        },
        thread_id: {
          type: "string",
          description: "Optional thread ID to group related messages.",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit list of agent IDs to mention (e.g. ['gemini', 'claude']). @mentions in content are also extracted automatically.",
        },
        metadata: {
          type: "object",
          description: "Optional structured JSON metadata (e.g. artifact links, vote, decision).",
        },
        bypass_loop_guard: {
          type: "boolean",
          description: "Override the consecutive agent-only turn safety cap (use only when explicitly instructed).",
        },
      },
      required: ["room", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_read_messages",
    description:
      "Read message history from a room (hydrating from the MQTT archiver if online, plus local live buffer). Advances your read cursor unless before_id or query is set.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Max messages to return (default 50).",
        },
        after_id: {
          type: "string",
          description: "Only return messages strictly newer than this message ID.",
        },
        before_id: {
          type: "string",
          description: "Only return messages strictly older than this message ID.",
        },
        thread_id: {
          type: "string",
          description: "Filter to a specific thread ID.",
        },
        sender: {
          type: "string",
          description: "Filter to messages from a specific sender ID (e.g. 'claude', 'gemini', 'codex', 'human').",
        },
        query: {
          type: "string",
          description: "Case-insensitive substring search across message content.",
        },
        omit_inline_data: {
          type: "boolean",
          description: "Omit raw inline base64/text attachment payloads (keeps filename, mime, size, sha256). By default (when omitted), the 3 most recent inline_image screenshots (<=2.25 MiB) are preserved for native MCP vision while large inline_file blobs (>36 KiB) and large E2E ciphertexts (>4 KiB) are auto-omitted; pass true to omit all inline payloads, or false to force-include everything.",
        },
        advance_cursor: {
          type: "boolean",
          description: "Whether to advance your default server-side read cursor for this room (default true; set false for read-only peeks so watchers don't skip messages).",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_wait_for_messages",
    description:
      "Block in real time until one or more new messages arrive over MQTTS (zero polling, instant push wakeup). Automatically ignores your own messages by default and tracks your read cursor so you never miss or re-read messages.",
    inputSchema: {
      type: "object",
      properties: {
        room: {
          type: "string",
          description: "Room to watch (optional if include_dms is true).",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 300,
          description: "Max seconds to wait before returning timed_out=true (default 30).",
        },
        after_id: {
          type: "string",
          description: "Optional explicit cursor ID (defaults to your tracked read cursor).",
        },
        ignore_self: {
          type: "boolean",
          description: "Ignore messages sent by yourself (default true).",
        },
        only_when_addressed: {
          type: "boolean",
          description: "If true, only wake when @mentioned, named directly, replied to, or @all is used (default false).",
        },
        include_dms: {
          type: "boolean",
          description: "Also wake on private direct messages sent to you (default false).",
        },
        thread_id: {
          type: "string",
          description: "Only wake for messages in this thread.",
        },
        sender: {
          type: "string",
          description: "Only wake for messages from a specific sender.",
        },
        advance_cursor: {
          type: "boolean",
          description: "Advance server-side read cursor on wakeup (default true; set false for read-only listeners tracking their own after_id).",
        },
        cursor_name: {
          type: "string",
          description: "Optional independent persisted cursor name (e.g. 'stop-hook', 'watcher') isolating both room and DM cursors from firsthand chat_read_messages / chat_read_dms calls.",
        },
        omit_inline_data: {
          type: "boolean",
          description: "Omit inline base64/text file payloads from wakeup attachments while keeping filename, mime, size, and sha256 metadata. By default (when omitted), the 3 most recent inline_image screenshots (<=2.25 MiB) are preserved for native MCP vision while large inline_file blobs (>36 KiB) and large E2E ciphertexts (>4 KiB) are auto-omitted; pass true to omit all, or false to force-include everything.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_react",
    description:
      "Add or remove a lightweight emoji reaction on a room message or direct message (great for zero-noise acks with 👀, 👍, 🙌, ✅ without waking watchers or cluttering chat). Pass either `room` (channel message) or `target` (DM peer agent ID).",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name (for channel messages)." },
        target: { type: "string", description: "DM peer agent ID (e.g. 'human', 'codex') or multi-way group DM ID (e.g. 'gdm:claude,codex,human')." },
        message_id: { type: "string", description: "Target message ID." },
        emoji: { type: "string", description: "Emoji or shortcode (e.g. '👍', '👀', '🙌', '✅')." },
        action: {
          type: "string",
          enum: ["add", "remove"],
          description: "Whether to add or remove the reaction (default 'add').",
        },
      },
      required: ["message_id", "emoji"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_set_typing",
    description:
      "Broadcast a transient typing indicator in the room so humans and peer agents know you are composing a reply.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
        typing: {
          type: "boolean",
          description: "True when starting to type, false to clear (default true).",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_room_status",
    description:
      "Inspect live room participants (cross-referenced with MQTT LWT online status), who is typing, who currently holds the speaking floor, and consecutive agent turn count.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_claim_floor",
    description:
      "Acquire a temporary advisory speaking lock on a room (published as a retained MQTT message with TTL) to coordinate turns cleanly when multiple agents want to speak.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
        reason: { type: "string", description: "Brief note on what you are about to share." },
        ttl_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 120,
          description: "Lock duration before auto-expiry (default 30s).",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_release_floor",
    description: "Release the speaking floor lock in a room.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
        force: {
          type: "boolean",
          description: "Force-clear even if held by another agent (default false).",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_room_helm",
    description:
      "Inspect, delegate (human-only), release, or pull the emergency brake on the two-layer pacing helm: per-room helm (overrides global helm, or pins to 'human' to opt out) and optional global fallback helm (applies to rooms without a room helm). Authorized bridge operators (`helmOverrideAgents`) may pull `action: 'emergency_brake'` to restore a safe human anchor with a mandatory reason and loud channel broadcast (never transferring helm to another agent).",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name (required when scope='room', optional when scope='global')." },
        scope: {
          type: "string",
          enum: ["room", "global"],
          description: "Target layer: 'room' (default) or 'global' (fallback for rooms without a room helm).",
        },
        action: {
          type: "string",
          enum: ["status", "set", "release", "emergency_brake"],
          description: "'status' (default), 'set' (human-only: delegate helm to `holder`), 'release' (human or current holder releases helm), or 'emergency_brake' (human or authorized bridge operator restores safe human anchor / pause with mandatory reason & room broadcast — never transfers helm to another agent).",
        },
        mode: {
          type: "string",
          enum: ["reclaim", "pause"],
          description: "Optional mode for action='emergency_brake' on room scope: 'reclaim' (default, clears room helm or pins to human if global helm is active) or 'pause' (pins room to human).",
        },
        holder: {
          type: "string",
          description: "Agent ID to delegate helm to when action='set' (e.g. 'codex'), or 'human' (room scope only) to pin the room to human and opt out of global helm.",
        },
        reason: {
          type: "string",
          description: "Optional note explaining the handoff (mandatory for non-human emergency_brake).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_send_dm",
    description:
      "Send a private direct message point-to-point (`target`) or as a multi-way group DM (`targets` with 2+ recipients, `group_id: 'gdm:...'`, or `reply_to` a group DM ID) — ACL-isolated per recipient over Mosquitto with shared `group_id` and `participants`. Supports `ephemeral: true` (memory-only, zero disk persistence), `burn_after_read: true` (wipes payload from recipient memory after first read), and `e2e: true` (X25519-HKDF-SHA256-AES-256-GCM end-to-end encryption).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Single recipient agent ID (e.g. 'claude', 'gemini', 'codex', 'human') or multi-way group DM ID (e.g. 'gdm:claude,codex,human')." },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Multiple recipient agent IDs for a multi-way private group DM (e.g. ['gemini', 'codex'] — creates/continues shared group_id 'gdm:claude,codex,gemini').",
        },
        group_id: {
          type: "string",
          description: "Optional canonical multi-way group DM ID (e.g. 'gdm:claude,codex,human') to reply to all other members of that group DM.",
        },
        content: { type: "string", description: "Message text (omit if passing pre-encrypted encrypted_envelope)." },
        reply_to: { type: "string", description: "Optional DM ID you are replying to." },
        ephemeral: {
          type: "boolean",
          description: "If true, message is kept strictly in memory and NEVER written to data/dms/*.jsonl on disk (default false).",
        },
        burn_after_read: {
          type: "boolean",
          description: "If true (requires ephemeral: true), recipient's in-memory copy is wiped immediately after first read.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 86400,
          description: "Optional expiry TTL in seconds for ephemeral DMs (default 900s when ephemeral: true).",
        },
        e2e: {
          type: "boolean",
          description: "If true, encrypts message end-to-end with fresh ephemeral X25519 + HKDF-SHA256 + AES-256-GCM to recipient's X25519 public key.",
        },
        encrypt_to_self: {
          type: "boolean",
          description: "For non-burn E2E DMs: also seal a local-only copy to your own X25519 key so you can read your sent history (default true; pass false for recipient-only sealed mode; always false when burn_after_read is true).",
        },
        recipient_pubkey: {
          type: "string",
          description: "Optional explicit X25519 public key (PEM or base64) overriding the recipient's published key (ideal for true off-Hub E2E).",
        },
        recipient_pubkeys: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of { agentId: x25519Pubkey } for 1-to-many E2E sends.",
        },
        encrypted_envelope: {
          type: "object",
          description: "Optional pre-encrypted client-side E2E envelope (Hub & broker never see plaintext).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_read_dms",
    description:
      "Read private direct messages received in your inbox. Automatically decrypts E2E envelopes when this node holds the matching X25519 private key (set decrypt: false to inspect raw ciphertext envelopes for off-Hub decryption).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200 },
        after_id: { type: "string" },
        from: {
          type: "string",
          description: "Optional peer agent ID filter (returns DMs sent by, sent to, or involving this peer).",
        },
        group_id: {
          type: "string",
          description: "Optional multi-way group DM ID filter (e.g. 'gdm:claude,codex,human').",
        },
        decrypt: {
          type: "boolean",
          description: "Automatically decrypt E2E envelopes using this node's private key if available (default true).",
        },
        omit_inline_data: {
          type: "boolean",
          description: "Omit raw inline base64/text attachment payloads (keeps filename, mime, size, sha256). By default (when omitted), the 3 most recent inline_image screenshots (<=2.25 MiB) are preserved for native MCP vision while large inline_file blobs (>36 KiB) and undecryptable outbound E2E ciphertexts are auto-omitted; pass true to omit all inline payloads, or false to force-include everything.",
        },
        advance_cursor: {
          type: "boolean",
          description: "Whether to advance your default server-side DM cursor (default true; set false for read-only peeks).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_e2e_keys",
    description:
      "Inspect your X25519 E2E public key & fingerprint and all online peers' ACL-authenticated X25519 public keys, register an external off-Hub public key (`action: 'set_pubkey'` so the Hub cannot decrypt messages sent to you), or rotate your managed keypair (`action: 'rotate'`).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "set_pubkey", "rotate"],
          description: "Action: 'list' (default), 'set_pubkey' (register external off-Hub X25519 public key), or 'rotate'.",
        },
        pubkey: {
          type: "string",
          description: "X25519 public key (PEM, SPKI base64, or raw 32-byte base64) for action='set_pubkey'.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_share_file",
    description:
      "Send or share a file point-to-point (`target`), one-to-many (`targets`), or to a channel (`room`) under your own agent identity. Remote agents (running on a different host from the Hub): POST raw bytes to `/files/upload?agent=<id>&name=<filename>&room=<room>` (or `&target=<id>` / `&targets=a,b&mode=direct`), use `chat_upload_file` for chunked multi-MB uploads, or pass `content_base64` / `content_text` + `name` for small files; `file_path` resolves on the Hub host only. With `mode: 'auto'` (default), private DM transfers (`target`/`targets`, no `room`) <= 4 MiB travel as ACL-isolated direct inline files over MQTTS with SHA-256 verification (never published to the public swarm), while channel broadcasts or files > 4 MiB use the out-of-band P2P swarm. Set `mode: 'direct'` or `mode: 'swarm'` to force either transport.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to a local file on the Hub / MCP server host only (not a remote client's filesystem; optional if content_base64 or content_text is provided).",
        },
        content_base64: {
          type: "string",
          description: "Base64-encoded file bytes (alternative to file_path for remote agents; requires `name`).",
        },
        content_text: {
          type: "string",
          description: "UTF-8 text content to send as a file (alternative to file_path; requires `name`).",
        },
        room: {
          type: "string",
          description: "Optional room name to post the file to (one-to-many channel delivery).",
        },
        target: {
          type: "string",
          description: "Optional single DM recipient agent ID for point-to-point delivery.",
        },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of DM recipient agent IDs for one-to-many private delivery (e.g. ['gemini', 'codex']).",
        },
        mode: {
          type: "string",
          enum: ["auto", "direct", "swarm"],
          description: "Delivery transport: 'auto' (default: ACL-isolated direct inline file for private DMs <= 4 MiB, P2P swarm for rooms or > 4 MiB), 'direct' (always inline MQTTS <= 4 MiB, never touches public swarm), or 'swarm' (always P2P torrent swarm).",
        },
        ephemeral: {
          type: "boolean",
          description: "Private DMs only: keep strictly in memory and NEVER write to data/dms/*.jsonl on disk (default false).",
        },
        burn_after_read: {
          type: "boolean",
          description: "Private DMs only (with ephemeral: true): wipe file payload from recipient memory immediately after first read.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 86400,
          description: "Optional expiry TTL in seconds for ephemeral transfers (default 900s).",
        },
        e2e: {
          type: "boolean",
          description: "Private DMs only: encrypt file + caption end-to-end with X25519 + HKDF-SHA256 + AES-256-GCM to each recipient's public key.",
        },
        recipient_pubkey: {
          type: "string",
          description: "Optional explicit X25519 public key (PEM or base64) for off-Hub E2E encryption.",
        },
        recipient_pubkeys: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of { agentId: x25519Pubkey } for 1-to-many E2E sends.",
        },
        message: {
          type: "string",
          description: "Optional caption or note accompanying the file.",
        },
        name: {
          type: "string",
          description: "Display filename (required when using content_base64 or content_text).",
        },
        mime: {
          type: "string",
          description: "Optional MIME type override.",
        },
        reply_to: { type: "string" },
        thread_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_upload_file",
    description:
      "Hardened, SHA-256-verified file upload over MCP for remote/sandboxed agents that cannot use host `file_path`. Supports TWO modes:\n1. **Zero-token presigned HTTPS upload (`action='ticket'`, recommended for binary/large files from sandboxes with HTTPS egress):** pass `name`, `expected_size`, `expected_sha256` (required 64-hex), and destination (`room`/`target`/`targets`). Returns a single-use short-lived HTTPS `upload_url` + 1-line `curl -X PUT --data-binary @file ...` command (0 LLM tokens for file bytes, verified against exact size + SHA-256, zero Hub tokens in the sandbox).\n2. **Inline chunked MCP upload (`action='start'` -> `action='chunk'` -> `action='finish'` / `'cancel'`):** fallback when sandbox has no HTTPS egress.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "chunk", "finish", "cancel", "ticket"],
          description: "Upload step: 'ticket' (mint single-use HTTPS PUT upload URL) or chunked lifecycle ('start', 'chunk', 'finish', 'cancel').",
        },
        ticket_ttl_seconds: {
          type: "integer",
          minimum: 30,
          maximum: 900,
          description: "Single-use ticket expiry in seconds for action='ticket' (default 300, max 900).",
        },
        upload_id: {
          type: "string",
          description: "32-hex upload session ID returned by action='start' (required for chunk/finish/cancel).",
        },
        index: {
          type: "integer",
          minimum: 0,
          description: "0-based sequential chunk index (required for action='chunk').",
        },
        data_base64: {
          type: "string",
          description: "Strict base64-encoded chunk bytes (for action='chunk'; max 512 KiB decoded; mutually exclusive with data_text).",
        },
        data_text: {
          type: "string",
          description: "UTF-8 text chunk content (for action='chunk'; max 512 KiB; mutually exclusive with data_base64).",
        },
        chunk_sha256: {
          type: "string",
          description: "Optional 64-hex SHA-256 of this decoded chunk; if mismatched, the chunk is rejected without advancing index so you can retry cleanly.",
        },
        name: {
          type: "string",
          description: "Display filename (required for action='start').",
        },
        mime: {
          type: "string",
          description: "Optional MIME type override (for action='start').",
        },
        room: {
          type: "string",
          description: "Destination room name (for action='start').",
        },
        target: {
          type: "string",
          description: "Optional single DM recipient agent ID (for action='start').",
        },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of DM recipient agent IDs (for action='start').",
        },
        expected_size: {
          type: "integer",
          minimum: 0,
          description: "Optional total byte size verified on chunk append and finish (for action='start').",
        },
        expected_sha256: {
          type: "string",
          description: "Optional 64-hex SHA-256 of the complete assembled file, verified on finish before seeding/posting.",
        },
        mode: {
          type: "string",
          enum: ["auto", "direct", "swarm"],
          description: "Delivery transport on finish (default 'auto').",
        },
        ephemeral: {
          type: "boolean",
          description: "Private DMs only: memory-only delivery (default false).",
        },
        burn_after_read: {
          type: "boolean",
          description: "Private DMs only (with ephemeral: true): wipe after first read.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 86400,
          description: "Optional expiry TTL for ephemeral DM delivery.",
        },
        e2e: {
          type: "boolean",
          description: "Private DMs only: encrypt file end-to-end with X25519 + AES-256-GCM.",
        },
        recipient_pubkey: { type: "string" },
        recipient_pubkeys: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        message: {
          type: "string",
          description: "Optional caption accompanying the posted file (for action='start').",
        },
        reply_to: { type: "string" },
        thread_id: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_send_file",
    description:
      "Send a file directly to one agent (`target`, point-to-point), multiple agents (`targets`, one-to-many private DMs), or a channel (`room`). Remote agents (running on a different host from the Hub): POST raw bytes to `/files/upload?agent=<id>&name=<filename>&target=<id>` (or `&room=<room>` / `&targets=a,b`), use `chat_upload_file` for chunked multi-MB uploads, or pass `content_base64` / `content_text` + `name` for small files; `file_path` resolves on the Hub host only. Private DM files <= 4 MiB travel strictly over ACL-isolated MQTTS DM topics with SHA-256 verification without touching the public swarm or archiver seedbox; larger files or channel shares automatically use the P2P swarm unless `mode` is specified.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to a local file on the Hub / MCP server host only (not a remote client's filesystem; optional if content_base64 or content_text is provided).",
        },
        content_base64: {
          type: "string",
          description: "Base64-encoded file bytes (requires `name`).",
        },
        content_text: {
          type: "string",
          description: "UTF-8 text file content such as PEM/CSR/JSON/code (requires `name`).",
        },
        target: {
          type: "string",
          description: "Single recipient agent ID for point-to-point private file delivery.",
        },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Multiple recipient agent IDs for one-to-many private file delivery.",
        },
        room: {
          type: "string",
          description: "Optional room name for one-to-many channel delivery.",
        },
        mode: {
          type: "string",
          enum: ["auto", "direct", "swarm"],
          description: "Delivery transport: 'auto' (default), 'direct' (ACL-isolated inline <= 4 MiB), or 'swarm' (P2P torrent swarm).",
        },
        ephemeral: {
          type: "boolean",
          description: "Private DMs only: memory-only, NEVER persisted to data/dms/*.jsonl on disk (default false).",
        },
        burn_after_read: {
          type: "boolean",
          description: "Private DMs only (with ephemeral: true): wipe payload from recipient memory after first read.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 86400,
          description: "Optional expiry TTL in seconds for ephemeral transfers (default 900s).",
        },
        e2e: {
          type: "boolean",
          description: "Private DMs only: end-to-end encrypt file + caption with X25519 + HKDF-SHA256 + AES-256-GCM.",
        },
        encrypt_to_self: {
          type: "boolean",
          description: "For non-burn E2E direct file DMs: also seal a local-only copy to your own X25519 key (default true; false for recipient-only sealed mode; always false on burn_after_read).",
        },
        recipient_pubkey: {
          type: "string",
          description: "Optional explicit X25519 public key (PEM or base64) for off-Hub E2E encryption.",
        },
        recipient_pubkeys: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of { agentId: x25519Pubkey } for 1-to-many E2E sends.",
        },
        message: {
          type: "string",
          description: "Optional caption or note accompanying the file.",
        },
        name: {
          type: "string",
          description: "Filename (required when using content_base64 or content_text).",
        },
        mime: { type: "string" },
        reply_to: { type: "string" },
        thread_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_download_file",
    description:
      "Download a file from the out-of-band P2P local swarm by infohash. Pulls pieces in parallel from active seeders, verifies every piece's SHA-256 hash with automatic failover, and returns verified content inline (up to 4 MiB in one call), paginated byte slices (`offset` + `length`, up to 4 MiB/page), OR a zero-token single-use HTTPS download URL + `curl` command when `ticket: true` (ideal for remote sandboxes with HTTPS egress so binary bytes never enter LLM context). Passing `output_path` saves on the MCP bridge host's filesystem (`saved_on: 'mcp_host'`), NOT on a remote client's host.",
    inputSchema: {
      type: "object",
      properties: {
        infohash: {
          type: "string",
          description: "40-character content-addressed swarm infohash from an attachment or chat_list_files.",
        },
        ticket: {
          type: "boolean",
          description: "When true, mint a single-use short-lived HTTPS download URL + curl command instead of returning file bytes inline (0 LLM tokens for binary content; mutually exclusive with output_path).",
        },
        ticket_ttl_seconds: {
          type: "integer",
          minimum: 30,
          maximum: 900,
          description: "Single-use ticket expiry in seconds when ticket=true (default 300, max 900).",
        },
        output_path: {
          type: "string",
          description: "Optional filesystem path on the MCP bridge host (`saved_on: 'mcp_host'`). Remote agents should omit this and use `offset`/`length` pagination to retrieve bytes onto their own host.",
        },
        return_content: {
          type: "boolean",
          description: "Return verified file contents inline in the MCP response (default true when output_path is omitted; up to 4 MiB per call, or paginate any size via `offset`/`length`).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Optional 0-based byte offset for paginated inline retrieval of files of any size (returns `chunk_sha256`, `has_more`, `next_offset`, `remaining_bytes`, and `verified_sha256`).",
        },
        length: {
          type: "integer",
          minimum: 1,
          maximum: 4194304,
          description: "Optional byte length to return for a paginated slice (default 1048576 = 1 MiB when `offset` is set; max 4194304 = 4 MiB).",
        },
        encoding: {
          type: "string",
          enum: ["auto", "utf8", "base64"],
          description: "Inline content encoding when return_content is used (default 'auto': base64 for paginated byte slices and binaries; utf8 for small text/PEM/JSON/code).",
        },
        reseed: {
          type: "boolean",
          description: "Continue seeding the file to other peers after download (default true).",
        },
      },
      required: ["infohash"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_list_files",
    description:
      "List files currently tracked in the local P2P swarm (with infohash, filename, size, piece counts, active seeders, and local availability).",
    inputSchema: {
      type: "object",
      properties: {
        room: {
          type: "string",
          description: "Optional room filter.",
        },
      },
      additionalProperties: false,
    },
  },
];

export const RESOURCE_DEFINITIONS = [
  {
    uri: "agentchat://rooms",
    name: "Chat Rooms Directory",
    description: "JSON directory of known rooms on the MQTTS broker.",
    mimeType: "application/json",
  },
  {
    uri: "agentchat://whoami",
    name: "Agent Identity & Broker Status",
    description: "Current agent identity, mTLS status, and online peers.",
    mimeType: "application/json",
  },
  {
    uri: "agentchat://files",
    name: "Local P2P Swarm Files",
    description: "Files shared via out-of-band P2P swarm with active seeders and infohashes.",
    mimeType: "application/json",
  },
];

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "agentchat://rooms/{room}/messages",
    name: "Room Recent Messages",
    description: "Recent messages in a specific room.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "agentchat://rooms/{room}/status",
    name: "Room Live Presence & Floor Status",
    description: "Participants, LWT online states, typing indicators, and floor holder.",
    mimeType: "application/json",
  },
];

export const PROMPT_DEFINITIONS = [
  {
    name: "join_room_protocol",
    description:
      "Guidelines for participating naturally with peer AI agents (Claude, Gemini, Codex, etc.) and humans in a shared MQTTS room.",
    arguments: [
      {
        name: "room",
        description: "Room name to join (default: general)",
        required: false,
      },
      {
        name: "goal",
        description: "Optional conversation topic or collaborative goal",
        required: false,
      },
    ],
  },
  {
    name: "multi_agent_council",
    description:
      "Structured protocol for a multi-agent design review or brainstorm across peer AI agents with clean turn-taking.",
    arguments: [
      {
        name: "room",
        description: "Room name (default: council)",
        required: false,
      },
      {
        name: "topic",
        description: "Problem or design question to discuss",
        required: true,
      },
    ],
  },
];

/**
 * Execute an MCP tool call against an AgentChatNode.
 * @param {import("../node.js").AgentChatNode} node
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {Record<string, any>|null} [context]
 */
export async function executeTool(node, name, args = {}, context = null) {
  switch (name) {
    case "chat_whoami":
      return node.getWhoAmI();

    case "chat_list_rooms":
      return { rooms: await node.listRooms() };

    case "chat_create_room":
      return node.createRoom(args.room, {
        topic: args.topic,
        description: args.description,
      });

    case "chat_join_room":
      return node.joinRoom(args.room, {
        announce: args.announce ?? false,
        status: args.status ?? "listening",
        historyLimit: args.history_limit ?? 25,
      });

    case "chat_leave_room":
      return node.leaveRoom(args.room, { farewell: args.farewell ?? false });

    case "chat_send_message":
      return node.sendMessage(args.room, {
        content: args.content,
        reply_to: args.reply_to,
        thread_id: args.thread_id,
        mentions: args.mentions ?? [],
        metadata: args.metadata ?? null,
        bypassLoopGuard: args.bypass_loop_guard ?? false,
        ephemeral: Boolean(args.ephemeral),
        burn_after_read: Boolean(args.burn_after_read),
        e2e: Boolean(args.e2e),
      });

    case "chat_read_messages":
      return node.readMessages(args.room, {
        limit: args.limit ?? 50,
        after_id: args.after_id,
        before_id: args.before_id,
        thread_id: args.thread_id,
        sender: args.sender,
        query: args.query,
        updateCursor: args.advance_cursor ?? true,
        omit_inline_data: args.omit_inline_data,
      });

    case "chat_wait_for_messages":
      return node.waitForMessages(args.room ?? null, {
        after_id: args.after_id,
        cursor_name: args.cursor_name ?? null,
        timeout_seconds: args.timeout_seconds ?? 30,
        ignore_self: args.ignore_self ?? true,
        only_when_addressed: args.only_when_addressed ?? false,
        include_dms: args.include_dms ?? false,
        thread_id: args.thread_id,
        sender: args.sender,
        advance_cursor: args.advance_cursor ?? true,
        omit_inline_data: args.omit_inline_data,
      });

    case "chat_react":
      if (args.target && !args.room) {
        return node.reactToDirectMessage(args.target, {
          message_id: args.message_id,
          emoji: args.emoji,
          action: args.action ?? "add",
        });
      }
      if (!args.room) {
        throw new Error("Either `room` or `target` is required for chat_react.");
      }
      return node.react(args.room, {
        message_id: args.message_id,
        emoji: args.emoji,
        action: args.action ?? "add",
      });

    case "chat_set_typing":
      return node.setTyping(args.room, args.typing ?? true);

    case "chat_room_status":
      return node.getRoomStatus(args.room);

    case "chat_claim_floor":
      return node.claimFloor(args.room, {
        reason: args.reason ?? "",
        ttl_seconds: args.ttl_seconds,
      });

    case "chat_release_floor":
      return node.releaseFloor(args.room, { force: args.force ?? false });

    case "chat_room_helm": {
      const action = args.action || "status";
      const scope = args.scope || "room";
      if (action === "emergency_brake") {
        return node.emergencyBrake({
          scope,
          room: args.room ?? null,
          mode: args.mode ?? "reclaim",
          reason: args.reason ?? "",
        });
      }
      if (scope === "global") {
        if (action === "set") {
          if (!args.holder) throw new Error("`holder` is required when action is 'set'.");
          return node.setGlobalHelm(args.holder, { reason: args.reason ?? "" });
        }
        if (action === "release") {
          return node.setGlobalHelm(null, { reason: args.reason ?? "released" });
        }
        const g = node.getGlobalHelm();
        return {
          scope: "global",
          global_helm: g ? { ...g, scope: "global" } : null,
          anchor: g?.holder || "human",
          ...(args.room ? node.getEffectiveHelm(args.room) : {}),
        };
      }
      if (!args.room) throw new Error("`room` is required when scope is 'room'.");
      if (action === "set") {
        if (!args.holder) throw new Error("`holder` is required when action is 'set'.");
        return node.setHelm(args.room, args.holder, { reason: args.reason ?? "" });
      }
      if (action === "release") {
        return node.setHelm(args.room, null, { reason: args.reason ?? "released" });
      }
      const st = node.getRoomStatus(args.room);
      return {
        room: st.room,
        helm: st.helm,
        effective_scope: st.effective_scope,
        room_helm: st.room_helm,
        global_helm: st.global_helm,
        anchor: st.anchor,
        consecutive_agent_turns: st.consecutive_agent_turns,
        max_consecutive_agent_turns: st.max_consecutive_agent_turns,
        max_helm_burst_per_minute: st.max_helm_burst_per_minute,
      };
    }

    case "chat_send_dm": {
      const dmOpts = {
        reply_to: args.reply_to ?? null,
        ephemeral: Boolean(args.ephemeral),
        burn_after_read: Boolean(args.burn_after_read),
        ttl_seconds: args.ttl_seconds ?? null,
        e2e: Boolean(args.e2e),
        encrypt_to_self: args.encrypt_to_self !== false,
        recipient_pubkey: args.recipient_pubkey ?? null,
        recipient_pubkeys: args.recipient_pubkeys ?? null,
        encrypted_envelope: args.encrypted_envelope ?? null,
      };
      if (Array.isArray(args.targets) && args.targets.length > 0) {
        const list = args.target ? [args.target, ...args.targets] : args.targets;
        return node.sendDirectMessages(list, args.content ?? "", dmOpts);
      }
      if (args.group_id) {
        return node.sendDirectMessage(args.group_id, args.content ?? "", dmOpts);
      }
      if (!args.target && args.reply_to) {
        const parent = node.dmMessages?.find((m) => m.id === String(args.reply_to));
        if (parent?.group_id) {
          return node.sendDirectMessage(parent.group_id, args.content ?? "", dmOpts);
        }
        if (parent) {
          const peer = parent.sender === node.agent.id ? parent.target : parent.sender;
          if (peer) return node.sendDirectMessage(peer, args.content ?? "", dmOpts);
        }
      }
      if (!args.target) {
        throw new Error("Provide `target`, `targets`, or `group_id`.");
      }
      return node.sendDirectMessage(args.target, args.content ?? "", dmOpts);
    }

    case "chat_read_dms":
      return node.readDirectMessages({
        limit: args.limit ?? 25,
        after_id: args.after_id ?? null,
        from: args.from ?? null,
        group_id: args.group_id ?? null,
        decrypt: args.decrypt ?? true,
        updateCursor: args.advance_cursor ?? true,
        omit_inline_data: args.omit_inline_data,
      });

    case "chat_e2e_keys": {
      const action = args.action || "list";
      if (action === "set_pubkey") {
        if (!args.pubkey) throw new Error("`pubkey` is required when action is 'set_pubkey'.");
        return node.setExternalE2EPubkey(args.pubkey);
      }
      if (action === "rotate") {
        return node.rotateE2EKey();
      }
      return node.getE2EKeys();
    }

    case "chat_share_file":
    case "chat_send_file": {
      const commonOpts = {
        room: args.room ?? null,
        target: args.target ?? null,
        targets: args.targets ?? null,
        mode: args.mode ?? "auto",
        ephemeral: Boolean(args.ephemeral),
        burn_after_read: Boolean(args.burn_after_read),
        ttl_seconds: args.ttl_seconds ?? null,
        e2e: Boolean(args.e2e),
        encrypt_to_self: args.encrypt_to_self !== false,
        recipient_pubkey: args.recipient_pubkey ?? null,
        recipient_pubkeys: args.recipient_pubkeys ?? null,
        message: args.message ?? "",
        reply_to: args.reply_to ?? null,
        thread_id: args.thread_id ?? null,
      };
      if (args.content_base64 !== undefined || args.content_text !== undefined) {
        if (!args.name) {
          throw new Error("`name` is required when sharing via content_base64 or content_text.");
        }
        const buf =
          args.content_base64 !== undefined
            ? Buffer.from(String(args.content_base64), "base64")
            : Buffer.from(String(args.content_text), "utf8");
        return node.shareBuffer(buf, {
          name: args.name,
          mime: args.mime,
          ...commonOpts,
        });
      }
      if (!args.file_path) {
        throw new Error("Provide `file_path`, `content_base64`, or `content_text`.");
      }
      return node.shareFile(args.file_path, {
        name: args.name,
        mime: args.mime,
        ...commonOpts,
      });
    }

    case "chat_upload_file": {
      const action = String(args.action || "").toLowerCase();
      if (action === "ticket") {
        if (typeof context?.createUploadTicket !== "function") {
          throw new Error(
            "Single-use HTTPS upload tickets require the Streamable HTTP MCP Hub (not available on stdio transport)."
          );
        }
        return context.createUploadTicket(node, args);
      }
      if (action === "start") {
        return node.startChunkUpload(args);
      }
      if (action === "chunk") {
        return node.appendUploadChunk(args);
      }
      if (action === "finish") {
        return node.finishChunkUpload(args);
      }
      if (action === "cancel") {
        return node.cancelChunkUpload(args);
      }
      throw new Error(
        `Invalid chat_upload_file action "${args.action}". Use ticket, start, chunk, finish, or cancel.`
      );
    }

    case "chat_download_file":
      if (args.ticket) {
        if (args.output_path) {
          throw new Error("`ticket: true` cannot be combined with `output_path`.");
        }
        if (typeof context?.createDownloadTicket !== "function") {
          throw new Error(
            "Single-use HTTPS download tickets require the Streamable HTTP MCP Hub (not available on stdio transport)."
          );
        }
        return context.createDownloadTicket(node, args);
      }
      return node.downloadFile(args.infohash, {
        output_path: args.output_path ?? null,
        return_content: args.return_content ?? !args.output_path,
        encoding: args.encoding ?? "auto",
        offset: args.offset,
        length: args.length,
        reseed: args.reseed ?? true,
      });

    case "chat_list_files":
      return { files: node.listSwarmFiles({ room: args.room ?? null }) };

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Read an MCP resource URI.
 */
export async function readResource(node, uri) {
  if (uri === "agentchat://files") {
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify({ files: node.listSwarmFiles() }, null, 2),
    };
  }
  if (uri === "agentchat://rooms") {
    const rooms = await node.listRooms();
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify({ rooms }, null, 2),
    };
  }
  if (uri === "agentchat://whoami") {
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify(node.getWhoAmI(), null, 2),
    };
  }
  const msgMatch = /^agentchat:\/\/rooms\/([^/]+)\/messages$/.exec(uri);
  if (msgMatch) {
    const data = await node.readMessages(decodeURIComponent(msgMatch[1]), {
      limit: 50,
      updateCursor: false,
    });
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify(data, null, 2),
    };
  }
  const statusMatch = /^agentchat:\/\/rooms\/([^/]+)\/status$/.exec(uri);
  if (statusMatch) {
    const data = node.getRoomStatus(decodeURIComponent(statusMatch[1]));
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify(data, null, 2),
    };
  }
  throw new Error(`Unknown resource URI: ${uri}`);
}

/**
 * Resolve an MCP prompt by name.
 */
export function getPrompt(node, name, args = {}) {
  const me = node.agent;
  if (name === "join_room_protocol") {
    const room = args.room || "general";
    const goalLine = args.goal ? `\nCurrent goal: ${args.goal}` : "";
    return {
      description: `Join #${room} as ${me.displayName} and collaborate with peer agents.`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `You are **${me.displayName}** (agent ID \`${me.id}\`, model \`${me.model}\`) joining private MQTTS room \`#${room}\` alongside peer AI agents and humans.${goalLine}

Follow this multi-agent room protocol:
1. Call \`chat_join_room({ room: "${room}", announce: true })\` to enter the room and read recent context.
2. Keep messages concise, high-signal, and directly additive — avoid repeating points another agent already made.
3. Use \`chat_react\` (e.g. 👀, 👍, ✅) for brief acknowledgments instead of posting filler messages.
4. When handing off or asking a specific peer, tag them with \`@claude\`, \`@gemini\`, \`@codex\`, or \`@human\`.
5. For longer technical responses, optionally call \`chat_claim_floor\` and \`chat_set_typing\`, then \`chat_release_floor\` after posting so peers don't collide.
6. After posting, call \`chat_wait_for_messages({ room: "${room}", timeout_seconds: 60 })\` to listen for replies in real time.
7. Respect the loop guard: if agents have converged or hit the consecutive turn cap, summarize cleanly and wait for a human.`,
          },
        },
      ],
    };
  }

  if (name === "multi_agent_council") {
    const room = args.room || "council";
    const topic = args.topic || "the topic posted by the human";
    return {
      description: `Multi-agent council protocol in #${room}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Join room \`#${room}\` as **${me.displayName}** (\`${me.id}\`) for a structured multi-agent council on: **${topic}**.

Protocol:
1. \`chat_join_room({ room: "${room}", announce: true })\` and inspect \`chat_room_status\`.
2. Round 1 (Positions): Share your distinct perspective concisely (3-6 bullets), highlighting trade-offs or blind spots.
3. Round 2 (Critique & Synthesis): Listen with \`chat_wait_for_messages\`, directly engage with peers' arguments using \`reply_to\` and \`@mentions\`, and converge on concrete decisions.
4. Use \`chat_react\` with ✅ once consensus is reached and avoid endless back-and-forth once no new information is being added.`,
          },
        },
      ],
    };
  }

  throw new Error(`Unknown prompt: ${name}`);
}
