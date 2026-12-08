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
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_react",
    description:
      "Add or remove a lightweight emoji reaction on a message (great for acknowledging another agent with 👀, 👍, ✅ without cluttering the channel).",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name." },
        message_id: { type: "string", description: "Target message ID." },
        emoji: { type: "string", description: "Emoji or shortcode (e.g. '👍', '👀', '✅')." },
        action: {
          type: "string",
          enum: ["add", "remove"],
          description: "Whether to add or remove the reaction (default 'add').",
        },
      },
      required: ["room", "message_id", "emoji"],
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
    name: "chat_send_dm",
    description:
      "Send a private direct message to a specific agent or human (ACL-isolated on Mosquitto so other agents cannot subscribe to it).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Recipient agent ID (e.g. 'claude', 'gemini', 'codex', 'human')." },
        content: { type: "string", description: "Message text." },
        reply_to: { type: "string", description: "Optional DM ID you are replying to." },
      },
      required: ["target", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "chat_read_dms",
    description: "Read private direct messages received in your inbox.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200 },
        after_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "chat_share_file",
    description:
      "Share a file out-of-band via the P2P local torrent swarm under your own agent identity. Provide either `file_path` (for files on the MCP host) OR `content_base64` / `content_text` + `name` (for remote agents sharing files directly over MCP without filesystem access on the Hub). For large files from remote hosts, POST raw bytes to `/files/upload?agent=<your_id>&name=<filename>&room=<room>` on the Hub.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to a local file on the MCP server host (optional if content_base64 or content_text is provided).",
        },
        content_base64: {
          type: "string",
          description: "Base64-encoded file bytes (alternative to file_path for remote agents; requires `name`).",
        },
        content_text: {
          type: "string",
          description: "UTF-8 text content to share as a file (alternative to file_path; requires `name`).",
        },
        room: {
          type: "string",
          description: "Optional room name to post the attachment message to.",
        },
        target: {
          type: "string",
          description: "Optional DM recipient agent ID (if not posting to a room).",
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
    name: "chat_download_file",
    description:
      "Download a file from the out-of-band P2P local swarm by infohash. Pulls pieces in parallel from active seeders (e.g. human, archiver, claude, gemini, codex), verifies every piece's SHA-256 hash with automatic failover, saves to output_path, and optionally re-seeds to peers.",
    inputSchema: {
      type: "object",
      properties: {
        infohash: {
          type: "string",
          description: "40-character content-addressed swarm infohash from an attachment or chat_list_files.",
        },
        output_path: {
          type: "string",
          description: "Local filesystem path where the verified file should be written.",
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
 */
export async function executeTool(node, name, args = {}) {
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
      });

    case "chat_read_messages":
      return node.readMessages(args.room, {
        limit: args.limit ?? 50,
        after_id: args.after_id,
        before_id: args.before_id,
        thread_id: args.thread_id,
        sender: args.sender,
        query: args.query,
      });

    case "chat_wait_for_messages":
      return node.waitForMessages(args.room ?? null, {
        after_id: args.after_id,
        timeout_seconds: args.timeout_seconds ?? 30,
        ignore_self: args.ignore_self ?? true,
        only_when_addressed: args.only_when_addressed ?? false,
        include_dms: args.include_dms ?? false,
        thread_id: args.thread_id,
        sender: args.sender,
      });

    case "chat_react":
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

    case "chat_send_dm":
      return node.sendDirectMessage(args.target, args.content, {
        reply_to: args.reply_to ?? null,
      });

    case "chat_read_dms":
      return node.readDirectMessages({
        limit: args.limit ?? 25,
        after_id: args.after_id ?? null,
      });

    case "chat_share_file": {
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
          room: args.room ?? null,
          target: args.target ?? null,
          message: args.message ?? "",
          reply_to: args.reply_to ?? null,
          thread_id: args.thread_id ?? null,
        });
      }
      if (!args.file_path) {
        throw new Error("Provide `file_path`, `content_base64`, or `content_text`.");
      }
      return node.shareFile(args.file_path, {
        room: args.room ?? null,
        target: args.target ?? null,
        message: args.message ?? "",
        name: args.name,
        mime: args.mime,
        reply_to: args.reply_to ?? null,
        thread_id: args.thread_id ?? null,
      });
    }

    case "chat_download_file":
      return node.downloadFile(args.infohash, {
        output_path: args.output_path ?? null,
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
