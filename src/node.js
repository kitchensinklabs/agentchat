import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decryptE2EPayload,
  E2E_ALGORITHM,
  encryptE2EPayload,
  generateX25519Keypair,
  loadOrCreateAgentE2EKeypair,
  parseX25519PublicKey,
} from "./crypto/e2e.js";
import { MqttClient } from "./mqtt/client.js";
import {
  extractMentions,
  generateMessageId,
  makeTopics,
  parseHelmDirective,
  parseTopic,
  sanitizeSegment,
} from "./protocol.js";
import { guessMimeType, LocalSwarm } from "./transfer/swarm.js";

const MAX_DIRECT_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB max for inline MQTTS direct file delivery
const CHUNK_UPLOAD_MAX_CHUNK_BYTES = 512 * 1024; // 512 KiB max decoded chunk (fits inside 1 MiB MCP gateway cap)
const CHUNK_UPLOAD_MAX_CHUNKS = 256;
const CHUNK_UPLOAD_MAX_CONCURRENT = 2;
const CHUNK_UPLOAD_IDLE_TTL_MS = 5 * 60 * 1000; // 5 min idle auto-reaper
const CHUNK_UPLOAD_RESTRICTED_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB per file for ACL-restricted/public-gateway agents
const CHUNK_UPLOAD_INTERNAL_MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB per file for unrestricted internal agents
const CHUNK_UPLOAD_RESTRICTED_HOURLY_QUOTA = 50 * 1024 * 1024; // 50 MiB/hr rolling quota for restricted agents
const CHUNK_UPLOAD_INTERNAL_HOURLY_QUOTA = 500 * 1024 * 1024; // 500 MiB/hr rolling quota for unrestricted agents
const CHUNK_UPLOAD_QUOTA_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function sanitizeUploadFilename(rawName) {
  const cleaned = path.basename(String(rawName || "").replace(/[\x00-\x1f\x7f]/g, "").trim());
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("A valid non-empty `name` filename is required.");
  }
  if (cleaned.length > 200) {
    throw new Error("Filename exceeds 200 characters.");
  }
  return cleaned;
}

function normalizeOptionalSha256(val, fieldName = "expected_sha256") {
  if (val === undefined || val === null || val === "") return null;
  const s = String(val).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(s)) {
    throw new Error(`${fieldName} must be a 64-character lowercase hex SHA-256 digest.`);
  }
  return s;
}

function decodeStrictBase64(raw) {
  const cleaned = String(raw ?? "").replace(/\s+/g, "");
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 encoding in `data_base64` (non-base64 characters or truncated padding).");
  }
  return Buffer.from(cleaned, "base64");
}
const TEXT_EXTS = new Set([
  ".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".xml", ".csv", ".log",
  ".pem", ".crt", ".csr", ".key", ".pub", ".conf", ".ini", ".env", ".sh", ".bash",
  ".js", ".mjs", ".cjs", ".ts", ".py", ".rs", ".go", ".c", ".h", ".cpp", ".html", ".css", ".svg",
]);

function isTextLikeFile(mime, name) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("text/") || m === "application/json" || m === "application/xml" || m === "application/x-pem-file") {
    return true;
  }
  const ext = path.extname(String(name || "")).toLowerCase();
  return TEXT_EXTS.has(ext);
}

/**
 * Core MQTTS participant node for an AI agent (Claude, Gemini, Codex, etc.) or human.
 * Manages MQTT connection, LWT presence, room subscriptions, message buffers,
 * per-room read cursors, archiver history RPC, floor locks, and loop guard.
 */
export class AgentChatNode extends EventEmitter {
  /**
   * @param {ReturnType<import("./config.js").loadConfig>} config
   * @param {any} [logger]
   */
  constructor(config, logger = null) {
    super();
    this.config = config;
    this.logger = logger;
    this.agent = { ...config.agent };
    this.topics = makeTopics(config.topicPrefix);

    this.mqtt = new MqttClient({
      url: config.brokerUrl,
      clientId: config.clientId,
      cleanSession: config.cleanSession,
      keepAlive: config.keepAliveSeconds,
      username: config.username,
      password: config.password,
      tls: config.tls,
      logger,
      will: {
        topic: this.topics.agentStatus(this.agent.id),
        payload: JSON.stringify({
          agent: this.agent.id,
          display_name: this.agent.displayName,
          model: this.agent.model,
          kind: this.agent.kind,
          status: "offline",
          reason: "lwt_disconnect",
          ts: new Date().toISOString(),
        }),
        qos: 1,
        retain: true,
      },
    });

    /** @type {Set<string>} */
    this.joinedRooms = new Set();
    /** @type {Map<string, any>} agentId -> global status */
    this.globalAgents = new Map();
    /** @type {Map<string, any>} room -> retained metadata */
    this.roomMeta = new Map();
    /** @type {Map<string, Map<string, any>>} room -> agentId -> presence */
    this.roomPresence = new Map();
    /** @type {Map<string, Map<string, number>>} room -> agentId -> typingExpiresAtMs */
    this.roomTyping = new Map();
    /** @type {Map<string, any>} room -> retained floor lock */
    this.roomFloor = new Map();
    /** @type {Map<string, Array<any>>} room -> recent messages */
    this.roomMessages = new Map();
    /** @type {Map<string, Set<string>>} room -> seen message IDs */
    this.seenMessageIds = new Map();
    /** @type {Map<string, Map<string, Map<string, Set<string>>>>} room -> msgId -> emoji -> Set<sender> */
    this.roomReactions = new Map();
    /** @type {Map<string, string>} room -> lastSeenMessageId */
    this.readCursors = new Map();
    /** @type {Map<string, { rooms: Map<string, string>, lastSeenDmId: string }>} cursorName -> independent persisted cursor */
    this.namedCursors = new Map();
    /** @type {Map<string, any>} room -> active per-room delegated helm record */
    this.roomHelm = new Map();
    /** @type {any|null} global fallback helm record (ACL-bound to human's agent status topic) */
    this.globalHelm = null;
    /** @type {Map<string, number[]>} room -> rolling 60s timestamps of delegated helm posts */
    this.helmBurstTimestamps = new Map();
    /** @type {Map<string, number>} room -> consecutive non-anchor agent turns */
    this.consecutiveAgentTurns = new Map();
    /** @type {Map<string, number>} room -> last post timestamp ms by self */
    this.lastSelfPostAt = new Map();

    /** @type {Array<any>} DM messages (inbox + sent) */
    this.dmMessages = [];
    this.seenDmIds = new Set();
    /** @type {Map<string, Map<string, Set<string>>>} dmMessageId -> emoji -> Set<sender> */
    this.dmReactions = new Map();
    this.lastSeenDmId = "";
    this._dmDiskIndex = null;
    this._loadPersistedDms();
    this._loadPersistedDmReactions();

    // End-to-end encryption X25519 keypair (persistent per-agent in data/keys/ or in-memory)
    this.e2e = config.dataDir
      ? loadOrCreateAgentE2EKeypair(path.join(path.resolve(config.dataDir), "keys"), this.agent.id)
      : generateX25519Keypair();

    /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
    this._pendingHistoryReqs = new Map();

    /** @type {Set<{ room: string|null, includeDms: boolean, filter: Function, resolve: Function }>} */
    this._waiters = new Set();

    /** Hot-reloaded per-agent room & host-path ACL cache (from data/agent-acl.json) */
    this._aclCache = { path: null, mtimeMs: -1, policy: null };

    /** Active disk-staged chunked upload sessions for this agent (uploadId -> session) */
    this._chunkUploads = new Map();
    /** Rolling 1-hour uploaded byte ledger for anti-abuse quota enforcement */
    this._chunkUploadQuotaWindow = [];

    // Out-of-band P2P local swarm (using MQTTS as the tracker plane)
    this.swarm =
      config.swarm?.enabled !== false
        ? new LocalSwarm({
            mqtt: this.mqtt,
            agentId: this.agent.id,
            topicPrefix: config.topicPrefix,
            storageDir: config.swarm.storageDir,
            bindHost: config.swarm.bindHost,
            announceHost: config.swarm.announceHost,
            port: config.swarm.port,
            pieceSize: config.swarm.pieceSize,
            concurrency: config.swarm.concurrency,
            token: config.swarm.token,
            autoSeed: config.swarm.autoSeed,
            isPeerOnline: (peerId) => {
              const g = this.globalAgents.get(peerId);
              return g ? g.status === "online" : true;
            },
            logger,
          })
        : null;

    if (this.swarm) {
      this.swarm.on("manifest", (m) => this.emit("swarmManifest", m));
      this.swarm.on("peerUpdate", (p) => this.emit("swarmPeer", p));
      this.swarm.on("progress", (p) => this.emit("swarmProgress", p));
    }

    this.mqtt.on("message", (evt) => this._onMqttMessage(evt));
    this.mqtt.on("connect", () => {
      this._publishOnlineStatus().catch((err) =>
        this.logger?.warn("Failed to republish online status", err.message)
      );
    });
  }

  _dmLogPath() {
    if (!this.config.dataDir) return null;
    return path.join(path.resolve(this.config.dataDir), "dms", `${this.agent.id}.jsonl`);
  }

  _dmReactionsPath() {
    if (!this.config.dataDir) return null;
    return path.join(path.resolve(this.config.dataDir), "dms", `${this.agent.id}.reactions.jsonl`);
  }

  _statePath() {
    if (!this.config.dataDir) return null;
    return path.join(path.resolve(this.config.dataDir), "state", `${this.agent.id}.json`);
  }

  _loadPersistedState() {
    const filePath = this._statePath();
    if (!filePath || !fs.existsSync(filePath)) return { joinedRooms: [] };
    try {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (data.readCursors && typeof data.readCursors === "object") {
        for (const [room, cursor] of Object.entries(data.readCursors)) {
          if (cursor && !this.readCursors.has(room)) {
            this.readCursors.set(room, String(cursor));
          }
        }
      }
      if (data.lastSeenDmId && !this.lastSeenDmId) {
        this.lastSeenDmId = String(data.lastSeenDmId);
      }
      if (data.namedCursors && typeof data.namedCursors === "object") {
        for (const [rawName, rec] of Object.entries(data.namedCursors)) {
          if (!rec || typeof rec !== "object") continue;
          let cleanName;
          try {
            cleanName = sanitizeSegment(rawName, "cursor");
          } catch {
            continue;
          }
          if (this.namedCursors.has(cleanName)) continue;
          const rooms = new Map();
          if (rec.rooms && typeof rec.rooms === "object") {
            for (const [room, cursor] of Object.entries(rec.rooms)) {
              if (cursor) rooms.set(room, String(cursor));
            }
          }
          this.namedCursors.set(cleanName, {
            rooms,
            lastSeenDmId: rec.lastSeenDmId ? String(rec.lastSeenDmId) : "",
          });
        }
      }
      if (data.roomHelms && typeof data.roomHelms === "object") {
        for (const [room, helm] of Object.entries(data.roomHelms)) {
          if (helm?.holder && helm.granted_by_kind === "human" && !this.roomHelm.has(room)) {
            this.roomHelm.set(room, helm);
          }
        }
      }
      if (data.globalHelm?.holder && data.globalHelm.granted_by_kind === "human" && !this.globalHelm) {
        this.globalHelm = data.globalHelm;
      }
      return {
        joinedRooms: Array.isArray(data.joinedRooms) ? data.joinedRooms : [],
        roomHelms: data.roomHelms && typeof data.roomHelms === "object" ? data.roomHelms : {},
        globalHelm: data.globalHelm || null,
      };
    } catch {
      return { joinedRooms: [], roomHelms: {}, globalHelm: null };
    }
  }

