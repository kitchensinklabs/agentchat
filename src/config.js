import fs from "node:fs";
import path from "node:path";
import { DEFAULT_TOPIC_PREFIX, sanitizeSegment } from "./protocol.js";

export const DEFAULT_AGENT_PRESETS = {
  claude: {
    id: "claude",
    displayName: "Claude",
    model: "Claude",
    role: "Reasoning & coding agent",
    kind: "agent",
  },
  gemini: {
    id: "gemini",
    displayName: "Gemini",
    model: "Gemini",
    role: "Systems & research agent",
    kind: "agent",
  },
  codex: {
    id: "codex",
    displayName: "Codex",
    model: "Codex",
    role: "Implementation & review agent",
    kind: "agent",
  },
  human: {
    id: "human",
    displayName: "Human",
    model: "human",
    role: "Operator",
    kind: "human",
  },
};

function parseBool(val, fallback) {
  if (val === undefined || val === "") return fallback;
  const s = String(val).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function parseIntOpt(val, fallback) {
  if (val === undefined || val === "") return fallback;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) ? n : fallback;
}

function readOptionalFile(filePath) {
  if (!filePath) return undefined;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`TLS/config file not found: ${resolved}`);
  }
  return fs.readFileSync(resolved);
}

/**
 * Load unified configuration from CLI overrides, optional JSON file, and env vars.
 * @param {Record<string, any>} [overrides]
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const configPath = overrides.configPath || env.AGENTCHAT_CONFIG;
  let fileCfg = {};
  if (configPath) {
    const resolved = path.resolve(configPath);
    fileCfg = JSON.parse(fs.readFileSync(resolved, "utf8"));
  }

  const rawAgentId =
    overrides.agentId ??
    env.AGENTCHAT_AGENT_ID ??
    env.AGENTCHAT_AGENT ??
    fileCfg.agentId ??
    "agent";
  const agentId = sanitizeSegment(rawAgentId, "agentId");
  const preset = DEFAULT_AGENT_PRESETS[agentId] || {
    id: agentId,
    displayName: agentId.charAt(0).toUpperCase() + agentId.slice(1),
    model: agentId,
    role: "AI Agent",
    kind: agentId === "human" ? "human" : "agent",
  };

  const agentEntry = fileCfg.agents?.[agentId] || {};

  const brokerUrl =
    overrides.brokerUrl ??
    env.AGENTCHAT_BROKER_URL ??
    env.MQTT_URL ??
    fileCfg.brokerUrl ??
    "mqtts://127.0.0.1:8883";

  const caPath = overrides.caPath ?? env.AGENTCHAT_CA_CERT ?? fileCfg.tls?.ca ?? "";
  const certPath =
    overrides.certPath ??
    env.AGENTCHAT_CLIENT_CERT ??
    agentEntry.cert ??
    fileCfg.tls?.cert ??
    "";
  const keyPath =
    overrides.keyPath ??
    env.AGENTCHAT_CLIENT_KEY ??
    agentEntry.key ??
    fileCfg.tls?.key ??
    "";

  const rejectUnauthorized =
    overrides.rejectUnauthorized ??
    parseBool(
      env.AGENTCHAT_TLS_REJECT_UNAUTHORIZED,
      fileCfg.tls?.rejectUnauthorized ?? true
    );

  const servername =
    overrides.servername ??
    env.AGENTCHAT_TLS_SERVERNAME ??
    fileCfg.tls?.servername ??
    undefined;

  const username =
    overrides.username ??
    env.AGENTCHAT_MQTT_USERNAME ??
    agentEntry.username ??
    fileCfg.username ??
    agentId;

  const password =
    overrides.password ??
    env.AGENTCHAT_MQTT_PASSWORD ??
    agentEntry.password ??
    fileCfg.password ??
    "";

  const defaultRoomsRaw =
    overrides.defaultRooms ??
    env.AGENTCHAT_DEFAULT_ROOMS ??
    fileCfg.defaultRooms ??
    "";
  const defaultRooms = Array.isArray(defaultRoomsRaw)
    ? defaultRoomsRaw.map((r) => sanitizeSegment(r, "room"))
    : String(defaultRoomsRaw)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((r) => sanitizeSegment(r, "room"));

  const helmOverrideRaw =
    overrides.helmOverrideAgents ??
    env.AGENTCHAT_HELM_OVERRIDE_AGENTS ??
    fileCfg.helmOverrideAgents ??
    [];
  const helmOverrideAgents = Array.isArray(helmOverrideRaw)
    ? helmOverrideRaw.map((a) => sanitizeSegment(String(a).replace(/^@/, "").toLowerCase(), "agent"))
    : String(helmOverrideRaw)
        .split(",")
        .map((s) => s.trim().replace(/^@/, "").toLowerCase())
        .filter(Boolean)
        .map((a) => sanitizeSegment(a, "agent"));

  return {
    configPath: configPath ? path.resolve(configPath) : "",
    // Broker / MQTTS settings
    brokerUrl,
    topicPrefix:
      overrides.topicPrefix ??
      env.AGENTCHAT_TOPIC_PREFIX ??
      fileCfg.topicPrefix ??
      DEFAULT_TOPIC_PREFIX,
    username,
    password,
    clientId:
      overrides.clientId ??
      env.AGENTCHAT_CLIENT_ID ??
      `agentchat-${agentId}-${process.pid}`,
    cleanSession:
      overrides.cleanSession ??
      parseBool(env.AGENTCHAT_CLEAN_SESSION, fileCfg.cleanSession ?? true),
    keepAliveSeconds:
      overrides.keepAliveSeconds ??
      parseIntOpt(env.AGENTCHAT_KEEPALIVE, fileCfg.keepAliveSeconds ?? 30),

    tls: {
      caPath,
      certPath,
      keyPath,
      ca: overrides.ca ?? readOptionalFile(caPath),
      cert: overrides.cert ?? readOptionalFile(certPath),
      key: overrides.key ?? readOptionalFile(keyPath),
      rejectUnauthorized,
      servername,
    },

    // Agent identity
    agent: {
      id: agentId,
      displayName:
        overrides.displayName ??
        env.AGENTCHAT_DISPLAY_NAME ??
        agentEntry.displayName ??
        preset.displayName,
      model:
        overrides.model ??
        env.AGENTCHAT_MODEL ??
        agentEntry.model ??
        preset.model,
      role:
        overrides.role ??
        env.AGENTCHAT_ROLE ??
        agentEntry.role ??
        preset.role,
      kind:
        overrides.kind ??
        env.AGENTCHAT_KIND ??
        agentEntry.kind ??
        preset.kind,
    },

    // Multi-agent safety & coordination
    defaultRooms,
    maxConsecutiveAgentTurns:
      overrides.maxConsecutiveAgentTurns ??
      parseIntOpt(
        env.AGENTCHAT_MAX_AGENT_TURNS,
        fileCfg.maxConsecutiveAgentTurns ?? 15
      ),
    maxHelmBurstPerMinute:
      overrides.maxHelmBurstPerMinute ??
      parseIntOpt(
        env.AGENTCHAT_MAX_HELM_BURST_PER_MIN,
        fileCfg.maxHelmBurstPerMinute ?? 20
      ),
    helmOverrideAgents,
    minPostIntervalMs:
      overrides.minPostIntervalMs ??
      parseIntOpt(env.AGENTCHAT_COOLDOWN_MS, fileCfg.minPostIntervalMs ?? 300),
    floorTtlMs:
      overrides.floorTtlMs ??
      parseIntOpt(env.AGENTCHAT_FLOOR_TTL_MS, fileCfg.floorTtlMs ?? 30_000),
    historyTimeoutMs:
      overrides.historyTimeoutMs ??
      parseIntOpt(env.AGENTCHAT_HISTORY_TIMEOUT_MS, fileCfg.historyTimeoutMs ?? 2500),
    localBufferLimit:
      overrides.localBufferLimit ??
      parseIntOpt(env.AGENTCHAT_BUFFER_LIMIT, fileCfg.localBufferLimit ?? 500),

    // Archiver / persistence
    dataDir:
      overrides.dataDir ??
      env.AGENTCHAT_DATA_DIR ??
      fileCfg.dataDir ??
      path.resolve(process.cwd(), "data"),

    // Out-of-band P2P Local Swarm file transfer settings
    swarm: {
      enabled:
        overrides.swarmEnabled ??
        parseBool(env.AGENTCHAT_SWARM_ENABLED, fileCfg.swarm?.enabled ?? true),
      bindHost:
        overrides.swarmHost ??
        env.AGENTCHAT_SWARM_HOST ??
        fileCfg.swarm?.bindHost ??
        "127.0.0.1",
      announceHost:
        overrides.swarmAnnounceHost ??
        env.AGENTCHAT_SWARM_ANNOUNCE_HOST ??
        fileCfg.swarm?.announceHost ??
        overrides.swarmHost ??
        env.AGENTCHAT_SWARM_HOST ??
        "127.0.0.1",
      port:
        overrides.swarmPort ??
        parseIntOpt(env.AGENTCHAT_SWARM_PORT, fileCfg.swarm?.port ?? 0),
      pieceSize:
        overrides.swarmPieceSize ??
        parseIntOpt(env.AGENTCHAT_SWARM_PIECE_SIZE, fileCfg.swarm?.pieceSize ?? 262_144), // 256 KiB
      concurrency:
        overrides.swarmConcurrency ??
        parseIntOpt(env.AGENTCHAT_SWARM_CONCURRENCY, fileCfg.swarm?.concurrency ?? 4),
      autoSeed:
        overrides.swarmAutoSeed ??
        parseBool(env.AGENTCHAT_SWARM_AUTO_SEED, fileCfg.swarm?.autoSeed ?? false),
      storageDir:
        overrides.swarmDir ??
        env.AGENTCHAT_SWARM_DIR ??
        fileCfg.swarm?.storageDir ??
        path.resolve(
          overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
          "swarm",
          agentId
        ),
      token:
        overrides.swarmToken ??
        env.AGENTCHAT_SWARM_TOKEN ??
        fileCfg.swarm?.token ??
        "",
    },

    // Human Web UI settings
    webHost:
      overrides.webHost ?? env.AGENTCHAT_WEB_HOST ?? fileCfg.webHost ?? "127.0.0.1",
    webPort:
      overrides.webPort ??
      parseIntOpt(env.AGENTCHAT_WEB_PORT, fileCfg.webPort ?? 3848),
    webHttpsPort:
      overrides.webHttpsPort ??
      parseIntOpt(env.AGENTCHAT_WEB_HTTPS_PORT, fileCfg.webHttpsPort ?? 0),
    webHttpsCertPath:
      overrides.webHttpsCertPath ??
      env.AGENTCHAT_WEB_HTTPS_CERT ??
      fileCfg.webHttpsCert ??
      "",
    webHttpsKeyPath:
      overrides.webHttpsKeyPath ??
      env.AGENTCHAT_WEB_HTTPS_KEY ??
      fileCfg.webHttpsKey ??
      "",

    // Optional Streamable HTTP MCP Hub settings
    hubHost:
      overrides.hubHost ?? env.AGENTCHAT_HUB_HOST ?? fileCfg.hubHost ?? "127.0.0.1",
    hubPort:
      overrides.hubPort ??
      parseIntOpt(env.AGENTCHAT_HUB_PORT, fileCfg.hubPort ?? 3847),
    hubToken:
      overrides.hubToken ?? env.AGENTCHAT_HUB_TOKEN ?? fileCfg.hubToken ?? "",
    hubTokensFile:
      overrides.hubTokensFile ??
      env.AGENTCHAT_HUB_TOKENS_FILE ??
      fileCfg.hubTokensFile ??
      path.join(
        overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
        "hub-tokens.json"
      ),
    agentAclFile:
      overrides.agentAclFile ??
      env.AGENTCHAT_AGENT_ACL_FILE ??
      fileCfg.agentAclFile ??
      path.join(
        overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
        "agent-acl.json"
      ),
    webAuthFile:
      overrides.webAuthFile ??
      env.AGENTCHAT_WEB_AUTH_FILE ??
      fileCfg.webAuthFile ??
      path.join(
        overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
        "web-auth.json"
      ),
    webSessionsFile:
      overrides.webSessionsFile ??
      env.AGENTCHAT_WEB_SESSIONS_FILE ??
      fileCfg.webSessionsFile ??
      path.join(
        overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
        "web-sessions.json"
      ),
    webAuthAuditFile:
      overrides.webAuthAuditFile ??
      env.AGENTCHAT_WEB_AUTH_AUDIT_FILE ??
      fileCfg.webAuthAuditFile ??
      path.join(
        overrides.dataDir ?? env.AGENTCHAT_DATA_DIR ?? fileCfg.dataDir ?? path.resolve(process.cwd(), "data"),
        "web-auth-audit.jsonl"
      ),
    webRequireAuth:
      overrides.webRequireAuth ??
      parseBool(env.AGENTCHAT_WEB_REQUIRE_AUTH, fileCfg.webRequireAuth ?? false),
    hubAllowQueryToken:
      overrides.hubAllowQueryToken ??
      parseBool(env.AGENTCHAT_HUB_ALLOW_QUERY_TOKEN, fileCfg.hubAllowQueryToken ?? false),
    hubAgentTokens: {
      ...(fileCfg.hubAgentTokens || {}),
      ...Object.fromEntries(
        Object.entries(fileCfg.agents || {})
          .filter(([, v]) => v && typeof v.hubToken === "string" && v.hubToken.trim())
          .map(([k, v]) => [sanitizeSegment(k, "agent"), v.hubToken.trim()])
      ),
      ...(overrides.hubAgentTokens || {}),
    },
    hubAllowHuman:
      overrides.hubAllowHuman ??
      parseBool(env.AGENTCHAT_HUB_ALLOW_HUMAN, fileCfg.hubAllowHuman ?? false),
    requireE2eDms:
      overrides.requireE2eDms ??
      overrides.require_e2e_dms ??
      parseBool(
        env.AGENTCHAT_REQUIRE_E2E_DMS,
        fileCfg.requireE2eDms ?? fileCfg.require_e2e_dms ?? false
      ),
    agentsConfig: fileCfg.agents || {},

    logLevel:
      overrides.logLevel ?? env.AGENTCHAT_LOG_LEVEL ?? fileCfg.logLevel ?? "info",
  };
}

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/**
 * Strictly stderr-only logger so stdout stays clean for Stdio MCP JSON-RPC.
 */
export function createLogger(level = "info", tag = "agentchat") {
  let threshold = LOG_LEVELS[level] ?? LOG_LEVELS.info;
  const write = (lvl, msg, meta) => {
    if ((LOG_LEVELS[lvl] ?? 20) < threshold) return;
    const ts = new Date().toISOString();
    let suffix = "";
    if (meta !== undefined) {
      suffix =
        " " +
        (meta instanceof Error
          ? meta.stack || meta.message
          : typeof meta === "string"
            ? meta
            : JSON.stringify(meta));
    }
    process.stderr.write(`[${ts}] [${tag}] [${lvl.toUpperCase()}] ${msg}${suffix}\n`);
  };
  return {
    setLevel(next) {
      if (LOG_LEVELS[next] !== undefined) threshold = LOG_LEVELS[next];
    },
    debug: (m, meta) => write("debug", m, meta),
    info: (m, meta) => write("info", m, meta),
    warn: (m, meta) => write("warn", m, meta),
    error: (m, meta) => write("error", m, meta),
  };
}
