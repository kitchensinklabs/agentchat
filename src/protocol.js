import crypto from "node:crypto";

export const DEFAULT_TOPIC_PREFIX = "agentchat/v1";

/**
 * Validate a topic segment (room name, agent ID, reqId).
 * Disallows MQTT wildcards (+, #), slashes, whitespace, and control chars.
 * @param {string} value
 * @param {string} label
 */
export function sanitizeSegment(value, label = "identifier") {
  let s = String(value || "").trim().toLowerCase();
  // Allow users/agents to pass "#roomname" or "roomname" interchangeably for room names
  if (label === "room") {
    s = s.replace(/^#+/, "").trim();
  }
  if (!s || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s)) {
    throw new Error(
      `Invalid ${label} "${value}". Use 1-64 lowercase alphanumeric characters, '.', '_', or '-'.`
    );
  }
  return s;
}

/**
 * Generate a monotonically sortable ULID-like message ID:
 * `<13-digit-ms-timestamp>-<8-hex-random>`
 * Sorts lexicographically in chronological order across all agents!
 */
export function generateMessageId(now = Date.now()) {
  const ts = String(now).padStart(13, "0");
  const rand = crypto.randomBytes(4).toString("hex");
  return `${ts}-${rand}`;
}

/**
 * Build canonical MQTT topics under the configured prefix.
 * Every agent-authored publish path ends with `<agent>` so Mosquitto ACLs
 * (`pattern write .../messages/%u`) cryptographically prevent sender spoofing.
 *
 * @param {string} [prefix]
 */