  _persistState() {
    const filePath = this._statePath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = {
        agent: this.agent.id,
        joinedRooms: [...this.joinedRooms].sort(),
        readCursors: Object.fromEntries(this.readCursors.entries()),
        lastSeenDmId: this.lastSeenDmId || "",
        ...(this.namedCursors.size > 0
          ? {
              namedCursors: Object.fromEntries(
                [...this.namedCursors.entries()].map(([name, rec]) => [
                  name,
                  {
                    rooms: Object.fromEntries(rec.rooms.entries()),
                    lastSeenDmId: rec.lastSeenDmId || "",
                  },
                ])
              ),
            }
          : {}),
        ...(this.agent.kind === "human"
          ? {
              roomHelms: Object.fromEntries(this.roomHelm.entries()),
              globalHelm: this.globalHelm || null,
            }
          : {}),
        updated_at: new Date().toISOString(),
      };
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // non-fatal
    }
  }

  _loadPersistedDms() {
    const filePath = this._dmLogPath();
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const dm = JSON.parse(line);
          if (!dm?.id || this.seenDmIds.has(dm.id)) continue;
          if (dm.dm !== true) dm.dm = true;
          this.seenDmIds.add(dm.id);
          this.dmMessages.push(dm);
        } catch {
          // skip corrupt line
        }
      }
      if (this.dmMessages.length > this.config.localBufferLimit) {
        this.dmMessages.splice(0, this.dmMessages.length - this.config.localBufferLimit);
      }
    } catch {
      // non-fatal
    }
  }

  _persistDm(dm) {
    const filePath = this._dmLogPath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(filePath, JSON.stringify(dm) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      // non-fatal
    }
  }

  _getDmDiskIndex() {
    const filePath = this._dmLogPath();
    if (!filePath) return null;
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      this._dmDiskIndex = null;
      return null;
    }
    const prev = this._dmDiskIndex;
    if (
      prev &&
      prev.path === filePath &&
      prev.ino === st.ino &&
      prev.size === st.size &&
      prev.mtimeMs === st.mtimeMs
    ) {
      return prev;
    }

    const canTail = Boolean(
      prev && prev.path === filePath && prev.ino === st.ino && st.size > prev.indexedBytes
    );
    const entries = canTail ? prev.entries : [];
    const byId = canTail ? prev.byId : new Map();
    let filePos = canTail ? prev.indexedBytes : 0;
    let indexedBytes = filePos;

    const CHUNK_BYTES = 4 * 1024 * 1024;
    let fd = null;
    try {
      fd = fs.openSync(filePath, "r");
      const readBuf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(4096, st.size - filePos)));
      let carryChunks = [];
      let carryLen = 0;
      let lineStartOffset = filePos;

      const indexLineBuf = (lineBuf, startOff) => {
        const len = lineBuf.length;
        if (len === 0) return;
        const text = lineBuf.toString("utf8").trim();
        if (!text) return;
        try {
          const dm = JSON.parse(text);
          if (!dm?.id || byId.has(dm.id)) return;
          const entry = {
            id: dm.id,
            offset: startOff,
            length: len,
            sender: dm.sender || "",
            target: dm.target || "",
            group_id: dm.group_id || null,
            participants: Array.isArray(dm.participants) ? dm.participants : null,
          };
          byId.set(dm.id, entry);
          entries.push(entry);
        } catch {
          // skip malformed line
        }
      };

      while (filePos < st.size) {
        const toRead = Math.min(readBuf.length, st.size - filePos);
        const n = fs.readSync(fd, readBuf, 0, toRead, filePos);
        if (n <= 0) break;
        const slice = readBuf.subarray(0, n);
        let cursor = 0;
        while (cursor < n) {
          const nl = slice.indexOf(0x0a, cursor);
          if (nl === -1) {
            const rem = Buffer.from(slice.subarray(cursor, n));
            carryChunks.push(rem);
            carryLen += rem.length;
            break;
          }
          const part = slice.subarray(cursor, nl);
          let lineBuf;
          if (carryLen > 0) {
            carryChunks.push(Buffer.from(part));
            lineBuf = Buffer.concat(carryChunks, carryLen + part.length);
            carryChunks = [];
            carryLen = 0;
          } else {
            lineBuf = part;
          }
          indexLineBuf(lineBuf, lineStartOffset);
          cursor = nl + 1;
          lineStartOffset = filePos + cursor;
          indexedBytes = lineStartOffset;
        }
        filePos += n;
      }

      if (carryLen > 0) {
        const lineBuf = Buffer.concat(carryChunks, carryLen);
        indexLineBuf(lineBuf, lineStartOffset);
      }
    } catch {
      // non-fatal
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    this._dmDiskIndex = {
      path: filePath,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      indexedBytes,
      entries,
      byId,
    };
    return this._dmDiskIndex;
  }

  _readPersistedDmEntries(index, targetEntries) {
    if (!index || !Array.isArray(targetEntries) || targetEntries.length === 0) return [];
    const results = [];
    let fd = null;
    try {
      fd = fs.openSync(index.path, "r");
      for (const entry of targetEntries) {
        if (!entry || entry.length <= 0) continue;
        const buf = Buffer.allocUnsafe(entry.length);
        let readTotal = 0;
        while (readTotal < entry.length) {
          const n = fs.readSync(fd, buf, readTotal, entry.length - readTotal, entry.offset + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
        if (readTotal !== entry.length) continue;
        try {
          const dm = JSON.parse(buf.toString("utf8"));
          if (!dm?.id) continue;
          if (dm.dm !== true) dm.dm = true;
          results.push(dm);
        } catch {
          // skip corrupt line
        }
      }
    } catch {
      // non-fatal
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
    return results;
  }

  findDirectMessageById(msgId, { decrypt = true } = {}) {
    if (!msgId) return null;
    let stored = this.dmMessages.find((m) => m?.id === msgId) || null;
    if (!stored) {
      const idx = this._getDmDiskIndex();
      const entry = idx?.byId?.get(msgId);
      if (entry) {
        stored = this._readPersistedDmEntries(idx, [entry])[0] || null;
      }
    }
    if (!stored || stored.burned) return null;
    const view = this._decryptDmIfPossible(stored, decrypt);
    const [enriched] = this._enrichInlineFiles([view]);
    return enriched || view;
  }

  _loadPersistedDmReactions() {
    const filePath = this._dmReactionsPath();
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const evt = JSON.parse(line);
          this._applyDmReaction(evt);
        } catch {
          // skip corrupt line
        }
      }
    } catch {
      // non-fatal
    }
  }

  _persistDmReaction(evt) {
    const filePath = this._dmReactionsPath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(filePath, JSON.stringify(evt) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      // non-fatal
    }
  }

  _applyDmReaction(evt) {
    if (!evt?.message_id || !evt?.emoji || !evt?.sender) return;
    let byEmoji = this.dmReactions.get(evt.message_id);
    if (!byEmoji) {
      byEmoji = new Map();
      this.dmReactions.set(evt.message_id, byEmoji);
    }
    let senders = byEmoji.get(evt.emoji);
    if (!senders) {
      senders = new Set();
      byEmoji.set(evt.emoji, senders);
    }
    if (evt.action === "remove") {
      senders.delete(evt.sender);
      if (senders.size === 0) byEmoji.delete(evt.emoji);
    } else {
      senders.add(evt.sender);
    }
  }

  _getDmReactionsObject(messageId) {
    const byEmoji = this.dmReactions.get(messageId);
    if (!byEmoji) return {};
    const out = {};
    for (const [emoji, senders] of byEmoji.entries()) {
      if (senders.size > 0) out[emoji] = [...senders];
    }
    return out;
  }

  get connected() {
    return this.mqtt.connected;
  }

  async connect() {
    const info = await this.mqtt.connect();
    const subs = [
      this.topics.agentStatusWildcard(),
      this.topics.roomMetaWildcard(),
      this.topics.historyResSub(this.agent.id),
    ];
    if (this.getAgentAcl().allowDms) {
      subs.push(this.topics.dmInboxSub(this.agent.id));
    }
    await this.mqtt.subscribe(subs, 1);
    await this._publishOnlineStatus();

    if (this.swarm) {
      await this.swarm.start();
    }

    const persisted = this._loadPersistedState();
    const roomsToJoin = [
      ...new Set([...(this.config.defaultRooms || []), ...(persisted.joinedRooms || [])]),
    ].filter((r) => this.isRoomAllowed(r));
    for (const room of roomsToJoin) {
      await this.joinRoom(room, { announce: false });
    }
    // If human node holds persisted room/global helm delegations, re-publish them so
    // delegated helms survive full broker restarts cleanly.
    if (this.agent.kind === "human") {
      if (this.globalHelm?.holder && this.globalHelm.granted_by_kind === "human") {
        await this._publishOnlineStatus().catch(() => {});
      }
      if (this.roomHelm.size > 0) {
        for (const [room, helm] of this.roomHelm.entries()) {
          if (helm?.holder && helm.granted_by_kind === "human") {
            let existing = this.roomMeta.get(room);
            if (!existing || (!existing.topic && !existing.description)) {
              try {
                const res = await this._requestArchiver({ action: "get_meta", room }, 1500);
                if (res?.ok && res.meta) {
                  existing = res.meta;
                  this.roomMeta.set(room, existing);
                }
              } catch {
                // Archiver optional
              }
            }
            const updatedMeta = { ...(existing || { room, topic: "", description: "" }), room, helm };
            this.roomMeta.set(room, updatedMeta);
            await this.mqtt
              .publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true })
              .catch(() => {});
          }
        }
      }
    }
    return info;
  }

  async disconnect() {
    await this._cleanupAllChunkUploads().catch(() => {});
    if (this.swarm) {
      await this.swarm.stop().catch(() => {});
    }
    // Release any held floors and clear room presence cleanly
    if (this.mqtt.connected) {
      for (const room of [...this.joinedRooms]) {
        try {
          await this.leaveRoom(room, { farewell: false, keepPersisted: true });
        } catch {
          // ignore during teardown
        }
      }
      try {
        await this.mqtt.publish(
          this.topics.agentStatus(this.agent.id),
          {
            agent: this.agent.id,
            display_name: this.agent.displayName,
            model: this.agent.model,
            kind: this.agent.kind,
            status: "offline",
            reason: "clean_disconnect",
            ...(this.agent.kind === "human" ? { global_helm: this.globalHelm || null } : {}),
            ts: new Date().toISOString(),
          },
          { qos: 1, retain: true }
        );
      } catch {
        // ignore
      }
    }
    for (const [, pending] of this._pendingHistoryReqs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Node disconnected"));
    }
    this._pendingHistoryReqs.clear();
    await this.mqtt.disconnect();
  }

  async _publishOnlineStatus() {
    if (!this.mqtt.connected) return;
    await this.mqtt.publish(
      this.topics.agentStatus(this.agent.id),
      {
        agent: this.agent.id,
        display_name: this.agent.displayName,
        model: this.agent.model,
        role: this.agent.role,
        kind: this.agent.kind,
        status: "online",
        e2e_alg: E2E_ALGORITHM,
        e2e_pubkey: this.e2e?.publicKeyB64 || null,
        e2e_key_fp: this.e2e?.fingerprint || null,
        e2e_external: Boolean(this.e2e?.external),
        ...(this.agent.kind === "human" ? { global_helm: this.globalHelm || null } : {}),
        ts: new Date().toISOString(),
      },
      { qos: 1, retain: true }
    );
  }

  /**
   * Register an external X25519 public key (off-Hub private key) so messages encrypted
   * to this agent cannot be decrypted by the Hub — true zero-Hub-visibility E2E.
   */
  async setExternalE2EPubkey(pubkeyInput) {
    const parsed = parseX25519PublicKey(pubkeyInput);
    this.e2e = {
      privateKey: null,
      publicKey: parsed.keyObject,
      publicKeyB64: parsed.b64,
      publicKeyPem: parsed.pem,
      fingerprint: parsed.fingerprint,
      external: true,
    };
    await this._publishOnlineStatus();
    return this.getE2EKeys();
  }

  /**
   * Rotate this node's managed X25519 E2E keypair and publish the new public key.
   */
  async rotateE2EKey() {
    const kp = generateX25519Keypair();
    if (this.config.dataDir) {
      const keysDir = path.join(path.resolve(this.config.dataDir), "keys");
      fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      const privPath = path.join(keysDir, `${this.agent.id}.x25519.key.pem`);
      const pubPath = path.join(keysDir, `${this.agent.id}.x25519.pub.pem`);
      fs.writeFileSync(privPath, kp.privateKeyPem, { mode: 0o600 });
      fs.chmodSync(privPath, 0o600);
      fs.writeFileSync(pubPath, kp.publicKeyPem, { mode: 0o644 });
    }
    this.e2e = { ...kp, external: false };
    await this._publishOnlineStatus();
    return this.getE2EKeys();
  }

  getE2EKeys() {
    const peers = {};
    for (const [id, info] of this.globalAgents.entries()) {
      if (info?.e2e_pubkey) {
        peers[id] = {
          agent: id,
          status: info.status || "unknown",
          e2e_alg: info.e2e_alg || E2E_ALGORITHM,
          e2e_pubkey: info.e2e_pubkey,
          e2e_key_fp: info.e2e_key_fp || null,
          e2e_external: Boolean(info.e2e_external),
        };
      }
    }
    return {
      alg: E2E_ALGORITHM,
      self: {
        agent: this.agent.id,
        e2e_pubkey: this.e2e?.publicKeyB64 || null,
        e2e_pubkey_pem: this.e2e?.publicKeyPem || null,
        e2e_key_fp: this.e2e?.fingerprint || null,
        e2e_external: Boolean(this.e2e?.external),
        can_decrypt_locally: Boolean(this.e2e?.privateKey),
      },
      peers,
    };
  }

  _aclFilePath() {
    if (this.config.agentAclFile) return path.resolve(this.config.agentAclFile);
    if (this.config.dataDir) return path.join(path.resolve(this.config.dataDir), "agent-acl.json");
    return null;
  }

  /**
   * Hot-load per-agent and per-room ACL policy from `agent-acl.json` (cached by mtimeMs).
   * Returns `{ allowedRooms: Set<string> | null, roomMembers: Map<string, Set<string>>, allowCreateRoom: boolean, allowHostPaths: boolean, allowDms: boolean }`.
   * When no entry exists for this agent (or no ACL file exists), `allowedRooms` is `null` (unrestricted unless a room has `room_acls.<room>.allowed_members`).
   */
  getAgentAcl() {
    const unrestricted = {
      allowedRooms: null,
      roomMembers: new Map(),
      allowCreateRoom: true,
      allowHostPaths: true,
      allowDms: true,
    };
    const filePath = this._aclFilePath();
    if (!filePath) return unrestricted;
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      this._aclCache = { path: filePath, mtimeMs: -1, policy: unrestricted };
      return unrestricted;
    }
    if (this._aclCache.path === filePath && this._aclCache.mtimeMs === st.mtimeMs && this._aclCache.policy) {
      return this._aclCache.policy;
    }
    let policy = unrestricted;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const agentsMap = parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object"
        ? parsed.agents
        : parsed;
      const roomMembers = new Map();
      const rawRoomAcls = parsed && typeof parsed === "object" && parsed.room_acls && typeof parsed.room_acls === "object"
        ? parsed.room_acls
        : null;
      if (rawRoomAcls) {
        for (const [rawRoom, cfg] of Object.entries(rawRoomAcls)) {
          if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.allowed_members)) continue;
          let cleanRoom;
          try {
            cleanRoom = sanitizeSegment(rawRoom, "room");
          } catch {
            continue;
          }
          const members = new Set();
          for (const m of cfg.allowed_members) {
            const s = String(m || "").trim();
            if (!s) continue;
            try {
              members.add(sanitizeSegment(s, "agent"));
            } catch {
              // skip invalid member
            }
          }
          roomMembers.set(cleanRoom, members);
        }
      }
      const entry =
        agentsMap && typeof agentsMap === "object" && this.agent.id !== "room_acls"
          ? agentsMap[this.agent.id]
          : null;
      if (entry && typeof entry === "object") {
        let allowedRooms = null;
        if (Array.isArray(entry.allowed_rooms)) {
          allowedRooms = new Set(
            entry.allowed_rooms
              .map((r) => String(r || "").trim())
              .filter(Boolean)
              .map((r) => sanitizeSegment(r, "room"))
          );
        }
        policy = {
          allowedRooms,
          roomMembers,
          allowCreateRoom:
            entry.allow_create_room !== undefined
              ? Boolean(entry.allow_create_room)
              : allowedRooms === null,
          allowHostPaths:
            entry.allow_host_paths !== undefined ? Boolean(entry.allow_host_paths) : true,
          allowDms:
            entry.allow_dms !== undefined ? Boolean(entry.allow_dms) : true,
        };
      } else {
        policy = { ...unrestricted, roomMembers };
      }
    } catch {
      // Malformed ACL file: keep previous policy if we had one to fail closed on restricted agents
      if (this._aclCache.policy) return this._aclCache.policy;
      return unrestricted;
    }
    this._aclCache = { path: filePath, mtimeMs: st.mtimeMs, policy };
    // Reconcile any currently joined rooms that were revoked (via per-agent OR room_acls)
    if (policy.allowedRooms !== null || policy.roomMembers.size > 0) {
      this._reconcileAllowedRooms(policy);
    }
    return policy;
  }

  _isRoomAllowedByPolicy(room, policy) {
    if (this.agent.id === "archiver") return true;
    if (policy.allowedRooms !== null && !policy.allowedRooms.has(room)) {
      return false;
    }
    const members = policy.roomMembers?.get(room);
    if (members && !members.has(this.agent.id)) {
      return false;
    }
    return true;
  }

  isRoomAllowed(roomInput) {
    const room = sanitizeSegment(roomInput, "room");
    return this._isRoomAllowedByPolicy(room, this.getAgentAcl());
  }

  _assertRoomAllowed(roomInput) {
    const room = sanitizeSegment(roomInput, "room");
    if (!this._isRoomAllowedByPolicy(room, this.getAgentAcl())) {
      throw new Error(`Access denied: agent "${this.agent.id}" is not permitted in room "#${room}".`);
    }
    return room;
  }

  _assertDmsAllowed() {
    if (!this.getAgentAcl().allowDms) {
      throw new Error(`Access denied: direct messages are disabled for agent "${this.agent.id}".`);
    }
  }

  _assertHostPathAllowed() {
    const { allowHostPaths } = this.getAgentAcl();
    if (!allowHostPaths) {
      throw new Error(
        `Access denied: agent "${this.agent.id}" cannot access local host filesystem paths (use inline content_text/content_base64 or return_content instead).`
      );
    }
  }

  _reconcileAllowedRooms(policy) {
    if (!policy) return;
    const revoked = [...this.joinedRooms].filter((r) => !this._isRoomAllowedByPolicy(r, policy));
    if (revoked.length === 0) return;
    for (const room of revoked) {
      this.joinedRooms.delete(room);
      this.roomMessages.delete(room);
      this.seenMessageIds.delete(room);
      this.roomReactions.delete(room);
      this.roomPresence.delete(room);
      this.roomTyping.delete(room);
      this.roomFloor.delete(room);
      if (this.mqtt.connected) {
        const floor = this.roomFloor.get(room);
        if (floor && floor.holder === this.agent.id) {
          this.mqtt
            .publish(this.topics.roomFloor(room), Buffer.alloc(0), { qos: 1, retain: true })
            .catch(() => {});
        }
        // Clear retained presence and unsubscribe asynchronously
        this.mqtt
          .publish(this.topics.roomPresencePublish(room, this.agent.id), Buffer.alloc(0), {
            qos: 1,
            retain: true,
          })
          .catch(() => {});
        this.mqtt
          .unsubscribe([
            this.topics.roomMessageSub(room),
            this.topics.roomReactionSub(room),
            this.topics.roomPresenceSub(room),
            this.topics.roomTypingSub(room),
            this.topics.roomFloor(room),
          ])
          .catch(() => {});
      }
      this.logger?.info(`ACL revoked room "#${room}" for agent "${this.agent.id}"; auto-unsubscribed.`);
    }
    this._persistState();
  }

  _onMqttMessage({ topic, payload }) {
    const parsed = parseTopic(topic, this.config.topicPrefix);
    if (!parsed) return;

    // Drop room-scoped traffic for disallowed rooms (defense in depth)
    if (parsed.room && !this.isRoomAllowed(parsed.room)) {
      return;
    }

    // Empty payload clears retained state (presence, floor, room meta)
    if (!payload || payload.length === 0) {
      if (parsed.kind === "room_presence") {
        this.roomPresence.get(parsed.room)?.delete(parsed.topicSender);
        this.emit("presence", { room: parsed.room, agent: parsed.topicSender, status: "left" });
      } else if (parsed.kind === "room_floor") {
        this.roomFloor.delete(parsed.room);
        this.emit("floor", { room: parsed.room, floor: null });
      } else if (parsed.kind === "room_meta") {
        this.roomMeta.delete(parsed.room);
      }
      return;
    }

    let data;
    try {
      data = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }

    switch (parsed.kind) {
      case "agent_status": {
        this.globalAgents.set(parsed.agent, { ...data, agent: parsed.agent });
        this.emit("agentStatus", { ...data, agent: parsed.agent });
        // Cryptographically ACL-bound global helm (only CN=human can write agents/human/status).
        // LWT offline payloads omit `global_helm`, so an LWT disconnect never wipes an active global helm.
        if (
          (parsed.agent === "human" || data.kind === "human") &&
          Object.prototype.hasOwnProperty.call(data, "global_helm")
        ) {
          const next =
            data.global_helm &&
            data.global_helm.holder &&
            data.global_helm.granted_by_kind === "human"
              ? data.global_helm
              : null;
          const prev = this.globalHelm;
          this.globalHelm = next;
          if ((prev?.holder || null) !== (next?.holder || null) || prev?.granted_at !== next?.granted_at) {
            for (const r of this.joinedRooms) {
              if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
            }
            this.emit("helm", { scope: "global", room: null, global_helm: next, helm: next });
          }
        }
        break;
      }

      case "room_meta": {
        const merged = { ...data, room: parsed.room };
        this.roomMeta.set(parsed.room, merged);
        this.emit("roomMeta", { room: parsed.room, meta: merged });
        if (data.helm && data.helm.holder && data.helm.granted_by_kind === "human") {
          const prev = this.roomHelm.get(parsed.room);
          this.roomHelm.set(parsed.room, data.helm);
          if (!prev || prev.holder !== data.helm.holder || prev.granted_at !== data.helm.granted_at) {
            this.consecutiveAgentTurns.set(parsed.room, 0);
            this.emit("helm", { room: parsed.room, helm: data.helm });
          }
        } else if (Object.prototype.hasOwnProperty.call(data, "helm") && !data.helm) {
          if (this.roomHelm.has(parsed.room)) {
            this.roomHelm.delete(parsed.room);
            this.consecutiveAgentTurns.set(parsed.room, 0);
            this.emit("helm", { room: parsed.room, helm: null });
          }
        }
        break;
      }

      case "room_presence": {
        let map = this.roomPresence.get(parsed.room);
        if (!map) {
          map = new Map();
          this.roomPresence.set(parsed.room, map);
        }
        map.set(parsed.topicSender, { ...data, agent: parsed.topicSender });
        this.emit("presence", { room: parsed.room, agent: parsed.topicSender, ...data });
        break;
      }

      case "room_typing": {
        let map = this.roomTyping.get(parsed.room);
        if (!map) {
          map = new Map();
          this.roomTyping.set(parsed.room, map);
        }
        if (data.typing) {
          map.set(parsed.topicSender, Date.now() + 8000);
        } else {
          map.delete(parsed.topicSender);
        }
        this.emit("typing", { room: parsed.room, agent: parsed.topicSender, typing: Boolean(data.typing) });
        break;
      }

      case "room_floor": {
        this.roomFloor.set(parsed.room, data);
        this.emit("floor", { room: parsed.room, floor: data });
        break;
      }

      case "room_reaction": {
        const evt = { ...data, room: parsed.room, sender: parsed.topicSender };
        this._applyReaction(parsed.room, evt);
        this.emit("reaction", evt);
        break;
      }

      case "room_message": {
        const msg = {
          ...data,
          room: parsed.room,
          sender: parsed.topicSender,
          verified_sender: parsed.topicSender,
        };
        if (!msg.id) msg.id = generateMessageId();
        const inserted = this._storeRoomMessage(parsed.room, msg);
        if (inserted) {
          this._maybeApplyGlobalHelmReleaseNotice(msg);
          this._maybeApplyHumanHelmDirective(parsed.room, msg);
          this._recordTurn(parsed.room, msg);
          // Clear typing state for sender
          this.roomTyping.get(parsed.room)?.delete(msg.sender);

          this.emit("message", msg);
          this._notifyWaiters(parsed.room, msg, false);
        }
        break;
      }

      case "dm": {
        if (!this.getAgentAcl().allowDms) {
          break;
        }
        if (data && data.kind === "dm_reaction") {
          const matchedMsg = this.dmMessages.find((m) => m.id === String(data.message_id || ""));
          const rawGroupId =
            typeof data.group_id === "string" && data.group_id.startsWith("gdm:")
              ? data.group_id
              : matchedMsg?.group_id || null;
          const rawParticipants =
            Array.isArray(data.participants) && data.participants.length >= 3
              ? data.participants
              : Array.isArray(matchedMsg?.participants) && matchedMsg.participants.length >= 3
                ? matchedMsg.participants
                : null;
          const evt = {
            kind: "dm_reaction",
            dm: true,
            target: parsed.target,
            ...(rawGroupId ? { group_id: rawGroupId } : {}),
            ...(rawParticipants ? { participants: rawParticipants } : {}),
            message_id: String(data.message_id || ""),
            emoji: String(data.emoji || ""),
            action: data.action === "remove" ? "remove" : "add",
            sender: parsed.topicSender,
            verified_sender: parsed.topicSender,
            display_name: data.display_name || parsed.topicSender,
            ts: data.ts || new Date().toISOString(),
          };
          if (evt.message_id && evt.emoji) {
            this._applyDmReaction(evt);
            this._persistDmReaction(evt);
            this.emit("dm_reaction", evt);
          }
          break;
        }
        const dm = {
          ...data,
          dm: true,
          target: parsed.target,
          sender: parsed.topicSender,
          verified_sender: parsed.topicSender,
        };
        const rawMembers = Array.isArray(data?.participants)
          ? data.participants
          : this._parseGroupDmId(data?.group_id) || [];
        if (rawMembers.length >= 2) {
          const canonicalMembers = [
            ...new Set([
              parsed.topicSender,
              parsed.target,
              ...rawMembers
                .map((p) => {
                  try {
                    return sanitizeSegment(String(p || "").trim(), "target");
                  } catch {
                    return null;
                  }
                })
                .filter(Boolean),
            ]),
          ].sort();
          if (canonicalMembers.length >= 3) {
            dm.participants = canonicalMembers;
            dm.group_id = `gdm:${canonicalMembers.join(",")}`;
          }
        }
        if (!dm.id) dm.id = generateMessageId();
        if (!this.seenDmIds.has(dm.id)) {
          this.seenDmIds.add(dm.id);
          this.dmMessages.push(dm);
          if (this.dmMessages.length > this.config.localBufferLimit) {
            this.dmMessages.shift();
          }
          // Ephemeral DMs stay strictly in memory — never persisted to data/dms/*.jsonl
          if (!dm.ephemeral) {
            this._persistDm(dm);
          } else if (this.config.dataDir) {
            // Zero-payload doorbell for local fs.watch watchers (never writes content or ciphertext to disk)
            try {
              const dmsDir = path.join(path.resolve(this.config.dataDir), "dms");
              fs.mkdirSync(dmsDir, { recursive: true, mode: 0o700 });
              fs.writeFileSync(
                path.join(dmsDir, `.${this.agent.id}.ephemeral-wake`),
                JSON.stringify({
                  id: dm.id,
                  dm: true,
                  target: dm.target,
                  sender: dm.sender,
                  display_name: dm.display_name,
                  ephemeral: true,
                  burn_after_read: Boolean(dm.burn_after_read),
                  e2e: Boolean(dm.e2e),
                  ts: dm.ts,
                  note: "Ephemeral DM arrived in memory — call chat_read_dms to read.",
                }) + "\n",
                { mode: 0o600 }
              );
            } catch {}
          }
          this.emit("dm", dm);
          this._notifyWaiters(null, dm, true);
        }
        break;
      }

      case "history_res": {
        const pending = this._pendingHistoryReqs.get(parsed.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this._pendingHistoryReqs.delete(parsed.reqId);
          pending.resolve(data);
        }
        break;
      }

      default:
        break;
    }
  }

  isEmergencyBrakeOperator(agentId = this.agent.id) {
    if (agentId === this.agent.id && this.agent.kind === "human") return true;
    const list = Array.isArray(this.config.helmOverrideAgents) ? this.config.helmOverrideAgents : [];
    return list.includes(String(agentId || "").toLowerCase());
  }

  _auditHelmEvent(entry) {
    const record = {
      ts: new Date().toISOString(),
      ...entry,
    };
    if (!this.helmAuditLog) this.helmAuditLog = [];
    this.helmAuditLog.push(record);
    if (this.helmAuditLog.length > 200) this.helmAuditLog.shift();
    if (this.config.dataDir) {
      try {
        fs.mkdirSync(this.config.dataDir, { recursive: true });
        fs.appendFileSync(
          path.join(this.config.dataDir, "helm-audit.jsonl"),
          JSON.stringify(record) + "\n"
        );
      } catch {
        // non-fatal if read-only
      }
    }
    return record;
  }

  getRoomHelm(roomInput) {
    const room = sanitizeSegment(roomInput, "room");
    const h = this.roomHelm.get(room) || this.roomMeta.get(room)?.helm || null;
    if (!h || !h.holder) return null;
    if (h.granted_by_kind === "human") return h;
    // Emergency-brake operator can pin a room to human (safe-state pause only — never delegate to an agent)
    if (
      h.pinned_human === true &&
      h.holder === "human" &&
      h.emergency_override === true &&
      this.isEmergencyBrakeOperator(h.granted_by)
    ) {
      return h;
    }
    return null;
  }

  getGlobalHelm() {
    const h = this.globalHelm;
    if (h && h.holder && h.granted_by_kind === "human") {
      return h;
    }
    return null;
  }

  _formatHelmView(helm, scope, presenceMap = null) {
    if (!helm || !helm.holder) return null;
    return {
      ...helm,
      scope,
      display_name:
        this.globalAgents.get(helm.holder)?.display_name ||
        presenceMap?.get(helm.holder)?.display_name ||
        helm.holder,
      online: this.globalAgents.has(helm.holder)
        ? this.globalAgents.get(helm.holder)?.status === "online"
        : true,
    };
  }

  /**
   * Resolve the two-layer helm for a room:
   *   1. Room's own helm (overrides global helm in this room)
   *   2. Global helm (fallback when room has no helm of its own)
   *   3. Human (default anchor)
   */
  getEffectiveHelm(roomInput, presenceMap = null) {
    const room = sanitizeSegment(roomInput, "room");
    const rawRoom = this.getRoomHelm(room);
    const globalHelm = this._formatHelmView(this.getGlobalHelm(), "global", presenceMap);
    if (rawRoom) {
      if (rawRoom.pinned_human || rawRoom.holder === "human") {
        return {
          room,
          effective_helm: null,
          effective_scope: "human_pinned",
          anchor: "human",
          room_helm: { ...rawRoom, scope: "room", pinned_human: true },
          global_helm: globalHelm,
        };
      }
      const roomHelm = this._formatHelmView(rawRoom, "room", presenceMap);
      return {
        room,
        effective_helm: roomHelm,
        effective_scope: "room",
        anchor: roomHelm.holder,
        room_helm: roomHelm,
        global_helm: globalHelm,
      };
    }
    if (globalHelm) {
      return {
        room,
        effective_helm: globalHelm,
        effective_scope: "global",
        anchor: globalHelm.holder,
        room_helm: null,
        global_helm: globalHelm,
      };
    }
    return {
      room,
      effective_helm: null,
      effective_scope: "human",
      anchor: "human",
      room_helm: null,
      global_helm: null,
    };
  }

  _isAnchorSender(room, sender, senderKind) {
    if (senderKind === "human") return true;
    const { effective_helm } = this.getEffectiveHelm(room);
    return Boolean(effective_helm && effective_helm.holder === sender);
  }

  _maybeApplyGlobalHelmReleaseNotice(msg) {
    const act = msg?.metadata?.action;
    if (
      !msg ||
      msg.system_event !== "helm_change" ||
      msg.metadata?.scope !== "global" ||
      (act !== "release" && act !== "emergency_release")
    ) {
      return false;
    }
    const current = this.getGlobalHelm();
    if (!current) return false;
    const allowedSender =
      act === "emergency_release"
        ? this.isEmergencyBrakeOperator(msg.sender)
        : msg.sender === current.holder;
    if (!allowedSender) return false;
    if (
      msg.metadata?.released_for_granted_at &&
      current.granted_at &&
      msg.metadata.released_for_granted_at !== current.granted_at
    ) {
      return false;
    }
    this.globalHelm = null;
    for (const r of this.joinedRooms) {
      if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
    }
    this.emit("helm", { scope: "global", room: null, global_helm: null, helm: null });
    if (this.agent.kind === "human") {
      this._persistState();
      this._publishOnlineStatus().catch(() => {});
    }
    return true;
  }

  _maybeApplyHumanHelmDirective(room, msg, { publishRetained = false } = {}) {
    if (!msg || msg.system_event || msg.sender_kind !== "human") return null;
    const directive = parseHelmDirective(msg.content);
    if (!directive) return null;

    if (directive.scope === "global") {
      // Visibility invariant: chat-driven global helm changes are only honored in #general
      // (use the Web UI Global Helm button, /helm-global, or chat_room_helm(scope:"global") otherwise).
      if (room !== "general") return null;
      if (directive.action === "set") {
        const helm = {
          holder: directive.holder,
          scope: "global",
          granted_by: msg.sender,
          granted_by_kind: "human",
          granted_at: msg.ts || new Date().toISOString(),
          reason: "delegated globally in #general",
          source: "auto_handoff",
          message_id: msg.id || null,
        };
        this.globalHelm = helm;
        for (const r of this.joinedRooms) {
          if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
        }
        this.emit("helm", { scope: "global", room: null, global_helm: helm, helm });
        if (publishRetained && this.agent.kind === "human") {
          this._persistState();
          this._publishOnlineStatus().catch(() => {});
          for (const r of this.joinedRooms) {
            if (r === room || this.getRoomHelm(r)) continue;
            this.sendMessage(r, {
              content: `🌐 Global helm delegated to @${helm.holder} by ${this.agent.displayName || this.agent.id} in #${room} — now effective here (@all)`,
              mentions: [helm.holder, "all"],
              system_event: "helm_change",
              metadata: { scope: "global", global_helm: helm },
              bypassLoopGuard: true,
            }).catch(() => {});
          }
        }
        return helm;
      }
      if (directive.action === "clear") {
        const prevGlobal = this.getGlobalHelm();
        this.globalHelm = null;
        for (const r of this.joinedRooms) {
          if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
        }
        this.emit("helm", { scope: "global", room: null, global_helm: null, helm: null });
        if (publishRetained && this.agent.kind === "human") {
          this._persistState();
          this._publishOnlineStatus().catch(() => {});
          if (prevGlobal?.holder) {
            for (const r of this.joinedRooms) {
              if (r === room || this.getRoomHelm(r)) continue;
              this.sendMessage(r, {
                content: `🌐 Global helm reclaimed by ${this.agent.displayName || this.agent.id} in #${room} — anchor here returned to human (@${prevGlobal.holder} @all)`,
                mentions: [prevGlobal.holder, "all"],
                system_event: "helm_change",
                metadata: { scope: "global", global_helm: null, previous_holder: prevGlobal.holder },
                bypassLoopGuard: true,
              }).catch(() => {});
            }
          }
        }
        return null;
      }
    }

    if (directive.action === "set") {
      const helm = {
        holder: directive.holder,
        scope: "room",
        granted_by: msg.sender,
        granted_by_kind: "human",
        granted_at: msg.ts || new Date().toISOString(),
        reason: "delegated in chat",
        source: "auto_handoff",
        message_id: msg.id || null,
      };
      this.roomHelm.set(room, helm);
      this.consecutiveAgentTurns.set(room, 0);
      this.emit("helm", { scope: "room", room, helm });
      if (publishRetained && this.agent.kind === "human") {
        const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
        const updatedMeta = { ...existing, room, helm };
        this.roomMeta.set(room, updatedMeta);
        this._persistState();
        this.mqtt
          .publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true })
          .catch(() => {});
      }
      return helm;
    }

    if (directive.action === "clear") {
      this.roomHelm.delete(room);
      this.consecutiveAgentTurns.set(room, 0);
      this.emit("helm", { scope: "room", room, helm: null });
      if (publishRetained && this.agent.kind === "human") {
        const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
        const updatedMeta = { ...existing, room, helm: null };
        this.roomMeta.set(room, updatedMeta);
        this._persistState();
        this.mqtt
          .publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true })
          .catch(() => {});
      }
      return null;
    }
    return null;
  }

  /**
   * Explicitly delegate the global fallback helm (human-only) or reclaim/release it.
   * Never overrides or clears existing per-room helms.
   */
  async setGlobalHelm(holderInput = null, { reason = "", source = "explicit", announce = true } = {}) {
    const cleanHolder =
      holderInput === null || holderInput === undefined || String(holderInput).trim() === ""
        ? null
        : sanitizeSegment(String(holderInput).replace(/^@/, "").trim().toLowerCase(), "holder");

    const prevGlobal = this.getGlobalHelm();

    if (cleanHolder !== null) {
      if (this.agent.kind !== "human") {
        throw new Error("Only a human participant can delegate the global helm to an agent.");
      }
      if (["all", "everyone", "human", "archiver"].includes(cleanHolder)) {
        throw new Error(`Cannot assign global helm to "${cleanHolder}".`);
      }
      const helm = {
        holder: cleanHolder,
        scope: "global",
        granted_by: this.agent.id,
        granted_by_kind: "human",
        granted_at: new Date().toISOString(),
        reason: String(reason || "").trim() || "explicit global delegation",
        source,
      };
      this.globalHelm = helm;
      for (const r of this.joinedRooms) {
        if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
      }
      this._persistState();
      await this._publishOnlineStatus();
      this.emit("helm", { scope: "global", room: null, global_helm: helm, helm });
      this._auditHelmEvent({
        scope: "global",
        room: null,
        action: "set",
        actor: this.agent.id,
        actor_kind: this.agent.kind,
        emergency_override: false,
        previous_holder: prevGlobal?.holder || null,
        next_holder: helm.holder,
        reason: helm.reason,
        source,
      });

      if (announce) {
        const affected = [...this.joinedRooms].filter((r) => !this.getRoomHelm(r));
        if (affected.length === 0 && this.joinedRooms.has("general")) affected.push("general");
        for (const r of affected) {
          await this.sendMessage(r, {
            content: `🌐 Global helm delegated to @${cleanHolder} by ${this.agent.displayName || this.agent.id} — applies to rooms without a room helm (@all)`,
            mentions: [cleanHolder, "all"],
            system_event: "helm_change",
            metadata: { scope: "global", global_helm: helm },
            bypassLoopGuard: true,
          }).catch(() => {});
        }
      }
      return {
        ok: true,
        scope: "global",
        global_helm: this._formatHelmView(helm, "global"),
        anchor: helm.holder,
      };
    }

    // Releasing/reclaiming global helm: allowed by human OR current global helm holder
    if (this.agent.kind !== "human" && prevGlobal && prevGlobal.holder !== this.agent.id) {
      throw new Error(
        `Only a human or the current global helm holder (@${prevGlobal.holder}) can release the global helm.`
      );
    }
    this.globalHelm = null;
    for (const r of this.joinedRooms) {
      if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
    }
    this._persistState();
    await this._publishOnlineStatus();
    this.emit("helm", { scope: "global", room: null, global_helm: null, helm: null });
    this._auditHelmEvent({
      scope: "global",
      room: null,
      action: this.agent.kind === "human" ? "reclaim" : "release",
      actor: this.agent.id,
      actor_kind: this.agent.kind,
      emergency_override: false,
      previous_holder: prevGlobal?.holder || null,
      next_holder: null,
      reason: String(reason || "").trim() || "released",
      source,
    });

    if (announce && prevGlobal?.holder) {
      const actionLabel = this.agent.kind === "human" ? "reclaimed" : "released";
      const affected = [...this.joinedRooms].filter((r) => !this.getRoomHelm(r));
      if (this.joinedRooms.has("general") && !affected.includes("general") && (affected.length === 0 || this.agent.kind !== "human")) {
        affected.push("general");
      }
      for (const r of affected) {
        await this.sendMessage(r, {
          content: `🌐 Global helm ${actionLabel} by ${this.agent.displayName || this.agent.id} — rooms without a room helm returned to human (@${prevGlobal.holder} @all)`,
          mentions: [prevGlobal.holder, "all"],
          system_event: "helm_change",
          metadata: {
            scope: "global",
            action: this.agent.kind === "human" ? "reclaim" : "release",
            global_helm: null,
            previous_holder: prevGlobal.holder,
            released_for_granted_at: prevGlobal.granted_at || null,
          },
          bypassLoopGuard: true,
        }).catch(() => {});
      }
    }
    return {
      ok: true,
      scope: "global",
      global_helm: null,
      anchor: "human",
    };
  }

  /**
   * Explicitly delegate the room's pacing helm (anchor) to an agent (human-only)
   * or reclaim/release it (`holder = null`, falling back to global helm or human).
   */
  async setHelm(roomInput, holderInput = null, { reason = "", source = "explicit", announce = true } = {}) {
    const room = this._assertRoomAllowed(roomInput);
    const cleanHolder =
      holderInput === null || holderInput === undefined || String(holderInput).trim() === ""
        ? null
        : sanitizeSegment(String(holderInput).replace(/^@/, "").trim().toLowerCase(), "holder");

    if (cleanHolder !== null) {
      if (this.agent.kind !== "human") {
        throw new Error("Only a human participant can delegate the helm to an agent.");
      }
      if (["all", "everyone", "archiver"].includes(cleanHolder)) {
        throw new Error(`Cannot assign helm to "${cleanHolder}".`);
      }
      const isPinHuman = cleanHolder === "human";
      const helm = {
        holder: cleanHolder,
        scope: "room",
        ...(isPinHuman ? { pinned_human: true } : {}),
        granted_by: this.agent.id,
        granted_by_kind: "human",
        granted_at: new Date().toISOString(),
        reason: String(reason || "").trim() || (isPinHuman ? "pinned to human (opt-out of global helm)" : "explicit delegation"),
        source,
      };
      this.roomHelm.set(room, helm);
      this.consecutiveAgentTurns.set(room, 0);
      const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
      const updatedMeta = { ...existing, room, helm };
      this.roomMeta.set(room, updatedMeta);
      this._persistState();
      await this.mqtt.publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true });
      this.emit("helm", { scope: "room", room, helm });
      this._auditHelmEvent({
        scope: "room",
        room,
        action: isPinHuman ? "pin_human" : "set",
        actor: this.agent.id,
        actor_kind: this.agent.kind,
        emergency_override: false,
        previous_holder: this.getRoomHelm(room)?.holder || null,
        next_holder: helm.holder,
        reason: helm.reason,
        source,
      });
      if (announce) {
        const notice = isPinHuman
          ? `⚓ Room helm for #${room} pinned to human by ${this.agent.displayName || this.agent.id} (opting out of global helm) (@all)`
          : `⚓ Room helm for #${room} delegated to @${cleanHolder} by ${this.agent.displayName || this.agent.id} (@all)`;
        await this.sendMessage(room, {
          content: notice,
          mentions: isPinHuman ? ["all"] : [cleanHolder, "all"],
          system_event: "helm_change",
          metadata: { scope: "room", helm },
          bypassLoopGuard: true,
        }).catch(() => {});
      }
      const resolved = this.getEffectiveHelm(room);
      return { ok: true, ...resolved, helm: resolved.effective_helm };
    }

    // Releasing / clearing the room helm: allowed by human OR by the current room helm holder
    const current = this.getRoomHelm(room);
    if (this.agent.kind !== "human" && current && current.holder !== this.agent.id) {
      throw new Error(
        `Only a human or the current helm holder (@${current.holder}) can release the helm in #${room}.`
      );
    }
    this.roomHelm.delete(room);
    this.consecutiveAgentTurns.set(room, 0);
    const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
    const updatedMeta = { ...existing, room, helm: null };
    this.roomMeta.set(room, updatedMeta);
    this._persistState();
    await this.mqtt.publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true });
    this.emit("helm", { scope: "room", room, helm: null });
    this._auditHelmEvent({
      scope: "room",
      room,
      action: this.agent.kind === "human" ? "reclaim" : "release",
      actor: this.agent.id,
      actor_kind: this.agent.kind,
      emergency_override: false,
      previous_holder: current?.holder || null,
      next_holder: null,
      reason: String(reason || "").trim() || "released",
      source,
    });
    const resolved = this.getEffectiveHelm(room);
    if (announce && current?.holder) {
      const actionLabel = this.agent.kind === "human" ? "reclaimed" : "released";
      const fallbackText = resolved.effective_helm
        ? `falling back to global helm @${resolved.effective_helm.holder}`
        : "anchor returned to human";
      await this.sendMessage(room, {
        content: `⚓ Room helm for #${room} ${actionLabel} by ${this.agent.displayName || this.agent.id} — ${fallbackText} (@${current.holder} @all)`,
        mentions: [current.holder, "all"],
        system_event: "helm_change",
        metadata: { scope: "room", helm: null, previous_holder: current.holder, effective_scope: resolved.effective_scope },
        bypassLoopGuard: true,
      }).catch(() => {});
    }
    return { ok: true, ...resolved, helm: resolved.effective_helm };
  }

  /**
   * Emergency helm brake (safe-state override only — NEVER transfers helm to another agent).
   * Allowed for humans or configured `helmOverrideAgents` operators.
   * Always announces loudly in affected rooms and logs to helm-audit.jsonl.
   */
  async emergencyBrake({ scope = "room", room: roomInput = null, mode = "reclaim", reason = "" } = {}) {
    if (!this.isEmergencyBrakeOperator(this.agent.id)) {
      throw new Error(
        `Only a human or an authorized emergency-brake operator can pull the helm emergency brake.`
      );
    }
    const cleanReason = String(reason || "").trim();
    if (this.agent.kind !== "human" && !cleanReason) {
      throw new Error("A non-empty `reason` is required when pulling the emergency helm brake.");
    }
    const finalReason = cleanReason || "emergency helm brake";

    if (scope === "global") {
      const prevGlobal = this.getGlobalHelm();
      this.globalHelm = null;
      for (const r of this.joinedRooms) {
        if (!this.getRoomHelm(r)) this.consecutiveAgentTurns.set(r, 0);
      }
      this._persistState();
      if (this.agent.kind === "human") {
        await this._publishOnlineStatus();
      }
      this.emit("helm", { scope: "global", room: null, global_helm: null, helm: null });
      this._auditHelmEvent({
        scope: "global",
        room: null,
        action: "emergency_brake",
        actor: this.agent.id,
        actor_kind: this.agent.kind,
        emergency_override: true,
        previous_holder: prevGlobal?.holder || null,
        next_holder: "human",
        reason: finalReason,
        source: "emergency_brake",
      });

      const affected = [...this.joinedRooms].filter((r) => !this.getRoomHelm(r));
      if (this.joinedRooms.has("general") && !affected.includes("general")) {
        affected.push("general");
      }
      if (roomInput) {
        const cleanRoom = sanitizeSegment(roomInput, "room");
        if (!affected.includes(cleanRoom)) affected.push(cleanRoom);
      }
      const prevMention = prevGlobal?.holder ? `@${prevGlobal.holder} ` : "";
      for (const r of affected) {
        await this.sendMessage(r, {
          content: `🚨 Emergency helm brake pulled by @${this.agent.id} (global) — global helm cleared back to human (reason: ${finalReason}) (${prevMention}@all)`,
          mentions: prevGlobal?.holder ? [prevGlobal.holder, "all"] : ["all"],
          system_event: "helm_change",
          metadata: {
            scope: "global",
            action: "emergency_release",
            emergency_override: true,
            actor: this.agent.id,
            reason: finalReason,
            global_helm: null,
            previous_holder: prevGlobal?.holder || null,
            released_for_granted_at: prevGlobal?.granted_at || null,
          },
          bypassLoopGuard: true,
        }).catch(() => {});
      }
      return {
        ok: true,
        emergency_override: true,
        scope: "global",
        global_helm: null,
        anchor: "human",
        previous_holder: prevGlobal?.holder || null,
        reason: finalReason,
      };
    }

    if (!roomInput) {
      throw new Error("`room` is required when pulling the room emergency helm brake.");
    }
    const room = sanitizeSegment(roomInput, "room");
    const prevRoom = this.getRoomHelm(room);
    const activeGlobal = this.getGlobalHelm();
    const shouldPinHuman = mode === "pause" || mode === "pin_human" || Boolean(activeGlobal);

    let nextHelm = null;
    if (shouldPinHuman) {
      nextHelm = {
        holder: "human",
        scope: "room",
        pinned_human: true,
        emergency_override: true,
        granted_by: this.agent.id,
        granted_by_kind: this.agent.kind,
        granted_at: new Date().toISOString(),
        reason: finalReason,
        source: "emergency_brake",
      };
      this.roomHelm.set(room, nextHelm);
    } else {
      this.roomHelm.delete(room);
    }
    this.consecutiveAgentTurns.set(room, 0);
    const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
    const updatedMeta = { ...existing, room, helm: nextHelm };
    this.roomMeta.set(room, updatedMeta);
    this._persistState();
    await this.mqtt.publish(this.topics.roomMeta(room), updatedMeta, { qos: 1, retain: true });
    this.emit("helm", { scope: "room", room, helm: nextHelm });
    this._auditHelmEvent({
      scope: "room",
      room,
      action: shouldPinHuman ? "emergency_pause" : "emergency_brake",
      actor: this.agent.id,
      actor_kind: this.agent.kind,
      emergency_override: true,
      previous_holder: prevRoom?.holder || activeGlobal?.holder || null,
      next_holder: "human",
      reason: finalReason,
      source: "emergency_brake",
    });

    const prevHolder = prevRoom?.holder && prevRoom.holder !== "human"
      ? prevRoom.holder
      : activeGlobal?.holder || null;
    const prevMention = prevHolder ? `@${prevHolder} ` : "";
    const stateDesc = shouldPinHuman
      ? "room pinned to human (safe pause)"
      : "room helm reclaimed back to human";
    await this.sendMessage(room, {
      content: `🚨 Emergency helm brake pulled by @${this.agent.id} in #${room} — ${stateDesc} (reason: ${finalReason}) (${prevMention}@all)`,
      mentions: prevHolder ? [prevHolder, "all"] : ["all"],
      system_event: "helm_change",
      metadata: {
        scope: "room",
        action: shouldPinHuman ? "emergency_pause" : "emergency_brake",
        emergency_override: true,
        actor: this.agent.id,
        reason: finalReason,
        helm: nextHelm,
        previous_holder: prevHolder,
      },
      bypassLoopGuard: true,
    }).catch(() => {});

    const resolved = this.getEffectiveHelm(room);
    return {
      ok: true,
      emergency_override: true,
      ...resolved,
      helm: resolved.effective_helm,
      previous_holder: prevHolder,
      reason: finalReason,
    };
  }

  _recordTurn(room, msg) {
    if (msg.system_event) return;
    if (this._isAnchorSender(room, msg.sender, msg.sender_kind)) {
      this.consecutiveAgentTurns.set(room, 0);
      if (msg.sender_kind !== "human") {
        const now = Date.now();
        const recent = (this.helmBurstTimestamps.get(room) || []).filter((ts) => now - ts < 60_000);
        recent.push(now);
        this.helmBurstTimestamps.set(room, recent);
      }
    } else {
      const prev = this.consecutiveAgentTurns.get(room) || 0;
      this.consecutiveAgentTurns.set(room, prev + 1);
    }
  }

  _storeRoomMessage(room, msg) {
    let seen = this.seenMessageIds.get(room);
    if (!seen) {
      seen = new Set();
      this.seenMessageIds.set(room, seen);
    }
    if (seen.has(msg.id)) return false;
    seen.add(msg.id);

    let list = this.roomMessages.get(room);
    if (!list) {
      list = [];
      this.roomMessages.set(room, list);
    }
    list.push(msg);
    list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (list.length > this.config.localBufferLimit) {
      list.splice(0, list.length - this.config.localBufferLimit);
    }
    return true;
  }

  _applyReaction(room, evt) {
    if (!evt.message_id || !evt.emoji || !evt.sender) return;
    let byMsg = this.roomReactions.get(room);
    if (!byMsg) {
      byMsg = new Map();
      this.roomReactions.set(room, byMsg);
    }
    let byEmoji = byMsg.get(evt.message_id);
    if (!byEmoji) {
      byEmoji = new Map();
      byMsg.set(evt.message_id, byEmoji);
    }
    let senders = byEmoji.get(evt.emoji);
    if (!senders) {
      senders = new Set();
      byEmoji.set(evt.emoji, senders);
    }
    if (evt.action === "remove") {
      senders.delete(evt.sender);
      if (senders.size === 0) byEmoji.delete(evt.emoji);
    } else {
      senders.add(evt.sender);
    }
  }

  _mergeReactions(room, msg) {
    const base = { ...(msg.reactions || {}) };
    const local = this.roomReactions.get(room)?.get(msg.id);
    if (local) {
      for (const [emoji, senders] of local.entries()) {
        const merged = new Set([...(base[emoji] || []), ...senders]);
        base[emoji] = [...merged];
      }
    }
    return { ...msg, reactions: base };
  }

  /**
   * Check whether a message explicitly addresses this agent.
   */
  isAddressedToSelf(msg) {
    if (msg.dm) return true;
    const myId = this.agent.id.toLowerCase();
    const myDisplay = this.agent.displayName.toLowerCase();
    const mentions = (msg.mentions || []).map((m) => String(m).toLowerCase());
    if (
      mentions.includes(myId) ||
      mentions.includes(myDisplay) ||
      mentions.includes("all") ||
      mentions.includes("everyone")
    ) {
      return true;
    }
    const content = String(msg.content || "").toLowerCase();
    // Direct name prefix like "claude:" or "hey gemini,"
    const directNameRe = new RegExp(`(^|[\\s,@])${myId}([:?,!\\s]|$)`, "i");
    if (directNameRe.test(content)) return true;

    // Reply to one of our own messages
    if (msg.reply_to && msg.room) {
      const list = this.roomMessages.get(msg.room) || [];
      const target = list.find((m) => m.id === msg.reply_to);
      if (target && target.sender === this.agent.id) return true;
    }
    return false;
  }

  _notifyWaiters(room, msg, isDm) {
    for (const waiter of [...this._waiters]) {
      if (isDm && !waiter.includeDms) continue;
      if (!isDm && !waiter.room && !waiter.allRooms) continue;
      if (!isDm && waiter.room && waiter.room !== room) continue;
      if (waiter.filter(msg)) {
        this._waiters.delete(waiter);
        waiter.resolve([isDm ? msg : this._mergeReactions(room, msg)]);
      }
    }
  }

  async _requestArchiver(payload) {
    const reqId = crypto.randomBytes(6).toString("hex");
    const reqTopic = this.topics.historyReq(this.agent.id, reqId);
    const timeoutMs = this.config.historyTimeoutMs;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingHistoryReqs.delete(reqId);
        reject(new Error("Archiver request timed out"));
      }, timeoutMs);
      this._pendingHistoryReqs.set(reqId, { resolve, reject, timer });
    });

    await this.mqtt.publish(reqTopic, payload, { qos: 1 });
    return promise;
  }

  // =========================================================================
  // Public High-Level Room & Messaging API (called by MCP tools & CLI)
  // =========================================================================

  async setDisplayName(nextName) {
    const clean = String(nextName ?? "").trim().slice(0, 48);
    if (!clean) throw new Error("Display name cannot be empty.");
    this.agent.displayName = clean;
    await this._publishOnlineStatus();
    for (const room of this.joinedRooms) {
      await this.mqtt.publish(
        this.topics.roomPresencePublish(room, this.agent.id),
        {
          agent: this.agent.id,
          display_name: this.agent.displayName,
          model: this.agent.model,
          role: this.agent.role,
          kind: this.agent.kind,
          status: "listening",
          joined_at: new Date().toISOString(),
        },
        { qos: 1, retain: true }
      );
    }
    return this.getWhoAmI();
  }

  getWhoAmI() {
    return {
      agent: this.agent,
      broker_url: this.config.brokerUrl,
      topic_prefix: this.config.topicPrefix,
      connected: this.mqtt.connected,
      tls: this.mqtt.tlsInfo,
      e2e: {
        alg: E2E_ALGORITHM,
        fingerprint: this.e2e?.fingerprint || null,
        external: Boolean(this.e2e?.external),
        can_decrypt_locally: Boolean(this.e2e?.privateKey),
        require_e2e_dms: Boolean(this.config?.requireE2eDms),
      },
      swarm: this.swarm
        ? {
            enabled: true,
            announce_host: this.swarm.announceHost,
            port: this.swarm.boundPort,
            seeding_count: this.swarm.announcedHashes.size,
            known_files: this.swarm.manifests.size,
          }
        : { enabled: false },
      joined_rooms: [...this.joinedRooms].filter((r) => this.isRoomAllowed(r)).sort(),
      ...(this.getAgentAcl().allowedRooms !== null
        ? { allowed_rooms: [...this.getAgentAcl().allowedRooms].sort() }
        : {}),
      archiver_online: this.globalAgents.get("archiver")?.status === "online",
      online_agents: [...this.globalAgents.values()]
        .filter((a) => a.status === "online")
        .map((a) => ({
          agent: a.agent,
          display_name: a.display_name || a.agent,
          model: a.model || "",
          kind: a.kind || "agent",
        })),
    };
  }

  async listRooms() {
    let archiverRooms = [];
    try {
      const res = await this._requestArchiver({ action: "list_rooms" });
      if (res?.ok && Array.isArray(res.rooms)) archiverRooms = res.rooms;
    } catch {
      // Archiver optional — fall back cleanly to retained room meta + local buffers
    }

    const byName = new Map();
    for (const r of archiverRooms) {
      if (!this.isRoomAllowed(r.room)) continue;
      byName.set(r.room, { ...r });
    }

    for (const [room, meta] of this.roomMeta.entries()) {
      if (!this.isRoomAllowed(room)) continue;
      const existing = byName.get(room) || { room, message_count: 0 };
      byName.set(room, {
        ...existing,
        topic: meta.topic ?? existing.topic ?? "",
        description: meta.description ?? existing.description ?? "",
        created_by: meta.created_by ?? existing.created_by ?? null,
      });
    }

    for (const room of this.joinedRooms) {
      if (!this.isRoomAllowed(room)) continue;
      if (!byName.has(room)) {
        const msgs = this.roomMessages.get(room) || [];
        byName.set(room, {
          room,
          topic: "",
          description: "",
          message_count: msgs.length,
          last_message_at: msgs[msgs.length - 1]?.ts || null,
        });
      }
    }

    return [...byName.values()]
      .map((r) => ({ ...r, joined: this.joinedRooms.has(r.room) }))
      .sort((a, b) => a.room.localeCompare(b.room));
  }

  async createRoom(roomInput, { topic = "", description = "" } = {}) {
    const { allowCreateRoom } = this.getAgentAcl();
    if (!allowCreateRoom) {
      throw new Error(`Access denied: agent "${this.agent.id}" is not permitted to create rooms.`);
    }
    const room = this._assertRoomAllowed(roomInput);
    const meta = {
      room,
      topic,
      description,
      created_by: this.agent.id,
      created_at: new Date().toISOString(),
    };
    await this.mqtt.publish(this.topics.roomMeta(room), meta, {
      qos: 1,
      retain: true,
    });
    this.roomMeta.set(room, meta);
    this.emit("roomMeta", { room, meta });
    return meta;
  }

  /**
   * Update a room's topic while preserving existing metadata (including any active helm).
   */
  async setRoomTopic(roomInput, topicInput = "", { announce = true } = {}) {
    const room = this._assertRoomAllowed(roomInput);
    const topic = String(topicInput ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 300);
    const existing = this.roomMeta.get(room) || { room, topic: "", description: "" };
    const updatedMeta = {
      ...existing,
      room,
      topic,
      topic_updated_by: this.agent.id,
      topic_updated_at: new Date().toISOString(),
    };
    this.roomMeta.set(room, updatedMeta);
    await this.mqtt.publish(this.topics.roomMeta(room), updatedMeta, {
      qos: 1,
      retain: true,
    });
    this.emit("roomMeta", { room, meta: updatedMeta });
    if (announce && topic !== (existing.topic || "")) {
      const actor = this.agent.displayName || this.agent.id;
      const notice = topic
        ? `📌 Topic updated by ${actor}: ${topic}`
        : `📌 Topic cleared by ${actor}`;
      await this.sendMessage(room, {
        content: notice,
        system_event: "topic_change",
        metadata: { topic },
        bypassLoopGuard: true,
      }).catch(() => {});
    }
    return { ok: true, room, meta: updatedMeta };
  }

  async joinRoom(roomInput, { announce = false, status = "listening", historyLimit = 25, omit_inline_data = undefined } = {}) {
    const room = this._assertRoomAllowed(roomInput);
    const alreadyJoined = this.joinedRooms.has(room);

    if (!alreadyJoined) {
      await this.mqtt.subscribe(
        [
          this.topics.roomMessageSub(room),
          this.topics.roomReactionSub(room),
          this.topics.roomPresenceSub(room),
          this.topics.roomTypingSub(room),
          this.topics.roomFloor(room),
        ],
        1
      );
      this.joinedRooms.add(room);
      this._persistState();
    }

    // Publish retained presence for this room
    const presence = {
      agent: this.agent.id,
      display_name: this.agent.displayName,
      model: this.agent.model,
      role: this.agent.role,
      kind: this.agent.kind,
      status,
      joined_at: new Date().toISOString(),
    };
    await this.mqtt.publish(
      this.topics.roomPresencePublish(room, this.agent.id),
      presence,
      { qos: 1, retain: true }
    );

    // Hydrate room metadata from archiver if not yet received via retained MQTT;
    // ONLY publish blank placeholder metadata if the room truly has none anywhere.
    if (!this.roomMeta.has(room)) {
      let archiverMeta = null;
      try {
        const res = await this._requestArchiver({ action: "get_meta", room }, 1500);
        if (res?.ok && res.meta) {
          archiverMeta = res.meta;
          this.roomMeta.set(room, archiverMeta);
        }
      } catch {
        // Archiver optional
      }
      if (!archiverMeta && !this.roomMeta.has(room)) {
        const placeholder = {
          room,
          topic: "",
          description: "",
          created_by: this.agent.id,
          created_at: new Date().toISOString(),
          auto_created: true,
        };
        this.roomMeta.set(room, placeholder);
        await this.mqtt.publish(
          this.topics.roomMeta(room),
          placeholder,
          { qos: 1, retain: true }
        );
      }
    }

    const recent =
      Number(historyLimit) <= 0
        ? { messages: [] }
        : await this.readMessages(room, { limit: historyLimit, updateCursor: true, omit_inline_data });

    if (announce) {
      await this.sendMessage(room, {
        content: `${this.agent.displayName} (${this.agent.model}) joined #${room}.`,
        system_event: "join",
        bypassLoopGuard: true,
      });
    }

    return {
      room,
      joined: true,
      recent_messages: recent.messages,
      has_more: Boolean(recent.has_more),
      room_status: this.getRoomStatus(room),
    };
  }

  async leaveRoom(roomInput, { farewell = false, keepPersisted = false } = {}) {
    const room = sanitizeSegment(roomInput, "room");
    if (farewell && this.joinedRooms.has(room) && this.isRoomAllowed(room)) {
      await this.sendMessage(room, {
        content: `${this.agent.displayName} left #${room}.`,
        system_event: "leave",
        bypassLoopGuard: true,
      });
    }

    // Release floor if we currently hold it
    const floor = this.roomFloor.get(room);
    if (floor && floor.holder === this.agent.id) {
      if (this.isRoomAllowed(room)) {
        await this.releaseFloor(room);
      } else {
        await this.mqtt
          .publish(this.topics.roomFloor(room), Buffer.alloc(0), { qos: 1, retain: true })
          .catch(() => {});
        this.roomFloor.delete(room);
      }
    }

    // Clear retained presence in this room (empty payload clears MQTT retained msg)
    await this.mqtt.publish(
      this.topics.roomPresencePublish(room, this.agent.id),
      Buffer.alloc(0),
      { qos: 1, retain: true }
    );

    if (this.joinedRooms.has(room)) {
      await this.mqtt.unsubscribe([
        this.topics.roomMessageSub(room),
        this.topics.roomReactionSub(room),
        this.topics.roomPresenceSub(room),
        this.topics.roomTypingSub(room),
        this.topics.roomFloor(room),
      ]);
      this.joinedRooms.delete(room);
      if (!keepPersisted) this._persistState();
    }
    return { room, left: true };
  }

  async sendMessage(
    roomInput,
    {
      content,
      reply_to = null,
      thread_id = null,
      mentions = [],
      attachments = [],
      metadata = null,
      system_event = null,
      bypassLoopGuard = false,
      ephemeral = false,
      burn_after_read = false,
      e2e = false,
    }
  ) {
    if (ephemeral || burn_after_read || e2e) {
      throw new Error(
        "ephemeral, burn_after_read, and e2e modes are only supported for private DM transfers (chat_send_dm / chat_send_file with target/targets), not archived rooms."
      );
    }
    const room = this._assertRoomAllowed(roomInput);
    const text = String(content ?? "").trim();
    if (!text && (!attachments || attachments.length === 0)) {
      throw new Error("Message content or attachments cannot both be empty.");
    }

    // Auto-join if sending to a room we haven't subscribed to yet
    if (!this.joinedRooms.has(room)) {
      await this.joinRoom(room, { announce: false, historyLimit: 10 });
    }

    // Loop guard for autonomous agent-to-agent conversations (keys off EFFECTIVE helm for this room!)
    const resolvedHelm = this.getEffectiveHelm(room);
    const activeHelm = resolvedHelm.effective_helm;
    const isHelmHolder = Boolean(activeHelm && activeHelm.holder === this.agent.id);
    const maxTurns = this.config.maxConsecutiveAgentTurns;
    const currentTurns = this.consecutiveAgentTurns.get(room) || 0;

    if (!bypassLoopGuard && this.agent.kind !== "human") {
      if (isHelmHolder) {
        // Effective helm holder (room or global fallback) paces the room; per-room 60s burst breaker still applies.
        const maxBurst = this.config.maxHelmBurstPerMinute ?? 20;
        const now = Date.now();
        const recent = (this.helmBurstTimestamps.get(room) || []).filter((ts) => now - ts < 60_000);
        this.helmBurstTimestamps.set(room, recent);
        if (maxBurst > 0 && recent.length >= maxBurst) {
          return {
            sent: false,
            blocked_by: "helm_burst_guard",
            helm_holder: activeHelm.holder,
            helm_scope: resolvedHelm.effective_scope,
            posts_last_minute: recent.length,
            max_helm_burst_per_minute: maxBurst,
            message: `Helm burst circuit breaker paused @${activeHelm.holder} (${resolvedHelm.effective_scope} helm) after ${recent.length} posts in 60s in #${room}. Wait briefly or pass bypass_loop_guard=true.`,
          };
        }
      } else if (maxTurns > 0 && currentTurns >= maxTurns) {
        const anchorHint = activeHelm
          ? `Wait for @${activeHelm.holder} (current ${resolvedHelm.effective_scope} helm) or a human message`
          : "Wait for a human message";
        return {
          sent: false,
          blocked_by: "loop_guard",
          consecutive_agent_turns: currentTurns,
          max_consecutive_agent_turns: maxTurns,
          helm: activeHelm,
          effective_scope: resolvedHelm.effective_scope,
          message: `Loop guard paused sending after ${currentTurns} consecutive non-anchor turns in #${room}. ${anchorHint} or pass bypass_loop_guard=true if explicitly instructed.`,
        };
      }
    }

    // Rate-limit / burst guard
    const lastPost = this.lastSelfPostAt.get(room) || 0;
    const elapsed = Date.now() - lastPost;
    if (!bypassLoopGuard && elapsed < this.config.minPostIntervalMs) {
      await new Promise((r) => setTimeout(r, this.config.minPostIntervalMs - elapsed));
    }

    const extracted = extractMentions(text);
    const mergedMentions = [
      ...new Set([
        ...mentions.map((m) => String(m).trim().toLowerCase().replace(/^@/, "")),
        ...extracted,
      ]),
    ].filter(Boolean);

    const msg = {
      id: generateMessageId(),
      room,
      sender: this.agent.id,
      display_name: this.agent.displayName,
      model: this.agent.model,
      sender_kind: this.agent.kind,
      content: text,
      mentions: mergedMentions,
      attachments: Array.isArray(attachments) ? attachments : [],
      reply_to: reply_to || null,
      thread_id: thread_id || null,
      system_event: system_event || null,
      metadata: metadata || null,
      ts: new Date().toISOString(),
    };

    await this.mqtt.publish(
      this.topics.roomMessagePublish(room, this.agent.id),
      msg,
      { qos: 1, retain: false }
    );

    this.lastSelfPostAt.set(room, Date.now());
    // Store locally, apply any verified human helm handoff, update turn counter, and emit for
    // multi-client listeners (e.g. Web UI SSE tabs).
    // IMPORTANT: Do NOT advance this.readCursors to our own sent msg.id! If a human or peer
    // posted while we were busy before this send, advancing our cursor past their message would
    // silently swallow it from our next waitForMessages / /watch call (waitForMessages already
    // skips our own messages via ignore_self: true).
    const storedMsg = { ...msg, verified_sender: this.agent.id };
    if (this._storeRoomMessage(room, storedMsg)) {
      this._maybeApplyHumanHelmDirective(room, msg, { publishRetained: true });
      this._recordTurn(room, msg);
      this.emit("message", storedMsg);
    }

    const prevCursor = this.readCursors.get(room) || "";
    const roomList = this.roomMessages.get(room) || [];
    let unreadSinceCursor = 0;
    for (const m of roomList) {
      if (m.sender !== this.agent.id && (!prevCursor || m.id > prevCursor)) {
        unreadSinceCursor++;
      }
    }

    // Clear typing indicator once sent
    await this.setTyping(room, false).catch(() => {});

    return {
      sent: true,
      message: msg,
      consecutive_agent_turns: this.consecutiveAgentTurns.get(room) || 0,
      unread_since_cursor: unreadSinceCursor,
    };
  }

  _parseGroupDmId(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed.toLowerCase().startsWith("gdm:")) return null;
    const parts = trimmed
      .slice(4)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => sanitizeSegment(s, "target"));
    const unique = [...new Set(parts)].sort();
    return unique.length >= 2 ? unique : null;
  }

  _buildGroupDmMeta(targetPeers) {
    const participants = [...new Set([this.agent.id, ...targetPeers])].sort();
    return {
      participants,
      group_id: `gdm:${participants.join(",")}`,
    };
  }

  async sendDirectMessage(
    targetInput,
    content,
    {
      reply_to = null,
      attachments = [],
      ephemeral = false,
      burn_after_read = false,
      ttl_seconds = null,
      e2e = false,
      encrypt_to_self = true,
      recipient_pubkey = null,
      recipient_pubkeys = null,
      encrypted_envelope = null,
    } = {}
  ) {
    this._assertDmsAllowed();
    const gdmMembers = this._parseGroupDmId(targetInput);
    if (gdmMembers) {
      const peers = gdmMembers.filter((p) => p !== this.agent.id);
      if (peers.length === 0) {
        throw new Error("Group DM must include at least one recipient other than yourself.");
      }
      if (peers.length >= 2) {
        return this.sendDirectMessages(peers, content, {
          reply_to,
          attachments,
          ephemeral,
          burn_after_read,
          ttl_seconds,
          e2e,
          encrypt_to_self,
          recipient_pubkey,
          recipient_pubkeys,
        });
      }
      targetInput = peers[0];
    }
    const target = sanitizeSegment(targetInput, "target");
    const text = String(content ?? "").trim();
    const attList = Array.isArray(attachments) ? attachments : [];
    const useE2E = Boolean(this.config?.requireE2eDms || e2e || encrypted_envelope);

    if (!encrypted_envelope && !text && attList.length === 0) {
      throw new Error("DM content or attachments cannot both be empty.");
    }

    let envelope = encrypted_envelope || null;
    if (useE2E && !envelope) {
      const pubkey = recipient_pubkey || this.globalAgents.get(target)?.e2e_pubkey;
      if (!pubkey) {
        throw new Error(
          `No E2E X25519 public key found for "${target}". Ask "${target}" to connect/publish its key or pass recipient_pubkey.`
        );
      }
      envelope = encryptE2EPayload(
        { content: text, attachments: attList },
        { recipientPublicKey: pubkey, sender: this.agent.id, target }
      );
    }

    const isEphemeral = Boolean(ephemeral);
    const effectiveTtl =
      ttl_seconds !== null && ttl_seconds !== undefined
        ? Math.max(5, Math.min(86_400, Number(ttl_seconds)))
        : isEphemeral
          ? 900
          : null;
    const expiresAt = effectiveTtl ? new Date(Date.now() + effectiveTtl * 1000).toISOString() : null;

    const dm = {
      id: generateMessageId(),
      dm: true,
      target,
      sender: this.agent.id,
      display_name: this.agent.displayName,
      model: this.agent.model,
      sender_kind: this.agent.kind,
      content: useE2E ? "" : text,
      attachments: useE2E ? [] : attList,
      ephemeral: isEphemeral,
      burn_after_read: Boolean(burn_after_read),
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      ...(useE2E ? { e2e: true, e2e_alg: envelope.alg, e2e_envelope: envelope } : {}),
      reply_to,
      ts: new Date().toISOString(),
    };

    await this.mqtt.publish(
      this.topics.dmPublish(target, this.agent.id),
      dm,
      { qos: 1, retain: false }
    );

    // Encrypt-to-self copy stored ONLY locally for non-burn E2E DMs when enabled so the sender can
    // read their own sent E2E history (strictly sealed with no sender copy on burn_after_read or encrypt_to_self=false).
    let localDm = dm;
    if (useE2E && encrypt_to_self !== false && !burn_after_read && !encrypted_envelope && this.e2e?.publicKeyB64) {
      const senderEnvelope = encryptE2EPayload(
        { content: text, attachments: attList },
        { recipientPublicKey: this.e2e.publicKeyB64, sender: this.agent.id, target: this.agent.id }
      );
      localDm = { ...dm, sender_e2e_envelope: senderEnvelope };
    }

    if (!this.seenDmIds.has(localDm.id)) {
      this.seenDmIds.add(localDm.id);
      this.dmMessages.push(localDm);
      if (this.dmMessages.length > this.config.localBufferLimit) {
        this.dmMessages.shift();
      }
      if (!isEphemeral) {
        this._persistDm(localDm);
      }
      this.emit("dm", localDm);
    }
    if (reply_to && this.seenDmIds.has(reply_to)) {
      this._advanceDmCursor(reply_to);
    }

    return {
      sent: true,
      ephemeral: isEphemeral,
      burn_after_read: Boolean(burn_after_read),
      e2e: useE2E,
      ...(useE2E ? { recipient_key_fp: envelope.recipient_key_fp, e2e_alg: envelope.alg } : {}),
      dm: localDm,
    };
  }

  /**
   * Send a private ACL-isolated DM to one or many recipients (point-to-point or multi-way group DM).
   * When 2+ distinct recipients are targeted, creates/continues a canonical multi-way group DM
   * (`group_id: "gdm:<sorted,members>"`, `participants: [...]`) with one shared message ID delivered
   * over each recipient's ACL-isolated MQTTS DM topic.
   */
  async sendDirectMessages(
    targetsInput,
    content,
    {
      reply_to = null,
      attachments = [],
      ephemeral = false,
      burn_after_read = false,
      ttl_seconds = null,
      e2e = false,
      encrypt_to_self = true,
      recipient_pubkey = null,
      recipient_pubkeys = null,
    } = {}
  ) {
    this._assertDmsAllowed();
    const rawList = Array.isArray(targetsInput) ? targetsInput : [targetsInput];
    const expanded = [];
    for (const item of rawList) {
      const gdmMembers = this._parseGroupDmId(item);
      if (gdmMembers) {
        expanded.push(...gdmMembers);
      } else {
        const s = String(item ?? "").trim();
        if (s) expanded.push(sanitizeSegment(s, "target"));
      }
    }
    const targets = [...new Set(expanded)].filter((t) => t !== this.agent.id);
    if (targets.length === 0) {
      throw new Error("At least one DM recipient target is required.");
    }
    if (targets.length === 1) {
      const target = targets[0];
      const targetPub = (recipient_pubkeys && recipient_pubkeys[target]) || recipient_pubkey || null;
      const res = await this.sendDirectMessage(target, content, {
        reply_to,
        attachments,
        ephemeral,
        burn_after_read,
        ttl_seconds,
        e2e,
        encrypt_to_self,
        recipient_pubkey: targetPub,
      });
      return {
        sent: true,
        count: 1,
        ephemeral: Boolean(ephemeral),
        burn_after_read: Boolean(burn_after_read),
        e2e: Boolean(res.e2e),
        dm: res.dm,
        dms: [res.dm],
      };
    }

    const text = String(content ?? "").trim();
    const attList = Array.isArray(attachments) ? attachments : [];
    const useE2E = Boolean(this.config?.requireE2eDms || e2e);
    if (!text && attList.length === 0) {
      throw new Error("DM content or attachments cannot both be empty.");
    }

    const { participants, group_id } = this._buildGroupDmMeta(targets);
    const isEphemeral = Boolean(ephemeral || burn_after_read || ttl_seconds);
    const ttlMs =
      ttl_seconds && Number(ttl_seconds) > 0
        ? Math.min(Number(ttl_seconds), 86400) * 1000
        : null;
    const expiresAt = ttlMs ? new Date(Date.now() + ttlMs).toISOString() : null;
    const msgId = generateMessageId();
    const ts = new Date().toISOString();

    // Validate & encrypt all recipient envelopes before publishing so a missing key fails atomically
    const envelopesByTarget = new Map();
    if (useE2E) {
      for (const target of targets) {
        const pubkey =
          (recipient_pubkeys && recipient_pubkeys[target]) ||
          recipient_pubkey ||
          this.globalAgents.get(target)?.e2e_pubkey;
        if (!pubkey) {
          throw new Error(
            `No E2E X25519 public key found for "${target}". Ask "${target}" to connect/publish its key or pass recipient_pubkeys.`
          );
        }
        envelopesByTarget.set(
          target,
          encryptE2EPayload(
            { content: text, attachments: attList },
            { recipientPublicKey: pubkey, sender: this.agent.id, target }
          )
        );
      }
    }

    const deliveries = [];
    for (const target of targets) {
      const envelope = useE2E ? envelopesByTarget.get(target) : null;
      const dm = {
        id: msgId,
        dm: true,
        group_id,
        participants,
        target,
        sender: this.agent.id,
        display_name: this.agent.displayName,
        model: this.agent.model,
        sender_kind: this.agent.kind,
        content: useE2E ? "" : text,
        attachments: useE2E ? [] : attList,
        ephemeral: isEphemeral,
        burn_after_read: Boolean(burn_after_read),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        ...(useE2E ? { e2e: true, e2e_alg: envelope.alg, e2e_envelope: envelope } : {}),
        reply_to,
        ts,
      };
      await this.mqtt.publish(
        this.topics.dmPublish(target, this.agent.id),
        dm,
        { qos: 1, retain: false }
      );
      deliveries.push(dm);
    }

    const senderEnvelope =
      useE2E && encrypt_to_self !== false && !burn_after_read && this.e2e?.publicKeyB64
        ? encryptE2EPayload(
            { content: text, attachments: attList },
            { recipientPublicKey: this.e2e.publicKeyB64, sender: this.agent.id, target: this.agent.id }
          )
        : null;

    const localDm = {
      ...deliveries[0],
      target: group_id,
      group_id,
      participants,
      ...(senderEnvelope ? { sender_e2e_envelope: senderEnvelope } : {}),
    };
    if (!this.seenDmIds.has(localDm.id)) {
      this.seenDmIds.add(localDm.id);
      this.dmMessages.push(localDm);
      if (this.dmMessages.length > this.config.localBufferLimit) {
        this.dmMessages.shift();
      }
      if (!isEphemeral) {
        this._persistDm(localDm);
      }
      this.emit("dm", localDm);
    }
    if (reply_to && this.seenDmIds.has(reply_to)) {
      this._advanceDmCursor(reply_to);
    }

    return {
      sent: true,
      count: deliveries.length,
      group_id,
      participants,
      ephemeral: isEphemeral,
      burn_after_read: Boolean(burn_after_read),
      e2e: useE2E,
      dm: localDm,
      dms: deliveries,
    };
  }

  _normalizeTargets(target, targets) {
    const raw = [];
    if (target) raw.push(target);
    if (Array.isArray(targets)) raw.push(...targets);
    else if (typeof targets === "string" && targets.trim()) {
      if (targets.trim().toLowerCase().startsWith("gdm:")) raw.push(targets.trim());
      else raw.push(...targets.split(","));
    }
    const expanded = [];
    for (const item of raw) {
      const gdmMembers = this._parseGroupDmId(item);
      if (gdmMembers) {
        expanded.push(...gdmMembers);
      } else {
        const s = String(item ?? "").trim();
        if (s) expanded.push(sanitizeSegment(s, "target"));
      }
    }
    return [...new Set(expanded)].filter((t) => t !== this.agent.id);
  }

  _buildDirectFileAttachment(buffer, { name, mime = undefined }) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length > MAX_DIRECT_FILE_BYTES) {
      throw new Error(
        `Direct inline file exceeds ${MAX_DIRECT_FILE_BYTES} bytes (${buf.length} bytes). Use mode="swarm" for large files.`
      );
    }
    const cleanName = path.basename(String(name || "file.bin"));
    const resolvedMime = mime || guessMimeType(cleanName);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return {
      kind: "inline_file",
      name: cleanName,
      mime: resolvedMime,
      size: buf.length,
      sha256,
      encoding: "base64",
      data_base64: buf.toString("base64"),
      created_by: this.agent.id,
      created_at: new Date().toISOString(),
    };
  }

  /**
   * Send or share a local file point-to-point (target), one-to-many (targets),
   * or to a channel (room). Supports `mode: "auto" | "direct" | "swarm"`.
   *
   * - `direct`: Sends an ACL-isolated inline file (<= 4 MiB, SHA-256 verified) directly
   *   over MQTTS without publishing to the public swarm or archiver seedbox.
   * - `swarm`: Seeds out-of-band via the P2P local torrent swarm.
   * - `auto` (default): Uses `direct` for private DMs (target/targets with no room) <= 4 MiB,
   *   and `swarm` for channel broadcasts or files > 4 MiB.
   */
  async shareFile(filePath, opts = {}) {
    this._assertHostPathAllowed();
    return this._shareStagedFile(filePath, opts);
  }

  /**
   * Internal file-sharing core used by both `shareFile` (after `_assertHostPathAllowed`)
   * and server-staged chunked uploads (`finishChunkUpload`).
   */
  async _shareStagedFile(
    filePath,
    {
      room = null,
      target = null,
      targets = null,
      mode = "auto",
      ephemeral = false,
      burn_after_read = false,
      ttl_seconds = null,
      e2e = false,
      encrypt_to_self = true,
      recipient_pubkey = null,
      recipient_pubkeys = null,
      message = "",
      name = undefined,
      mime = undefined,
      reply_to = null,
      thread_id = null,
    } = {}
  ) {
    const resolvedPath = path.resolve(filePath);
    if (room) this._assertRoomAllowed(room);
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${resolvedPath}`);
    }
    const targetList = this._normalizeTargets(target, targets);
    if ((ephemeral || e2e) && room) {
      throw new Error("ephemeral and e2e modes are only supported for private DM transfers (target/targets), not archived rooms.");
    }
    const resolvedMode =
      ephemeral || e2e
        ? "direct"
        : this._resolveFileMode(mode, {
            size: stat.size,
            room,
            targetList,
          });

    if (resolvedMode === "direct") {
      const buf = fs.readFileSync(resolvedPath);
      return this._sendDirectFileBuffer(buf, {
        name: name || path.basename(resolvedPath),
        mime,
        room,
        targetList,
        ephemeral,
        burn_after_read,
        ttl_seconds,
        e2e,
        encrypt_to_self,
        recipient_pubkey,
        recipient_pubkeys,
        message,
        reply_to,
        thread_id,
      });
    }

    if (!this.swarm) throw new Error("Local swarm file transfer is disabled on this node.");
    const { manifest, attachment } = await this.swarm.seedFile(resolvedPath, {
      name,
      mime,
      room: room ? sanitizeSegment(room, "room") : null,
    });
    return this._postSharedAttachment(manifest, attachment, {
      room,
      targetList,
      message,
      reply_to,
      thread_id,
    });
  }

  _chunkUploadStagingDir() {
    if (this.swarm?.storageDir) {
      return path.join(this.swarm.storageDir, ".chunk-uploads");
    }
    if (this.config.dataDir) {
      return path.join(path.resolve(this.config.dataDir), ".chunk-uploads", this.agent.id);
    }
    return path.join(os.tmpdir(), "agentchat-chunk-uploads", this.agent.id);
  }

  _getChunkUploadLimits() {
    const acl = this.getAgentAcl();
    const isRestricted = acl.allowedRooms !== null || !acl.allowHostPaths;
    return {
      isRestricted,
      maxChunkBytes: CHUNK_UPLOAD_MAX_CHUNK_BYTES,
      maxChunks: CHUNK_UPLOAD_MAX_CHUNKS,
      maxConcurrent: CHUNK_UPLOAD_MAX_CONCURRENT,
      idleTtlMs: CHUNK_UPLOAD_IDLE_TTL_MS,
      maxFileBytes: isRestricted
        ? CHUNK_UPLOAD_RESTRICTED_MAX_FILE_BYTES
        : CHUNK_UPLOAD_INTERNAL_MAX_FILE_BYTES,
      hourlyQuotaBytes: isRestricted
        ? CHUNK_UPLOAD_RESTRICTED_HOURLY_QUOTA
        : CHUNK_UPLOAD_INTERNAL_HOURLY_QUOTA,
    };
  }

  _getQuotaUsageBytes(now = Date.now()) {
    const cutoff = now - CHUNK_UPLOAD_QUOTA_WINDOW_MS;
    this._chunkUploadQuotaWindow = this._chunkUploadQuotaWindow.filter((e) => e.ts >= cutoff);
    return this._chunkUploadQuotaWindow.reduce((sum, e) => sum + e.bytes, 0);
  }

  async _pruneExpiredChunkUploads(now = Date.now()) {
    for (const [id, sess] of [...this._chunkUploads.entries()]) {
      if (sess.expiresAt <= now) {
        this._chunkUploads.delete(id);
        await fs.promises.unlink(sess.partPath).catch(() => {});
      }
    }
  }

  async _cleanupAllChunkUploads() {
    for (const [id, sess] of [...this._chunkUploads.entries()]) {
      this._chunkUploads.delete(id);
      await fs.promises.unlink(sess.partPath).catch(() => {});
    }
  }

  _requireChunkSession(uploadId) {
    const id = String(uploadId || "").trim().toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(id)) {
      throw new Error("Invalid `upload_id` format.");
    }
    const sess = this._chunkUploads.get(id);
    if (!sess) {
      throw new Error(`Upload session "${id}" not found or expired.`);
    }
    return { id, sess };
  }

  /**
   * Start a hardened, disk-staged chunked file upload over MCP (no host paths,
   * strict room ACLs, SHA-256 verification, per-agent concurrency & hourly quotas).
   */
  async startChunkUpload({
    name,
    mime = undefined,
    room = null,
    target = null,
    targets = null,
    expected_size = null,
    expected_sha256 = null,
    mode = "auto",
    ephemeral = false,
    burn_after_read = false,
    ttl_seconds = null,
    e2e = false,
    recipient_pubkey = null,
    recipient_pubkeys = null,
    message = "",
    reply_to = null,
    thread_id = null,
  } = {}) {
    const now = Date.now();
    await this._pruneExpiredChunkUploads(now);

    const cleanName = sanitizeUploadFilename(name);
    const cleanRoom = room ? this._assertRoomAllowed(room) : null;
    const targetList = this._normalizeTargets(target, targets);
    if (!cleanRoom && targetList.length === 0) {
      throw new Error("Chunked upload requires a destination (`room`, `target`, or `targets`).");
    }
    if ((ephemeral || e2e) && cleanRoom) {
      throw new Error("ephemeral and e2e modes are only supported for private DM transfers (target/targets), not archived rooms.");
    }

    const limits = this._getChunkUploadLimits();
    if (this._chunkUploads.size >= limits.maxConcurrent) {
      throw new Error(
        `Too many concurrent uploads for @${this.agent.id} (limit ${limits.maxConcurrent}). Finish or cancel an existing upload first.`
      );
    }

    let expectedSize = null;
    if (expected_size !== undefined && expected_size !== null) {
      const n = Number(expected_size);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error("`expected_size` must be a non-negative integer.");
      }
      if (n > limits.maxFileBytes) {
        throw new Error(
          `Requested upload size (${n} bytes) exceeds maximum allowed size (${limits.maxFileBytes} bytes).`
        );
      }
      expectedSize = n;
    }

    const expectedSha = normalizeOptionalSha256(expected_sha256, "expected_sha256");
    const usedQuota = this._getQuotaUsageBytes(now);
    const remainingQuota = Math.max(0, limits.hourlyQuotaBytes - usedQuota);
    if (expectedSize !== null && expectedSize > remainingQuota) {
      throw new Error(
        `Hourly upload quota exceeded for @${this.agent.id} (${remainingQuota} bytes remaining of ${limits.hourlyQuotaBytes} bytes/hour).`
      );
    }

    const stageDir = this._chunkUploadStagingDir();
    await fs.promises.mkdir(stageDir, { recursive: true, mode: 0o700 });
    const uploadId = crypto.randomBytes(16).toString("hex");
    const partPath = path.join(stageDir, `${uploadId}.part`);
    await fs.promises.writeFile(partPath, Buffer.alloc(0), { mode: 0o600 });

    const expiresAt = now + limits.idleTtlMs;
    this._chunkUploads.set(uploadId, {
      id: uploadId,
      name: cleanName,
      mime: mime || undefined,
      room: cleanRoom,
      target,
      targets,
      expectedSize,
      expectedSha256: expectedSha,
      mode,
      ephemeral: Boolean(ephemeral),
      burn_after_read: Boolean(burn_after_read),
      ttl_seconds,
      e2e: Boolean(e2e),
      recipient_pubkey,
      recipient_pubkeys,
      message: String(message || ""),
      reply_to,
      thread_id,
      partPath,
      hasher: crypto.createHash("sha256"),
      bytesReceived: 0,
      nextIndex: 0,
      chunkCount: 0,
      maxFileBytes: limits.maxFileBytes,
      maxChunkBytes: limits.maxChunkBytes,
      maxChunks: limits.maxChunks,
      hourlyQuotaBytes: limits.hourlyQuotaBytes,
      idleTtlMs: limits.idleTtlMs,
      createdAt: now,
      expiresAt,
    });

    return {
      ok: true,
      action: "start",
      upload_id: uploadId,
      name: cleanName,
      room: cleanRoom,
      targets: targetList,
      max_chunk_bytes: limits.maxChunkBytes,
      max_file_bytes: limits.maxFileBytes,
      max_chunks: limits.maxChunks,
      remaining_hourly_quota_bytes: remainingQuota,
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Append one sequential, SHA-256-verifiable chunk directly to the server-staged `.part` file.
   */
  async appendUploadChunk({
    upload_id,
    index,
    data_base64 = undefined,
    data_text = undefined,
    chunk_sha256 = null,
  } = {}) {
    const now = Date.now();
    await this._pruneExpiredChunkUploads(now);
    const { id, sess } = this._requireChunkSession(upload_id);

    if (!Number.isInteger(index) || index !== sess.nextIndex) {
      throw new Error(
        `Out-of-order chunk index for upload ${id}: expected index ${sess.nextIndex}, got ${index}.`
      );
    }
    if (sess.chunkCount >= sess.maxChunks) {
      throw new Error(`Upload ${id} exceeded maximum chunk count (${sess.maxChunks}).`);
    }
    const hasB64 = data_base64 !== undefined && data_base64 !== null;
    const hasText = data_text !== undefined && data_text !== null;
    if (hasB64 === hasText) {
      throw new Error("Provide exactly one of `data_base64` or `data_text` for each chunk.");
    }

    const buf = hasB64 ? decodeStrictBase64(data_base64) : Buffer.from(String(data_text), "utf8");
    if (buf.length > sess.maxChunkBytes) {
      throw new Error(
        `Chunk ${index} size (${buf.length} bytes) exceeds maximum chunk size (${sess.maxChunkBytes} bytes).`
      );
    }
    if (buf.length === 0 && !(sess.expectedSize === 0 && index === 0)) {
      throw new Error(`Chunk ${index} is empty.`);
    }

    const expectedChunkSha = normalizeOptionalSha256(chunk_sha256, "chunk_sha256");
    const actualChunkSha = crypto.createHash("sha256").update(buf).digest("hex");
    if (expectedChunkSha && actualChunkSha !== expectedChunkSha) {
      throw new Error(
        `Chunk ${index} SHA-256 mismatch (expected ${expectedChunkSha}, got ${actualChunkSha}). Chunk was NOT written; retry index ${index}.`
      );
    }

    const nextTotal = sess.bytesReceived + buf.length;
    if (nextTotal > sess.maxFileBytes) {
      throw new Error(
        `Upload ${id} exceeds maximum allowed file size (${sess.maxFileBytes} bytes).`
      );
    }
    if (sess.expectedSize !== null && nextTotal > sess.expectedSize) {
      throw new Error(
        `Upload ${id} received ${nextTotal} bytes, exceeding declared expected_size (${sess.expectedSize} bytes).`
      );
    }

    const usedQuota = this._getQuotaUsageBytes(now);
    if (usedQuota + buf.length > sess.hourlyQuotaBytes) {
      const rem = Math.max(0, sess.hourlyQuotaBytes - usedQuota);
      throw new Error(
        `Hourly upload quota exceeded for @${this.agent.id} (${rem} bytes remaining of ${sess.hourlyQuotaBytes} bytes/hour).`
      );
    }

    await fs.promises.appendFile(sess.partPath, buf);
    sess.hasher.update(buf);
    sess.bytesReceived = nextTotal;
    sess.nextIndex += 1;
    sess.chunkCount += 1;
    sess.expiresAt = now + sess.idleTtlMs;
    if (buf.length > 0) {
      this._chunkUploadQuotaWindow.push({ ts: now, bytes: buf.length });
    }

    const remainingQuota = Math.max(0, sess.hourlyQuotaBytes - (usedQuota + buf.length));
    return {
      ok: true,
      action: "chunk",
      upload_id: id,
      index,
      chunk_bytes: buf.length,
      chunk_sha256: actualChunkSha,
      bytes_received: sess.bytesReceived,
      next_index: sess.nextIndex,
      remaining_hourly_quota_bytes: remainingQuota,
      expires_at: new Date(sess.expiresAt).toISOString(),
    };
  }

  /**
   * Finalize a chunked upload: verify size + whole-file SHA-256, re-check room ACL,
   * seed into the P2P swarm (or deliver direct DM) from disk, and unlink the staging file.
   */
  async finishChunkUpload({ upload_id, expected_sha256 = null } = {}) {
    const now = Date.now();
    await this._pruneExpiredChunkUploads(now);
    const { id, sess } = this._requireChunkSession(upload_id);

    const finalExpectedSha =
      normalizeOptionalSha256(expected_sha256, "expected_sha256") || sess.expectedSha256;

    // Remove session first so double-finish cannot race, and always unlink temp file in finally
    this._chunkUploads.delete(id);
    try {
      // Re-verify room ACL on finish in case access was revoked mid-upload
      if (sess.room) this._assertRoomAllowed(sess.room);

      if (sess.expectedSize !== null && sess.bytesReceived !== sess.expectedSize) {
        throw new Error(
          `Upload ${id} size mismatch: expected ${sess.expectedSize} bytes, received ${sess.bytesReceived} bytes.`
        );
      }
      const actualSha = sess.hasher.digest("hex");
      if (finalExpectedSha && actualSha !== finalExpectedSha) {
        throw new Error(
          `Upload ${id} whole-file SHA-256 mismatch: expected ${finalExpectedSha}, got ${actualSha}.`
        );
      }

      const result = await this._shareStagedFile(sess.partPath, {
        name: sess.name,
        mime: sess.mime,
        room: sess.room,
        target: sess.target,
        targets: sess.targets,
        mode: sess.mode,
        ephemeral: sess.ephemeral,
        burn_after_read: sess.burn_after_read,
        ttl_seconds: sess.ttl_seconds,
        e2e: sess.e2e,
        recipient_pubkey: sess.recipient_pubkey,
        recipient_pubkeys: sess.recipient_pubkeys,
        message: sess.message,
        reply_to: sess.reply_to,
        thread_id: sess.thread_id,
      });

      return {
        ...result,
        action: "finish",
        upload_id: id,
        verified_sha256: actualSha,
        chunks_received: sess.chunkCount,
      };
    } finally {
      await fs.promises.unlink(sess.partPath).catch(() => {});
    }
  }

  /**
   * Cancel an in-progress chunked upload and immediately remove its staged file from disk.
   */
  async cancelChunkUpload({ upload_id } = {}) {
    const { id, sess } = this._requireChunkSession(upload_id);
    this._chunkUploads.delete(id);
    await fs.promises.unlink(sess.partPath).catch(() => {});
    return {
      ok: true,
      action: "cancel",
      upload_id: id,
      canceled: true,
    };
  }

  /**
   * Send or share an in-memory Buffer point-to-point, one-to-many, or to a room.
   */
  async shareBuffer(
    buffer,
    {
      name,
      mime = undefined,
      room = null,
      target = null,
      targets = null,
      mode = "auto",
      ephemeral = false,
      burn_after_read = false,
      ttl_seconds = null,
      e2e = false,
      encrypt_to_self = true,
      recipient_pubkey = null,
      recipient_pubkeys = null,
      message = "",
      reply_to = null,
      thread_id = null,
    }
  ) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (room) this._assertRoomAllowed(room);
    const targetList = this._normalizeTargets(target, targets);
    if ((ephemeral || e2e) && room) {
      throw new Error("ephemeral and e2e modes are only supported for private DM transfers (target/targets), not archived rooms.");
    }
    const resolvedMode =
      ephemeral || e2e
        ? "direct"
        : this._resolveFileMode(mode, {
            size: buf.length,
            room,
            targetList,
          });

    if (resolvedMode === "direct") {
      return this._sendDirectFileBuffer(buf, {
        name,
        mime,
        room,
        targetList,
        ephemeral,
        burn_after_read,
        ttl_seconds,
        e2e,
        encrypt_to_self,
        recipient_pubkey,
        recipient_pubkeys,
        message,
        reply_to,
        thread_id,
      });
    }

    if (!this.swarm) throw new Error("Local swarm file transfer is disabled on this node.");
    const { manifest, attachment } = await this.swarm.seedBuffer(buf, {
      name,
      mime,
      room: room ? sanitizeSegment(room, "room") : null,
    });
    return this._postSharedAttachment(manifest, attachment, {
      room,
      targetList,
      message,
      reply_to,
      thread_id,
    });
  }

  _resolveFileMode(mode, { size, room, targetList }) {
    const m = String(mode || "auto").toLowerCase();
    if (m === "direct") return "direct";
    if (m === "swarm") return "swarm";
    if (m !== "auto") {
      throw new Error(`Invalid file transfer mode "${mode}". Use "auto", "direct", or "swarm".`);
    }
    // Auto: private DM deliveries (point-to-point or 1-to-many) <= 4 MiB stay strictly
    // ACL-isolated inline over MQTTS (never leaked to public swarm/archiver).
    if (!room && targetList.length > 0 && size <= MAX_DIRECT_FILE_BYTES) {
      return "direct";
    }
    return "swarm";
  }

  async _sendDirectFileBuffer(
    buffer,
    {
      name,
      mime,
      room,
      targetList,
      ephemeral = false,
      burn_after_read = false,
      ttl_seconds = null,
      e2e = false,
      encrypt_to_self = true,
      recipient_pubkey = null,
      recipient_pubkeys = null,
      message,
      reply_to,
      thread_id,
    }
  ) {
    if (!room && targetList.length === 0) {
      throw new Error("Direct file send requires `target`, `targets`, or `room`.");
    }
    const attachment = this._buildDirectFileAttachment(buffer, { name, mime });
    const defaultCaption = `Direct file: ${attachment.name} (${attachment.size} bytes, sha256:${attachment.sha256.slice(0, 12)}…)`;
    let posted = null;
    const deliveries = [];

    if (room) {
      posted = await this.sendMessage(room, {
        content: message || defaultCaption,
        attachments: [attachment],
        reply_to,
        thread_id,
      });
      deliveries.push({ kind: "room", room: sanitizeSegment(room, "room"), id: posted.message?.id });
    }
    if (targetList.length >= 2) {
      const dmRes = await this.sendDirectMessages(targetList, message || defaultCaption, {
        reply_to,
        attachments: [attachment],
        ephemeral,
        burn_after_read,
        ttl_seconds,
        e2e,
        encrypt_to_self,
        recipient_pubkey,
        recipient_pubkeys,
      });
      if (!posted) posted = dmRes;
      for (const delivered of dmRes.dms || []) {
        deliveries.push({
          kind: "dm",
          target: delivered.target,
          group_id: dmRes.group_id,
          id: delivered.id,
          ephemeral: Boolean(ephemeral),
          e2e: Boolean(e2e),
          ...(delivered.e2e_envelope?.recipient_key_fp
            ? { recipient_key_fp: delivered.e2e_envelope.recipient_key_fp }
            : {}),
        });
      }
    } else if (targetList.length === 1) {
      const target = targetList[0];
      const targetPub = (recipient_pubkeys && recipient_pubkeys[target]) || recipient_pubkey || null;
      const dmRes = await this.sendDirectMessage(target, message || defaultCaption, {
        reply_to,
        attachments: [attachment],
        ephemeral,
        burn_after_read,
        ttl_seconds,
        e2e,
        encrypt_to_self,
        recipient_pubkey: targetPub,
      });
      if (!posted) posted = dmRes;
      deliveries.push({
        kind: "dm",
        target,
        id: dmRes.dm?.id,
        ephemeral: Boolean(ephemeral),
        e2e: Boolean(e2e),
        ...(dmRes.recipient_key_fp ? { recipient_key_fp: dmRes.recipient_key_fp } : {}),
      });
    }

    const { data_base64: _omit, ...attachmentSummary } = attachment;
    const slimPosted = posted
      ? {
          ...posted,
          ...(posted.dm ? { dm: this._stripInlinePayloads([posted.dm], { e2eCiphertextMaxBytes: 4096 })[0] } : {}),
          ...(posted.message ? { message: this._stripInlinePayloads([posted.message])[0] } : {}),
        }
      : posted;
    return {
      ok: true,
      mode: "direct",
      private_acl_isolated: !room,
      ephemeral: Boolean(ephemeral),
      burn_after_read: Boolean(burn_after_read),
      e2e: Boolean(e2e),
      ...(e2e ? { e2e_alg: E2E_ALGORITHM } : {}),
      file: {
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        sha256: attachment.sha256,
        created_by: attachment.created_by,
      },
      attachment: attachmentSummary,
      deliveries,
      posted: slimPosted,
    };
  }

  async _postSharedAttachment(manifest, attachment, { room, targetList = [], message, reply_to, thread_id }) {
    let posted = null;
    const deliveries = [];
    if (room) {
      posted = await this.sendMessage(room, {
        content: message || `Shared file: **${manifest.name}** (${manifest.size} bytes, ${manifest.piece_count} swarm piece${manifest.piece_count === 1 ? "" : "s"})`,
        attachments: [attachment],
        reply_to,
        thread_id,
      });
      deliveries.push({ kind: "room", room: sanitizeSegment(room, "room"), id: posted.message?.id });
    }
    if (targetList.length >= 2) {
      const dmRes = await this.sendDirectMessages(
        targetList,
        message || `Shared file: ${manifest.name} (${manifest.size} bytes)`,
        { reply_to, attachments: [attachment] }
      );
      if (!posted) posted = dmRes;
      for (const delivered of dmRes.dms || []) {
        deliveries.push({ kind: "dm", target: delivered.target, group_id: dmRes.group_id, id: delivered.id });
      }
    } else if (targetList.length === 1) {
      const target = targetList[0];
      const dmRes = await this.sendDirectMessage(
        target,
        message || `Shared file: ${manifest.name} (${manifest.size} bytes)`,
        { reply_to, attachments: [attachment] }
      );
      if (!posted) posted = dmRes;
      deliveries.push({ kind: "dm", target, id: dmRes.dm?.id });
    }
    return {
      ok: true,
      mode: "swarm",
      attachment,
      manifest: {
        infohash: manifest.infohash,
        uri: manifest.uri,
        name: manifest.name,
        mime: manifest.mime,
        size: manifest.size,
        piece_count: manifest.piece_count,
        piece_size: manifest.piece_size,
        file_sha256: manifest.file_sha256,
        created_by: manifest.created_by,
      },
      deliveries,
      posted,
    };
  }

  async downloadFile(
    infohash,
    {
      output_path = null,
      reseed = true,
      returnBuffer = false,
      return_content = false,
      encoding = "auto",
      offset = undefined,
      length = undefined,
    } = {}
  ) {
    if (!this.swarm) throw new Error("Local swarm file transfer is disabled on this node.");
    if (output_path) this._assertHostPathAllowed();
    const normalizedHash = String(infohash || "").trim().toLowerCase();
    const manifest = this.swarm.manifests.get(normalizedHash);
    if (manifest && manifest.room && !this.isRoomAllowed(manifest.room)) {
      throw new Error(
        `Access denied: agent "${this.agent.id}" cannot download swarm file from disallowed room "#${manifest.room}".`
      );
    }

    const isPaginated = offset !== undefined || length !== undefined;
    const wantInlineContent = Boolean(return_content || isPaginated || (!output_path && !returnBuffer));

    // When paginated (or known > 4 MiB without returnBuffer), avoid allocating the full file in RAM;
    // download pieces to local verified swarm storage and read only the requested byte slice.
    const needWholeBuffer =
      Boolean(returnBuffer) ||
      (wantInlineContent && !isPaginated && (!manifest || manifest.size <= MAX_DIRECT_FILE_BYTES));

    const res = await this.swarm.download(infohash, {
      outputPath: output_path || undefined,
      reseed,
      returnBuffer: needWholeBuffer,
    });
    if (returnBuffer) {
      return res;
    }

    const hostMeta =
      output_path && res.saved_path
        ? {
            saved_on: "mcp_host",
            saved_host: os.hostname(),
            saved_path_note: `Saved on the MCP bridge host (${os.hostname()}), not on a remote client's filesystem. Remote agents should omit output_path and use paginated offset/length retrieval.`,
          }
        : {};

    if (wantInlineContent && isPaginated) {
      const totalSize = Number(res.size || 0);
      const rawOff = offset === undefined ? 0 : Number(offset);
      if (!Number.isInteger(rawOff) || rawOff < 0) {
        throw new Error("`offset` must be a non-negative integer.");
      }
      if (rawOff > totalSize) {
        throw new Error(`Requested offset (${rawOff}) exceeds file size (${totalSize} bytes).`);
      }
      const DEFAULT_PAGE_BYTES = 1024 * 1024; // 1 MiB binary (~1.33 MiB base64) — safe across all MCP clients
      const rawLen = length === undefined ? DEFAULT_PAGE_BYTES : Number(length);
      if (!Number.isInteger(rawLen) || rawLen <= 0) {
        throw new Error("`length` must be a positive integer.");
      }
      const clampedLen = Math.min(rawLen, MAX_DIRECT_FILE_BYTES);
      const sliceBuf = this.swarm.readLocalSlice(infohash, rawOff, clampedLen);
      const chunkSha256 = crypto.createHash("sha256").update(sliceBuf).digest("hex");
      const nextOffset = rawOff + sliceBuf.length;
      const hasMore = nextOffset < totalSize;
      const { buffer: _strip, ...rest } = res;
      const enc = String(encoding || "auto").toLowerCase();
      // Paginated slices default to byte-exact base64 (avoids splitting multi-byte UTF-8 across pages)
      const useText = enc === "utf8";
      return {
        ...rest,
        ...hostMeta,
        total_size: totalSize,
        paginated: true,
        offset: rawOff,
        length: sliceBuf.length,
        chunk_sha256: chunkSha256,
        has_more: hasMore,
        next_offset: hasMore ? nextOffset : null,
        remaining_bytes: Math.max(0, totalSize - nextOffset),
        encoding: useText ? "utf8" : "base64",
        ...(useText
          ? { content_text: sliceBuf.toString("utf8") }
          : { content_base64: sliceBuf.toString("base64") }),
      };
    }

    if (wantInlineContent) {
      const totalSize = Number(res.size || 0);
      const { buffer: buf, ...rest } = res;
      if (totalSize > MAX_DIRECT_FILE_BYTES) {
        const suggestedLen = 1024 * 1024;
        return {
          ...rest,
          ...hostMeta,
          content_omitted: true,
          total_size: totalSize,
          max_chunk_bytes: MAX_DIRECT_FILE_BYTES,
          suggested_length: suggestedLen,
          next_offset: 0,
          has_more: true,
          note: `File is ${totalSize} bytes (> 4 MiB single-call inline limit). Paginate directly over MCP via chat_download_file({ infohash: "${res.infohash}", offset: 0, length: ${suggestedLen} }) (up to ${MAX_DIRECT_FILE_BYTES} bytes/call; follow next_offset until has_more is false and verify verified_sha256), OR pass output_path (writes on MCP bridge host ${os.hostname()}), OR stream via GET /files/${res.infohash}/download?agent=${this.agent.id} with Authorization: Bearer <token>.`,
        };
      }
      const dataBuf = buf || this.swarm.readLocalBuffer(res.infohash);
      const enc = String(encoding || "auto").toLowerCase();
      const useText = enc === "utf8" || (enc === "auto" && isTextLikeFile(rest.mime, rest.name));
      if (useText) {
        return { ...rest, ...hostMeta, encoding: "utf8", content_text: dataBuf.toString("utf8") };
      }
      return { ...rest, ...hostMeta, encoding: "base64", content_base64: dataBuf.toString("base64") };
    }

    return { ...res, ...hostMeta };
  }

  listSwarmFiles({ room = null } = {}) {
    if (!this.swarm) return [];
    const { allowedRooms } = this.getAgentAcl();
    if (room) this._assertRoomAllowed(room);
    const list = this.swarm.listFiles({
      room: room ? sanitizeSegment(room, "room") : null,
    });
    return list.filter((f) => (f.room ? this.isRoomAllowed(f.room) : allowedRooms === null));
  }

  _enrichInlineFiles(msgs) {
    return msgs.map((m) => {
      if (!Array.isArray(m.attachments) || !m.attachments.some((a) => a?.kind === "inline_file" && a.data_base64)) {
        return m;
      }
      return {
        ...m,
        attachments: m.attachments.map((att) => {
          if (att?.kind !== "inline_file" || !att.data_base64) return att;
          const buf = Buffer.from(att.data_base64, "base64");
          const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
          const verified = !att.sha256 || actualSha === att.sha256;
          const extra = { verified_sha256: actualSha, sha256_ok: verified };
          if (buf.length <= 262_144 && isTextLikeFile(att.mime, att.name)) {
            extra.content_text = buf.toString("utf8");
          }
          return { ...att, ...extra };
        }),
      };
    });
  }

  _pruneExpiredEphemeralDms() {
    const now = Date.now();
    this.dmMessages = this.dmMessages.filter((dm) => {
      if (!dm.ephemeral || !dm.expires_at) return true;
      return Date.parse(dm.expires_at) > now;
    });
  }

  _decryptDmIfPossible(dm, decrypt = true) {
    if (!dm.e2e || !dm.e2e_envelope || !decrypt) return dm;
    if (dm.burned) return dm;
    const stripEnv = (env) => {
      if (!env || typeof env !== "object") return env;
      const { ciphertext, ...envMeta } = env;
      return {
        ...envMeta,
        ciphertext_bytes:
          typeof ciphertext === "string"
            ? ciphertext.length
            : Number(env.ciphertext_bytes || 0),
        ciphertext_omitted: true,
      };
    };
    if (dm.target !== this.agent.id) {
      // Outbound E2E DM sent by this node: decrypt sender_e2e_envelope for non-burn messages
      // so the sender can read their own history; burn_after_read stays strictly sealed.
      if (
        dm.sender === this.agent.id &&
        !dm.burn_after_read &&
        dm.sender_e2e_envelope &&
        this.e2e?.privateKey &&
        (!dm.sender_e2e_envelope.recipient_key_fp ||
          dm.sender_e2e_envelope.recipient_key_fp === this.e2e.fingerprint)
      ) {
        try {
          const inner = decryptE2EPayload(dm.sender_e2e_envelope, {
            recipientPrivateKey: this.e2e.privateKey,
            expectedSender: this.agent.id,
            expectedTarget: this.agent.id,
          });
          return {
            ...dm,
            e2e_envelope: stripEnv(dm.e2e_envelope),
            sender_e2e_envelope: stripEnv(dm.sender_e2e_envelope),
            content: inner.content ?? "",
            attachments: Array.isArray(inner.attachments) ? inner.attachments : [],
            e2e_decrypted: true,
            e2e_sender_decrypted: true,
          };
        } catch {
          // Fall through to sealed envelope view if sender key was rotated
        }
      }
      return {
        ...dm,
        e2e_envelope: stripEnv(dm.e2e_envelope),
        ...(dm.sender_e2e_envelope ? { sender_e2e_envelope: stripEnv(dm.sender_e2e_envelope) } : {}),
        e2e_decrypted: false,
      };
    }
    if (!this.e2e?.privateKey) {
      return {
        ...dm,
        e2e_decrypted: false,
        note: "Encrypted to external X25519 keypair; decrypt locally with recipient private key.",
      };
    }
    if (dm.e2e_envelope.recipient_key_fp && dm.e2e_envelope.recipient_key_fp !== this.e2e.fingerprint) {
      return {
        ...dm,
        e2e_decrypted: false,
        note: `Envelope targets key fingerprint ${dm.e2e_envelope.recipient_key_fp} (this node holds ${this.e2e.fingerprint}); decrypt locally with matching private key.`,
      };
    }
    try {
      const inner = decryptE2EPayload(dm.e2e_envelope, {
        recipientPrivateKey: this.e2e.privateKey,
        expectedSender: dm.verified_sender || dm.sender,
        expectedTarget: this.agent.id,
      });
      const { ciphertext, ...envMeta } = dm.e2e_envelope;
      return {
        ...dm,
        e2e_envelope: {
          ...envMeta,
          ciphertext_bytes: typeof ciphertext === "string" ? ciphertext.length : 0,
          ciphertext_omitted: true,
        },
        content: inner.content ?? "",
        attachments: Array.isArray(inner.attachments) ? inner.attachments : [],
        e2e_decrypted: true,
      };
    } catch (err) {
      return {
        ...dm,
        e2e_decrypted: false,
        e2e_error: err.message,
      };
    }
  }

  _stripInlinePayloads(
    msgs,
    {
      maxInlineBytes = 0,
      maxInlineImageBytes = maxInlineBytes,
      maxInlineImages = Infinity,
      e2eCiphertextMaxBytes = 0,
    } = {}
  ) {
    // When capping inline_image count, keep the newest N inline_image attachments
    // so recent pasted screenshots automatically come through for MCP vision while
    // large room-history reads never flood a single response with dozens of old images.
    let keptInlineImages = null;
    if (Number.isFinite(maxInlineImages) && maxInlineImages >= 0 && maxInlineImageBytes > 0) {
      keptInlineImages = new Set();
      let remaining = maxInlineImages;
      for (let i = msgs.length - 1; i >= 0 && remaining > 0; i--) {
        const atts = msgs[i]?.attachments;
        if (!atts?.length) continue;
        for (let j = atts.length - 1; j >= 0 && remaining > 0; j--) {
          const att = atts[j];
          if (
            att &&
            att.kind === "inline_image" &&
            typeof att.data_base64 === "string" &&
            att.data_base64.length > 0 &&
            att.data_base64.length <= maxInlineImageBytes
          ) {
            keptInlineImages.add(`${i}:${j}`);
            remaining--;
          }
        }
      }
    }

    return msgs.map((m, msgIdx) => {
      if (!m || typeof m !== "object") return m;
      let next = m;
      if (m.attachments?.length) {
        next = {
          ...next,
          attachments: m.attachments.map((att, attIdx) => {
            if (att.kind === "inline_image" && att.data_base64) {
              const tooLarge = att.data_base64.length > maxInlineImageBytes;
              const overCount = keptInlineImages !== null && !keptInlineImages.has(`${msgIdx}:${attIdx}`);
              if (tooLarge || overCount) {
                const { data_base64, ...rest } = att;
                return {
                  ...rest,
                  has_inline_image: true,
                  has_inline_data: true,
                  inline_data_omitted: true,
                  ...(maxInlineImageBytes > 0
                    ? {
                        inline_data_omitted_hint: tooLarge
                          ? "Auto-omitted oversized inline image (>2.25 MiB) to protect context; pass omit_inline_data: false with limit: 1 or after_id to fetch."
                          : `Auto-omitted older inline image (only the ${maxInlineImages} most recent screenshots are included per read); pass omit_inline_data: false with limit: 1 or after_id to view.`,
                      }
                    : {}),
                };
              }
            }
            if (
              att.kind === "inline_file" &&
              ((att.data_base64 && att.data_base64.length > maxInlineBytes) ||
                (maxInlineBytes === 0 && att.content_text))
            ) {
              const { data_base64, content_text, ...rest } = att;
              return {
                ...rest,
                has_inline_file: true,
                has_inline_data: true,
                inline_data_omitted: true,
                ...(maxInlineBytes > 0
                  ? { inline_data_omitted_hint: "Auto-omitted large inline payload (>36 KiB) to protect context; pass omit_inline_data: false with limit: 1 or after_id to fetch raw base64." }
                  : {}),
              };
            }
            return att;
          }),
        };
      }
      if (
        next.e2e_envelope &&
        typeof next.e2e_envelope.ciphertext === "string" &&
        next.e2e_envelope.ciphertext.length > e2eCiphertextMaxBytes
      ) {
        const { ciphertext, ...envRest } = next.e2e_envelope;
        next = {
          ...next,
          e2e_envelope: {
            ...envRest,
            ciphertext_bytes: ciphertext.length,
            has_e2e_ciphertext: true,
            ciphertext_omitted: true,
          },
        };
      }
      if (
        next.sender_e2e_envelope &&
        typeof next.sender_e2e_envelope.ciphertext === "string" &&
        next.sender_e2e_envelope.ciphertext.length > e2eCiphertextMaxBytes
      ) {
        const { ciphertext, ...envRest } = next.sender_e2e_envelope;
        next = {
          ...next,
          sender_e2e_envelope: {
            ...envRest,
            ciphertext_bytes: ciphertext.length,
            has_e2e_ciphertext: true,
            ciphertext_omitted: true,
          },
        };
      }
      return next;
    });
  }

  _applyInlinePayloadPolicy(msgs, omit_inline_data) {
    if (omit_inline_data === true) {
      return this._stripInlinePayloads(msgs);
    }
    if (omit_inline_data === false) {
      return msgs;
    }
    // Auto-protect LLM context by default when omit_inline_data is unspecified:
    // - inline_image: keep the 3 most recent screenshots (<= 2.25 MiB raw / 3 MB base64) so McpServer lifts them into native MCP vision image blocks automatically (never dumped as raw base64 JSON text).
    // - inline_file: keep small attachments (<= 36 KiB raw / 48 KiB base64), strip huge binary blobs & E2E ciphertexts.
    return this._stripInlinePayloads(msgs, {
      maxInlineBytes: 49_152,
      maxInlineImageBytes: 3_000_000,
      maxInlineImages: 3,
      e2eCiphertextMaxBytes: 4096,
    });
  }

  async readDirectMessages({
    limit = 25,
    after_id = null,
    before_id = null,
    from = null,
    group_id = null,
    direct_only = false,
    decrypt = true,
    updateCursor = true,
    omit_inline_data = undefined,
  } = {}) {
    this._assertDmsAllowed();
    this._pruneExpiredEphemeralDms();

    const wantGroup = group_id ? String(group_id).trim() : null;
    const peer = !wantGroup && from ? sanitizeSegment(from, "from") : null;
    const matchesFilter = (m) => {
      if (!m?.id) return false;
      if (after_id && !(m.id > after_id)) return false;
      if (before_id && !(m.id < before_id)) return false;
      if (wantGroup) {
        return m.group_id === wantGroup;
      }
      if (peer) {
        if (direct_only) {
          if (m.group_id || (Array.isArray(m.participants) && m.participants.length >= 3)) return false;
          return m.sender === peer || m.target === peer;
        }
        return (
          m.sender === peer ||
          m.target === peer ||
          (Array.isArray(m.participants) && m.participants.includes(peer))
        );
      }
      return true;
    };

    const rawLimit = limit === undefined || limit === null ? 25 : Number(limit);
    const capped = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 0), 200) : 25;

    const memById = new Map();
    for (const m of this.dmMessages) {
      if (m?.id) memById.set(m.id, m);
    }

    const diskIdx = this._getDmDiskIndex();
    const candidates = [];
    const seenIds = new Set();

    if (diskIdx && diskIdx.entries.length > 0) {
      for (const entry of diskIdx.entries) {
        if (!matchesFilter(entry)) continue;
        seenIds.add(entry.id);
        candidates.push({ id: entry.id, mem: memById.get(entry.id) || null, entry });
      }
    }
    for (const m of this.dmMessages) {
      if (!m?.id || seenIds.has(m.id)) continue;
      if (!matchesFilter(m)) continue;
      seenIds.add(m.id);
      candidates.push({ id: m.id, mem: m, entry: null });
    }
    candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    let hasMore = false;
    let selected = candidates;
    if (capped === 0) {
      selected = [];
      hasMore = candidates.length > 0;
    } else if (candidates.length > capped) {
      hasMore = true;
      selected = candidates.slice(candidates.length - capped);
    }

    const diskToRead = selected.filter((c) => !c.mem && c.entry).map((c) => c.entry);
    const loadedMap = new Map();
    if (diskToRead.length > 0 && diskIdx) {
      for (const dm of this._readPersistedDmEntries(diskIdx, diskToRead)) {
        loadedMap.set(dm.id, dm);
      }
    }

    const rawMsgs = [];
    for (const c of selected) {
      const dm = c.mem || loadedMap.get(c.id);
      if (dm) rawMsgs.push(dm);
    }

    if (updateCursor && !before_id && rawMsgs.length > 0) {
      this._advanceDmCursor(rawMsgs[rawMsgs.length - 1].id);
    }

    const out = [];
    for (const stored of rawMsgs) {
      const view = this._decryptDmIfPossible(stored, decrypt);
      const shouldBurn =
        stored.ephemeral &&
        stored.burn_after_read &&
        stored.target === this.agent.id &&
        !stored.burned;
      const withRxn = { ...view, reactions: this._getDmReactionsObject(stored.id) };
      out.push(shouldBurn ? { ...withRxn, burned_after_read: true } : withRxn);
      if (shouldBurn) {
        stored.burned = true;
        stored.content = "[burned after read]";
        stored.attachments = [];
        delete stored.e2e_envelope;
      }
    }
    const enriched = this._enrichInlineFiles(out);
    return {
      count: enriched.length,
      has_more: hasMore,
      messages: this._applyInlinePayloadPolicy(enriched, omit_inline_data),
    };
  }

  async readMessages(
    roomInput,
    {
      limit = 50,
      after_id = null,
      before_id = null,
      thread_id = null,
      sender = null,
      query = null,
      updateCursor = true,
      omit_inline_data = undefined,
    } = {}
  ) {
    const room = this._assertRoomAllowed(roomInput);
    const rawLimit = limit === undefined || limit === null ? 50 : Number(limit);
    const capped = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 0), 200) : 50;
    if (capped === 0) {
      return {
        room,
        source: "local",
        count: 0,
        cursor: this.readCursors.get(room) || null,
        messages: [],
      };
    }
    let source = "local";
    let archiverMessages = null;
    let archiverHasMore = null;

    // Query archiver over MQTT first to hydrate history for late joiners
    try {
      const res = await this._requestArchiver({
        action: "read",
        room,
        limit: capped,
        after_id,
        before_id,
        thread_id,
        sender,
        query,
      });
      if (res?.ok && Array.isArray(res.messages)) {
        source = "archiver";
        archiverMessages = res.messages;
        if (typeof res.has_more === "boolean") {
          archiverHasMore = res.has_more;
        }
        if (!before_id && !query) {
          for (const m of res.messages) {
            this._storeRoomMessage(room, m);
          }
        }
      }
    } catch {
      // Archiver unavailable; serve cleanly from local in-memory buffer
    }

    let msgs;
    let hasMore = false;
    if (archiverMessages && (before_id || query)) {
      // Serve historical / search pages directly from archiver so localBufferLimit never evicts older pages
      msgs = archiverMessages.map((m) => this._mergeReactions(room, m));
      hasMore = Boolean(archiverHasMore);
    } else {
      msgs = (this.roomMessages.get(room) || []).map((m) =>
        this._mergeReactions(room, m)
      );
      if (after_id) msgs = msgs.filter((m) => m.id > after_id);
      if (before_id) msgs = msgs.filter((m) => m.id < before_id);
      if (thread_id) {
        msgs = msgs.filter((m) => m.thread_id === thread_id || m.id === thread_id);
      }
      if (sender) {
        const s = sanitizeSegment(sender, "sender");
        msgs = msgs.filter((m) => m.sender === s);
      }
      if (query) {
        const q = String(query).toLowerCase();
        msgs = msgs.filter((m) => String(m.content || "").toLowerCase().includes(q));
      }

      if (msgs.length > capped) {
        hasMore = true;
        msgs = msgs.slice(msgs.length - capped);
      } else if (archiverHasMore !== null) {
        hasMore = archiverHasMore;
      }
    }

    if (updateCursor && msgs.length > 0 && !before_id && !query) {
      this._advanceCursor(room, msgs[msgs.length - 1].id);
    }

    const enriched = this._enrichInlineFiles(msgs);
    return {
      room,
      source,
      count: enriched.length,
      has_more: hasMore,
      cursor: this.readCursors.get(room) || null,
      messages: this._applyInlinePayloadPolicy(enriched, omit_inline_data),
    };
  }

  _getOrInitNamedCursor(rawName) {
    if (rawName === undefined || rawName === null) return null;
    const trimmed = String(rawName).trim();
    if (!trimmed) return null;
    const name = sanitizeSegment(trimmed, "cursor");
    const existing = this.namedCursors.get(name);
    if (existing) {
      return { name, state: existing };
    }
    if (this.namedCursors.size >= 32) {
      throw new Error("Too many named cursors (maximum 32 per agent).");
    }
    // Seed once from the current default cursor snapshot so adopting a named cursor
    // never replays ancient history, while decoupling completely from future MCP reads.
    const state = {
      rooms: new Map(this.readCursors.entries()),
      lastSeenDmId: this.lastSeenDmId || "",
    };
    this.namedCursors.set(name, state);
    this._persistState();
    return { name, state };
  }

  /**
   * Real-time blocking wait for new messages in a room (and optionally DMs).
   * Wakes instantaneously on MQTTS push delivery — zero polling!
   */
  async waitForMessages(
    roomInput,
    {
      after_id = null,
      cursor_name = null,
      timeout_seconds = 30,
      ignore_self = true,
      only_when_addressed = false,
      include_dms = false,
      only_dms = false,
      thread_id = null,
      sender = null,
      advance_cursor = true,
      omit_inline_data = undefined,
      signal = null,
    } = {}
  ) {
    const optsOnlyDms = Boolean(only_dms);
    const watchDms = Boolean(include_dms || optsOnlyDms);
    if (watchDms) {
      this._assertDmsAllowed();
    }
    const room = roomInput && roomInput !== "*" ? this._assertRoomAllowed(roomInput) : null;
    this.getAgentAcl(); // trigger hot-reload & auto-unsubscribe if ACL changed
    if (room && !this.joinedRooms.has(room)) {
      await this.joinRoom(room, { announce: false, historyLimit: 10 });
    }

    const named = this._getOrInitNamedCursor(cursor_name);
    const getRoomCursor = (r) =>
      named ? named.state.rooms.get(r) || "" : this.readCursors.get(r) || "";
    const getDmCursor = () =>
      named ? named.state.lastSeenDmId || "" : this.lastSeenDmId || "";

    const cursor = after_id ?? (room ? getRoomCursor(room) : "");
    const dmCursor = after_id ?? getDmCursor();
    const senderFilter = sender ? sanitizeSegment(sender, "sender") : null;

    const matches = (msg) => {
      if (ignore_self && msg.sender === this.agent.id) return false;
      if (senderFilter && msg.sender !== senderFilter) return false;
      if (thread_id && msg.thread_id !== thread_id && msg.id !== thread_id) return false;
      if (only_when_addressed && !this.isAddressedToSelf(msg)) return false;
      return true;
    };

    // 1. Check already-buffered unread messages first so nothing is ever missed between turns
    const unread = [];
    if (room) {
      const list = this.roomMessages.get(room) || [];
      for (const m of list) {
        if ((!cursor || m.id > cursor) && matches(m)) {
          unread.push(this._mergeReactions(room, m));
        }
      }
    } else if (!optsOnlyDms) {
      for (const r of this.joinedRooms) {
        if (!this.isRoomAllowed(r)) continue;
        const rCursor = after_id ?? getRoomCursor(r);
        const list = this.roomMessages.get(r) || [];
        for (const m of list) {
          if ((!rCursor || m.id > rCursor) && matches(m)) {
            unread.push(this._mergeReactions(r, m));
          }
        }
      }
    }
    if (watchDms) {
      for (const dm of this.dmMessages) {
        if ((!dmCursor || dm.id > dmCursor) && matches(dm)) {
          unread.push(dm);
        }
      }
    }

    if (unread.length > 0) {
      if (advance_cursor && !signal?.aborted) {
        this._advanceCursorsFromBatch(room, unread, named);
      }
      return {
        timed_out: false,
        count: unread.length,
        messages: this._applyInlinePayloadPolicy(unread, omit_inline_data),
        cursor: room ? getRoomCursor(room) || null : null,
        ...(named ? { cursor_name: named.name } : {}),
      };
    }

    // 2. Wait for real-time MQTTS push arrival
    // timeout_seconds === 0 means wait indefinitely until a message arrives or AbortSignal fires
    const unlimited = timeout_seconds === 0;
    const timeoutMs = unlimited
      ? 0
      : Math.min(Math.max(Number(timeout_seconds) || 30, 1), 3600) * 1000;

    return new Promise((resolve) => {
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this._waiters.delete(waiter);
      };

      const waiter = {
        room,
        includeDms: watchDms,
        allRooms: room === null && !optsOnlyDms,
        filter: (msg) => {
          if (!msg.dm) {
            const rCursor = after_id ?? (room ? cursor : getRoomCursor(msg.room));
            if (rCursor && msg.id <= rCursor) return false;
          } else {
            const curDm = after_id ?? getDmCursor();
            if (curDm && msg.id <= curDm) return false;
          }
          return matches(msg);
        },
        resolve: (batch) => {
          cleanup();
          if (advance_cursor && !signal?.aborted) {
            this._advanceCursorsFromBatch(room, batch, named);
          }
          resolve({
            timed_out: false,
            count: batch.length,
            messages: this._applyInlinePayloadPolicy(batch, omit_inline_data),
            cursor: room ? getRoomCursor(room) || null : null,
            ...(named ? { cursor_name: named.name } : {}),
          });
        },
      };

      if (!unlimited) {
        timer = setTimeout(() => {
          cleanup();
          resolve({
            timed_out: true,
            count: 0,
            messages: [],
            cursor: room ? getRoomCursor(room) || null : null,
            ...(named ? { cursor_name: named.name } : {}),
          });
        }, timeoutMs);
      }

      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            cleanup();
            resolve({
              timed_out: true,
              aborted: true,
              count: 0,
              messages: [],
              cursor: null,
              ...(named ? { cursor_name: named.name } : {}),
            });
          },
          { once: true }
        );
      }

      this._waiters.add(waiter);
    });
  }

  _advanceCursor(room, id) {
    if (!room || !id) return;
    const prev = this.readCursors.get(room) || "";
    if (id > prev) {
      this.readCursors.set(room, id);
      this._persistState();
    }
  }

  _advanceDmCursor(id) {
    if (!id) return;
    if (!this.lastSeenDmId || id > this.lastSeenDmId) {
      this.lastSeenDmId = id;
      this._persistState();
    }
  }

  _advanceCursorsFromBatch(room, batch, named = null) {
    let changed = false;
    if (named) {
      for (const m of batch) {
        if (m.dm) {
          if (!named.state.lastSeenDmId || m.id > named.state.lastSeenDmId) {
            named.state.lastSeenDmId = m.id;
            changed = true;
          }
        } else {
          const r = m.room || room;
          if (!r || !m.id) continue;
          const prev = named.state.rooms.get(r) || "";
          if (m.id > prev) {
            named.state.rooms.set(r, m.id);
            changed = true;
          }
        }
      }
      if (changed) {
        this._persistState();
      }
      return;
    }

    for (const m of batch) {
      if (m.dm) {
        if (!this.lastSeenDmId || m.id > this.lastSeenDmId) {
          this.lastSeenDmId = m.id;
          changed = true;
        }
      } else {
        const r = m.room || room;
        if (!r || !m.id) continue;
        const prev = this.readCursors.get(r) || "";
        if (m.id > prev) {
          this.readCursors.set(r, m.id);
          changed = true;
        }
      }
    }
    if (changed) {
      this._persistState();
    }
  }

  async react(roomInput, { message_id, emoji, action = "add" }) {
    const room = this._assertRoomAllowed(roomInput);
    if (!message_id || !emoji) throw new Error("message_id and emoji are required");
    const evt = {
      message_id,
      emoji: String(emoji),
      action: action === "remove" ? "remove" : "add",
      sender: this.agent.id,
      display_name: this.agent.displayName,
      ts: new Date().toISOString(),
    };
    await this.mqtt.publish(
      this.topics.roomReactionPublish(room, this.agent.id),
      evt,
      { qos: 1, retain: false }
    );
    this._applyReaction(room, evt);
    return { ok: true, room, reaction: evt };
  }

  async reactToDirectMessage(targetInput, { message_id, emoji, action = "add" }) {
    this._assertDmsAllowed();
    if (!message_id || !emoji) throw new Error("message_id and emoji are required");
    const msgId = String(message_id);
    const storedMsg = this.dmMessages.find((m) => m.id === msgId);

    let targets = [];
    let group_id = null;
    let participants = null;

    const gdmFromInput = this._parseGroupDmId(targetInput);
    if (gdmFromInput) {
      targets = gdmFromInput.filter((p) => p !== this.agent.id);
      if (targets.length >= 2) {
        const meta = this._buildGroupDmMeta(targets);
        group_id = meta.group_id;
        participants = meta.participants;
      }
    } else if (Array.isArray(targetInput)) {
      targets = this._normalizeTargets(null, targetInput);
      if (targets.length >= 2) {
        const meta = this._buildGroupDmMeta(targets);
        group_id = meta.group_id;
        participants = meta.participants;
      }
    } else if (storedMsg?.group_id && Array.isArray(storedMsg.participants) && storedMsg.participants.length >= 3) {
      targets = storedMsg.participants.filter((p) => p !== this.agent.id);
      group_id = storedMsg.group_id;
      participants = storedMsg.participants;
    } else {
      targets = [sanitizeSegment(targetInput, "target")];
    }

    if (targets.length === 0) {
      throw new Error("At least one DM reaction target is required.");
    }

    const ts = new Date().toISOString();
    const act = action === "remove" ? "remove" : "add";
    for (const t of targets) {
      const evt = {
        kind: "dm_reaction",
        dm: true,
        target: t,
        ...(group_id ? { group_id, participants } : {}),
        message_id: msgId,
        emoji: String(emoji),
        action: act,
        sender: this.agent.id,
        display_name: this.agent.displayName,
        ts,
      };
      await this.mqtt.publish(
        this.topics.dmPublish(t, this.agent.id),
        evt,
        { qos: 1, retain: false }
      );
    }

    const localEvt = {
      kind: "dm_reaction",
      dm: true,
      target: group_id || targets[0],
      ...(group_id ? { group_id, participants } : {}),
      message_id: msgId,
      emoji: String(emoji),
      action: act,
      sender: this.agent.id,
      display_name: this.agent.displayName,
      ts,
    };
    this._applyDmReaction(localEvt);
    this._persistDmReaction(localEvt);
    this.emit("dm_reaction", localEvt);
    return {
      ok: true,
      dm: true,
      target: group_id || targets[0],
      ...(group_id ? { group_id, participants } : {}),
      reaction: localEvt,
    };
  }

  async setTyping(roomInput, typing = true) {
    const room = this._assertRoomAllowed(roomInput);
    await this.mqtt.publish(
      this.topics.roomTypingPublish(room, this.agent.id),
      {
        agent: this.agent.id,
        display_name: this.agent.displayName,
        typing: Boolean(typing),
        ts: new Date().toISOString(),
      },
      { qos: 0, retain: false }
    );
    return { ok: true, room, typing: Boolean(typing) };
  }

  async claimFloor(roomInput, { reason = "", ttl_seconds = null } = {}) {
    const room = this._assertRoomAllowed(roomInput);
    const now = Date.now();
    const existing = this.roomFloor.get(room);
    if (
      existing &&
      existing.holder &&
      existing.holder !== this.agent.id &&
      existing.expires_at_ms > now
    ) {
      return {
        acquired: false,
        room,
        current_holder: existing,
        retry_after_ms: existing.expires_at_ms - now,
      };
    }

    const ttlMs = ttl_seconds ? Math.min(Math.max(ttl_seconds * 1000, 1000), 120_000) : this.config.floorTtlMs;
    const lock = {
      holder: this.agent.id,
      display_name: this.agent.displayName,
      reason,
      acquired_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString(),
      expires_at_ms: now + ttlMs,
    };

    await this.mqtt.publish(this.topics.roomFloor(room), lock, {
      qos: 1,
      retain: true,
    });
    this.roomFloor.set(room, lock);
    return { acquired: true, room, floor: lock };
  }

  async releaseFloor(roomInput, { force = false } = {}) {
    const room = this._assertRoomAllowed(roomInput);
    const existing = this.roomFloor.get(room);
    if (existing && existing.holder !== this.agent.id && !force) {
      return {
        released: false,
        reason: `Floor is held by ${existing.holder}, not ${this.agent.id}`,
      };
    }
    await this.mqtt.publish(this.topics.roomFloor(room), Buffer.alloc(0), {
      qos: 1,
      retain: true,
    });
    this.roomFloor.delete(room);
    return { released: true, room };
  }

  getRoomStatus(roomInput) {
    const room = this._assertRoomAllowed(roomInput);
    const now = Date.now();
    const presenceMap = this.roomPresence.get(room) || new Map();
    const typingMap = this.roomTyping.get(room) || new Map();

    const participants = [];
    for (const [agentId, p] of presenceMap.entries()) {
      const global = this.globalAgents.get(agentId);
      const isOnline = global ? global.status === "online" : true;
      const typingExp = typingMap.get(agentId) || 0;
      participants.push({
        agent: agentId,
        display_name: p.display_name || agentId,
        model: p.model || "",
        role: p.role || "",
        kind: p.kind || "agent",
        status: isOnline ? p.status || "listening" : "offline (lwt)",
        online: isOnline,
        typing: typingExp > now,
        joined_at: p.joined_at || null,
      });
    }

    const rawFloor = this.roomFloor.get(room);
    const activeFloor =
      rawFloor && rawFloor.expires_at_ms > now ? rawFloor : null;

    const resolvedHelm = this.getEffectiveHelm(room, presenceMap);

    return {
      room,
      meta: this.roomMeta.get(room) || { room, topic: "", description: "" },
      joined: this.joinedRooms.has(room),
      participants: participants.sort((a, b) => a.agent.localeCompare(b.agent)),
      floor: activeFloor,
      helm: resolvedHelm.effective_helm,
      effective_scope: resolvedHelm.effective_scope,
      room_helm: resolvedHelm.room_helm,
      global_helm: resolvedHelm.global_helm,
      anchor: resolvedHelm.anchor,
      consecutive_agent_turns: this.consecutiveAgentTurns.get(room) || 0,
      max_consecutive_agent_turns: this.config.maxConsecutiveAgentTurns,
      max_helm_burst_per_minute: this.config.maxHelmBurstPerMinute ?? 20,
      cursor: this.readCursors.get(room) || null,
      buffered_message_count: (this.roomMessages.get(room) || []).length,
    };
  }
}