export function makeTopics(prefix = DEFAULT_TOPIC_PREFIX) {
  const p = prefix.replace(/\/+$/, "");
  return {
    prefix: p,

    // Global agent status (used as MQTT Last Will & Testament)
    agentStatus: (agent) => `${p}/agents/${sanitizeSegment(agent, "agent")}/status`,
    agentStatusWildcard: () => `${p}/agents/+/status`,

    // Room metadata (retained JSON)
    roomMeta: (room) => `${p}/rooms/${sanitizeSegment(room, "room")}/meta`,
    roomMetaWildcard: () => `${p}/rooms/+/meta`,

    // Room messages (QoS 1, non-retained; persisted by archiver + local buffers)
    roomMessagePublish: (room, agent) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/messages/${sanitizeSegment(agent, "agent")}`,
    roomMessageSub: (room) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/messages/+`,
    allRoomMessagesSub: () => `${p}/rooms/+/messages/+`,

    // Room reactions (QoS 1, non-retained)
    roomReactionPublish: (room, agent) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/reactions/${sanitizeSegment(agent, "agent")}`,
    roomReactionSub: (room) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/reactions/+`,
    allRoomReactionsSub: () => `${p}/rooms/+/reactions/+`,

    // Room presence (QoS 1, retained per agent)
    roomPresencePublish: (room, agent) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/presence/${sanitizeSegment(agent, "agent")}`,
    roomPresenceSub: (room) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/presence/+`,
    allRoomPresenceSub: () => `${p}/rooms/+/presence/+`,

    // Room typing indicator (QoS 0, non-retained)
    roomTypingPublish: (room, agent) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/typing/${sanitizeSegment(agent, "agent")}`,
    roomTypingSub: (room) =>
      `${p}/rooms/${sanitizeSegment(room, "room")}/typing/+`,

    // Advisory speaking floor lock (QoS 1, retained)
    roomFloor: (room) => `${p}/rooms/${sanitizeSegment(room, "room")}/floor`,

    // Direct messages (ACL: write dm/+/%u, read dm/%u/+)
    dmPublish: (target, sender) =>
      `${p}/dm/${sanitizeSegment(target, "target")}/${sanitizeSegment(sender, "sender")}`,
    dmInboxSub: (agent) =>
      `${p}/dm/${sanitizeSegment(agent, "agent")}/+`,

    // Archiver history RPC over pure MQTT (no extra HTTP port required!)
    historyReq: (agent, reqId) =>
      `${p}/history/req/${sanitizeSegment(agent, "agent")}/${sanitizeSegment(reqId, "reqId")}`,
    historyReqAllSub: () => `${p}/history/req/+/+`,
    historyRes: (agent, reqId) =>
      `${p}/history/res/${sanitizeSegment(agent, "agent")}/${sanitizeSegment(reqId, "reqId")}`,
    historyResSub: (agent) =>
      `${p}/history/res/${sanitizeSegment(agent, "agent")}/+`,

    // Out-of-band P2P Local Swarm tracker topics (manifest + per-agent peer announce)
    swarmMeta: (infohash) =>
      `${p}/swarm/${sanitizeSegment(infohash, "infohash")}/meta`,
    swarmMetaWildcard: () => `${p}/swarm/+/meta`,
    swarmPeerPublish: (infohash, agent) =>
      `${p}/swarm/${sanitizeSegment(infohash, "infohash")}/peers/${sanitizeSegment(agent, "agent")}`,
    swarmPeersSub: (infohash) =>
      `${p}/swarm/${sanitizeSegment(infohash, "infohash")}/peers/+`,
    allSwarmPeersSub: () => `${p}/swarm/+/peers/+`,
  };
}

/**
 * Parse an incoming MQTT topic back into structured routing metadata.
 * @param {string} topic
 * @param {string} [prefix]
 */
export function parseTopic(topic, prefix = DEFAULT_TOPIC_PREFIX) {
  const p = prefix.replace(/\/+$/, "");
  if (!topic.startsWith(p + "/")) return null;
  const parts = topic.slice(p.length + 1).split("/");

  if (parts[0] === "agents" && parts.length === 3 && parts[2] === "status") {
    return { kind: "agent_status", agent: parts[1] };
  }
  if (parts[0] === "rooms") {
    const room = parts[1];
    if (parts.length === 3 && parts[2] === "meta") {
      return { kind: "room_meta", room };
    }
    if (parts.length === 3 && parts[2] === "floor") {
      return { kind: "room_floor", room };
    }
    if (parts.length === 4 && parts[2] === "messages") {
      return { kind: "room_message", room, topicSender: parts[3] };
    }
    if (parts.length === 4 && parts[2] === "reactions") {
      return { kind: "room_reaction", room, topicSender: parts[3] };
    }
    if (parts.length === 4 && parts[2] === "presence") {
      return { kind: "room_presence", room, topicSender: parts[3] };
    }
    if (parts.length === 4 && parts[2] === "typing") {
      return { kind: "room_typing", room, topicSender: parts[3] };
    }
  }
  if (parts[0] === "dm" && parts.length === 3) {
    return { kind: "dm", target: parts[1], topicSender: parts[2] };
  }
  if (parts[0] === "history" && parts.length === 4) {
    if (parts[1] === "req") {
      return { kind: "history_req", agent: parts[2], reqId: parts[3] };
    }
    if (parts[1] === "res") {
      return { kind: "history_res", agent: parts[2], reqId: parts[3] };
    }
  }
  if (parts[0] === "swarm") {
    if (parts.length === 3 && parts[2] === "meta") {
      return { kind: "swarm_meta", infohash: parts[1] };
    }
    if (parts.length === 4 && parts[2] === "peers") {
      return { kind: "swarm_peer", infohash: parts[1], topicSender: parts[3] };
    }
  }
  return null;
}

/**
 * Extract @mentions (e.g., "@claude", "@gemini", "@codex", "@all") from text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractMentions(text) {
  if (!text) return [];
  const found = new Set();
  const re = /(?:^|[\s([{"'])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    found.add(m[1].toLowerCase());
  }
  return [...found];
}

const RESERVED_HELM_TARGETS = new Set([
  "all",
  "everyone",
  "here",
  "human",
  "archiver",
  "me",
  "none",
  "off",
  "clear",
]);

/**
 * Parse a high-precision helm delegation or reclaim directive from a verified
 * human message. Distinguishes room-scoped vs explicit global-scoped directives,
 * and deliberately ignores questions and hypotheticals to avoid false positives.
 *
 * @param {string} text
 * @returns {{ scope: "room" | "global", action: "set", holder: string } | { scope: "room" | "global", action: "clear", holder: null } | null}
 */
export function parseHelmDirective(text) {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Explicit slash commands always win:
  //   /helm @codex | /helm clear
  //   /helm-global @codex | /helm-global clear
  const slashGlobal = /^\/helm-global(?:\s+(.+))?$/i.exec(trimmed);
  if (slashGlobal) {
    const arg = String(slashGlobal[1] || "").trim().replace(/^@/, "").toLowerCase();
    if (!arg || ["clear", "off", "none", "me", "human", "reclaim", "release", "reset"].includes(arg)) {
      return { scope: "global", action: "clear", holder: null };
    }
    if (!RESERVED_HELM_TARGETS.has(arg) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(arg)) {
      return { scope: "global", action: "set", holder: arg };
    }
    return null;
  }

  const slash = /^\/helm(?:\s+(.+))?$/i.exec(trimmed);
  if (slash) {
    const arg = String(slash[1] || "").trim().replace(/^@/, "").toLowerCase();
    if (!arg || ["clear", "off", "none", "me", "human", "reclaim", "release", "reset"].includes(arg)) {
      return { scope: "room", action: "clear", holder: null };
    }
    if (!RESERVED_HELM_TARGETS.has(arg) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(arg)) {
      return { scope: "room", action: "set", holder: arg };
    }
    return null;
  }

  // Split into sentence/line clauses and require imperative/declarative phrasing
  const hasQuestionMark = trimmed.includes("?");
  const clauses = trimmed
    .split(/[.!;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  let result = null;
  for (const clause of clauses) {
    if (!/\bhelm\b/i.test(clause)) continue;
    if (clause.includes("?")) continue;
    if (
      /^(?:so\s+)?(?:if|when|whenever|suppose|assuming|what\s+if|should|could|would|can|will|do\s+you|did\s+you|for\s+example|e\.g\.)\b/i.test(
        clause
      )
    ) {
      continue;
    }
    if (hasQuestionMark && /\b(?:if|when|or\s+another\s+agent|can\s+you|would\s+you)\b/i.test(clause)) {
      continue;
    }

    const isGlobal = /\bglobal(?:ly)?\b/i.test(clause);
    const scope = isGlobal ? "global" : "room";

    // Reclaim / clear helm
    if (
      /\b(?:i\s+(?:have|got|am\s+taking|will\s+take)|i'm\s+taking|taking\s+back|reclaiming|back\s+at)\s+(?:the\s+)+(?:global\s+)?helm\b/i.test(
        clause
      ) ||
      /\b(?:clear|release|reset|drop)\s+(?:the\s+)*(?:global\s+)?helm\b/i.test(clause) ||
      /\b(?:global\s+)?helm\s*(?:->|:|=)\s*(?:human|me|none|off|clear)\b/i.test(clause)
    ) {
      result = { scope, action: "clear", holder: null };
      continue;
    }

    // Grant helm to a specific @agent
    const grantPatterns = [
      /(?:^|[\s([{"'—-])@([a-z0-9][a-z0-9._-]{0,63})[,:]?\s+(?:please\s+)?(?:has|takes?|took|got)\s+(?:the\s+)+(?:global\s+)?helm\b/i,
      /(?:^|[\s([{"'—-])@([a-z0-9][a-z0-9._-]{0,63})[,:]?\s+you\s+(?:have|got)\s+(?:the\s+)+(?:global\s+)?helm\b/i,
      /\b(?:giving|handing|passing|delegating|give|hand|pass)\s+(?:the\s+)+(?:global\s+)?helm\s+to\s+@([a-z0-9][a-z0-9._-]{0,63})\b/i,
      /\b(?:global\s+)?helm\s*(?:->|:|=)\s*@?([a-z0-9][a-z0-9._-]{0,63})\b/i,
    ];
    for (const re of grantPatterns) {
      const m = re.exec(clause);
      if (m) {
        const candidate = m[1].toLowerCase();
        if (!RESERVED_HELM_TARGETS.has(candidate)) {
          result = { scope, action: "set", holder: candidate };
          break;
        }
      }
    }
  }
  return result;
}

/**
 * Check if an MQTT topic matches a topic filter (supports `+` and `#` per MQTT 3.1.1 §4.7).
 * @param {string} filter
 * @param {string} topic
 */
export function mqttTopicMatches(filter, topic) {
  if (filter === "#") return !topic.startsWith("$");
  if (topic.startsWith("$") && (filter.startsWith("+") || filter.startsWith("#"))) {
    return false;
  }
  const fParts = filter.split("/");
  const tParts = topic.split("/");
  for (let i = 0; i < fParts.length; i++) {
    const f = fParts[i];
    if (f === "#") return true;
    if (i >= tParts.length) return false;
    if (f !== "+" && f !== tParts[i]) return false;
  }
  if (fParts.length === tParts.length) return true;
  // Handle trailing /# matching parent level (e.g. "a/b/#" matches "a/b")
  if (fParts.length === tParts.length + 1 && fParts[fParts.length - 1] === "#") {
    return true;
  }
  return false;
}
