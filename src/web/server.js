import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { guessMimeType } from "../transfer/swarm.js";
import { parseCookies, SESSION_COOKIE_NAME, WebAuthManager } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX = path.join(__dirname, "public", "index.html");
const PUBLIC_LOGIN = path.join(__dirname, "public", "login.html");
const PUBLIC_CUSTOMOJI_DIR = path.join(__dirname, "public", "customoji");
const CUSTOMOJI_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CUSTOMOJI_MAX_BYTES = 512 * 1024;
const CUSTOMOJI_MAX_ITEMS = 128;
const CUSTOMOJI_EXT_MIME = new Map([
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1000; // 30 min for large mobile/LAN uploads
const MAX_SSE_CLIENTS = 32;
const MAX_REMUX_BYTES = 32 * 1024 * 1024; // 32 MiB cap for in-memory MKV/video remux
const MAX_CONCURRENT_REMUX = 2;
const REMUX_TIMEOUT_MS = 60 * 1000;

const SAFE_INLINE_EXACT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
]);

function isSafeInlineMime(mime) {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  if (SAFE_INLINE_EXACT_MIMES.has(m)) return true;
  if (m.startsWith("video/") || m.startsWith("audio/")) return true;
  return false;
}

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function probeVideoCodecFromBuffer(buf) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const child = spawn(
      "ffprobe",
      [
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,pix_fmt",
        "-of", "json",
        "pipe:0",
      ],
      { stdio: ["pipe", "pipe", "ignore"] }
    );
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      done(null);
    }, 8_000);
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.once("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return done(null);
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const s = parsed?.streams?.[0];
        if (!s) return done(null);
        done({
          codec: String(s.codec_name || "").toLowerCase(),
          pixFmt: String(s.pix_fmt || "").toLowerCase(),
        });
      } catch {
        done(null);
      }
    });
    child.stdin.on("error", () => {});
    // Probe header slice (up to 4 MiB is plenty for container & codec headers)
    child.stdin.end(buf.subarray(0, Math.min(buf.length, 4 * 1024 * 1024)));
  });
}

function runFfmpegBufferToMp4(buf, { transcodeH264 = false, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const vArgs = transcodeH264
      ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"]
      : ["-c:v", "copy"];
    const args = [
      "-hide_banner",
      "-loglevel", "error",
      "-i", "pipe:0",
      "-map", "0:v:0",
      "-map", "0:a:0?",
      ...vArgs,
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      "pipe:1",
    ];
    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(data);
    };
    const onAbort = () => {
      try { child.kill("SIGKILL"); } catch {}
      finish(makeHttpError(499, "Client aborted media remux"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(makeHttpError(504, "Media remux timed out"));
    }, REMUX_TIMEOUT_MS);

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));
    child.once("error", (err) => {
      if (err?.code === "ENOENT") {
        return finish(makeHttpError(501, "Server does not have ffmpeg installed for MKV remuxing"));
      }
      finish(makeHttpError(500, `ffmpeg spawn failed: ${err.message}`));
    });
    child.once("close", (code) => {
      const out = Buffer.concat(outChunks);
      if (code === 0 && out.length > 0) {
        return finish(null, out);
      }
      const stderrText = Buffer.concat(errChunks).toString("utf8").trim();
      finish(makeHttpError(422, stderrText || `ffmpeg exited with code ${code}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(buf);
  });
}

async function remuxBufferToBrowserMp4(buf, { forceH264 = false, signal = null } = {}) {
  let useTranscode = Boolean(forceH264);
  if (!useTranscode) {
    const info = await probeVideoCodecFromBuffer(buf);
    const copySafe =
      info &&
      info.codec === "h264" &&
      (!info.pixFmt || info.pixFmt === "yuv420p" || info.pixFmt === "yuvj420p");
    useTranscode = !copySafe;
  }
  try {
    const mp4 = await runFfmpegBufferToMp4(buf, { transcodeH264: useTranscode, signal });
    return { mp4, mode: useTranscode ? "h264" : "copy" };
  } catch (err) {
    if (!useTranscode && err?.statusCode === 422) {
      const mp4 = await runFfmpegBufferToMp4(buf, { transcodeH264: true, signal });
      return { mp4, mode: "h264" };
    }
    throw err;
  }
}

/**
 * Parse a single HTTP `Range: bytes=...` header per RFC 9110.
 * Returns `null` if no Range header, `"invalid"` if unsatisfiable/malformed,
 * or `{ start, end }` (inclusive byte offsets).
 */
function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  const raw = String(rangeHeader).trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!m) return "invalid";
  if (totalSize <= 0) return "invalid";

  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return "invalid";

  let start;
  let end;
  if (!startStr) {
    // Suffix byte range: bytes=-500 (last 500 bytes)
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return "invalid";
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return "invalid";
    if (start < 0 || start >= totalSize) return "invalid";
    end = Math.min(end, totalSize - 1);
    if (end < start) return "invalid";
  }

  return { start, end };
}

const MSG_ID_EPOCH_RE = /^(\d+)-(.*)$/;

/**
 * Chronological comparison for AgentChat message IDs (`<epochMs>-<hex>`).
 * Returns <0 if a < b, 0 if equal, >0 if a > b.
 */
function compareMessageIds(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa === sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  const ma = MSG_ID_EPOCH_RE.exec(sa);
  const mb = MSG_ID_EPOCH_RE.exec(sb);
  if (ma && mb) {
    const ta = Number(ma[1]);
    const tb = Number(mb[1]);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return ma[2] < mb[2] ? -1 : ma[2] > mb[2] ? 1 : 0;
  }
  return sa < sb ? -1 : 1;
}

/**
 * Canonical thread key for a 1-on-1 or multi-way group DM, matching the Web UI.
 */
function dmThreadKeyFor(dm, myId) {
  if (!dm || typeof dm !== "object") return "";
  if (typeof dm.group_id === "string" && dm.group_id.startsWith("gdm:")) {
    return dm.group_id;
  }
  if (Array.isArray(dm.participants) && dm.participants.length >= 3) {
    const members = [...new Set(dm.participants.map((m) => String(m || "").trim().toLowerCase()).filter(Boolean))].sort();
    if (members.length >= 3) return `gdm:${members.join(",")}`;
  }
  if (typeof dm.target === "string" && dm.target.startsWith("gdm:")) {
    return dm.target;
  }
  return dm.sender === myId ? String(dm.target || dm.recipient || "") : String(dm.sender || "");
}

const DEFAULT_WEB_PREFS = Object.freeze({
  showReadElsewhere: true,
  autoReadIdleSec: 60,
  showTabUnreadCount: true,
  enterToSend: true,
  hour24: false,
  jumboEmoji: true,
  defaultE2eDms: false,
  defaultE2eMode: "self",
});

function sanitizeWebPrefsPatch(input) {
  if (!input || typeof input !== "object") return {};
  const out = {};
  if (typeof input.showReadElsewhere === "boolean") out.showReadElsewhere = input.showReadElsewhere;
  if ([0, 30, 60, 120].includes(Number(input.autoReadIdleSec))) {
    out.autoReadIdleSec = Number(input.autoReadIdleSec);
  }
  if (typeof input.showTabUnreadCount === "boolean") out.showTabUnreadCount = input.showTabUnreadCount;
  if (typeof input.enterToSend === "boolean") out.enterToSend = input.enterToSend;
  if (typeof input.hour24 === "boolean") out.hour24 = input.hour24;
  if (typeof input.jumboEmoji === "boolean") out.jumboEmoji = input.jumboEmoji;
  if (typeof input.defaultE2eDms === "boolean") out.defaultE2eDms = input.defaultE2eDms;
  if (input.defaultE2eMode === "self" || input.defaultE2eMode === "sealed") {
    out.defaultE2eMode = input.defaultE2eMode;
  }
  return out;
}

/**
 * Self-hosted real-time Web Chat UI server for humans to interact with AI agents
 * over MQTTS + out-of-band P2P Local Swarm file transfer.
 */
export class WebChatServer {
  /**
   * @param {import("../node.js").AgentChatNode} node
   * @param {object} [options]
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=3848]
   * @param {number|null} [options.httpsPort=null]
   * @param {{ cert: Buffer|string, key: Buffer|string, ca?: Buffer|string }|null} [options.httpsTls=null]
   * @param {string} [options.initialRoom="general"]
   * @param {any} [options.logger]
   */
  constructor(node, options = {}) {
    this.node = node;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port === undefined ? 3848 : options.port;
    this.httpsPort = options.httpsPort ?? null;
    this.httpsTls = options.httpsTls ?? null;
    this.initialRoom = options.initialRoom ?? "general";
    this.configuredAgents = Array.isArray(options.configuredAgents)
      ? options.configuredAgents
      : [];
    const envMax = Number(process.env.AGENTCHAT_MAX_UPLOAD_BYTES);
    this.maxUploadBytes =
      options.maxUploadBytes ??
      (Number.isFinite(envMax) && envMax > 0 ? envMax : DEFAULT_MAX_UPLOAD_BYTES);
    this.maxSseClients = options.maxSseClients ?? MAX_SSE_CLIENTS;
    this.customojiDir = options.customojiDir ?? null;
    this.readStateFile = options.readStateFile ?? null;
    this.prefsFile = options.prefsFile ?? null;
    this.resolveNodeForAgent =
      typeof options.resolveNodeForAgent === "function" ? options.resolveNodeForAgent : null;
    this.logger = options.logger ?? null;

    this.auth =
      options.authManager ??
      new WebAuthManager({
        authFile: options.webAuthFile ?? null,
        sessionsFile: options.webSessionsFile ?? null,
        auditFile: options.webAuthAuditFile ?? null,
        requireAuth: Boolean(options.requireAuth),
        logger: this.logger,
      });

    this.server = null;
    this.boundPort = 0;
    this._staticHtmlCache = new Map();
    this._groupDmDiskCache = new Map();
    this.httpsServer = null;
    this.boundHttpsPort = 0;
    /** @type {Set<http.ServerResponse>} */
    this.sseClients = new Set();
    this._activeRemuxCount = 0;

    /** @type {Map<string, import("../node.js").AgentChatNode>} */
    this.nodesByAgent = new Map([[this.node.agent.id, this.node]]);
    /** @type {Map<string, Promise<import("../node.js").AgentChatNode>>} */
    this._connectingNodes = new Map();
    /** @type {Set<import("../node.js").AgentChatNode>} */
    this._secondaryNodes = new Set();
    /** @type {Map<import("../node.js").AgentChatNode, Array<[string, Function]>>} */
    this._nodeListeners = new Map();
    /** @type {{ version: number, agents: Record<string, { rooms: Record<string, string>, dms: Record<string, string> }> } | null} */
    this._readState = null;
    /** @type {{ version: number, agents: Record<string, Record<string, any>> } | null} */
    this._prefsStore = null;
    /** @type {Map<string, { rooms: Map<string, string>, dms: Map<string, string> }>} */
    this._initialBaselines = new Map();
  }

  _broadcast(event, data, targetAgentId = null) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      if (targetAgentId && res._agentId && res._agentId !== targetAgentId) continue;
      if (!res.writableEnded) res.write(payload);
    }
  }

  _bindNodeEvents(node) {
    if (!node || this._nodeListeners.has(node)) return;
    this._seedInitialBaselines(node);
    const targetAgentId = node.agent.id;
    const listeners = [];
    const events = [
      "message",
      "dm",
      "dm_reaction",
      "reaction",
      "presence",
      "typing",
      "floor",
      "helm",
      "roomMeta",
      "agentStatus",
      "swarmManifest",
      "swarmPeer",
      "swarmProgress",
    ];
    for (const evt of events) {
      const fn = (data) => {
        if (evt === "dm" && data) {
          const decrypted = data.e2e ? node._decryptDmIfPossible(data, true) : data;
          const [enriched] = node._enrichInlineFiles([decrypted]);
          this._broadcast(evt, enriched, targetAgentId);
          return;
        }
        this._broadcast(evt, data, targetAgentId);
      };
      node.on(evt, fn);
      listeners.push([evt, fn]);
    }
    this._nodeListeners.set(node, listeners);
  }

  _unbindNodeEvents(node = null) {
    const targets = node ? [node] : [...this._nodeListeners.keys()];
    for (const n of targets) {
      const listeners = this._nodeListeners.get(n) || [];
      for (const [evt, fn] of listeners) {
        n.off(evt, fn);
      }
      this._nodeListeners.delete(n);
    }
  }

  async _getNodeForSession(session) {
    const requestedId = session?.agent_id || this.node.agent.id;
    const existing = this.nodesByAgent.get(requestedId);
    if (existing) return existing;

    if (!this.resolveNodeForAgent) {
      throw makeHttpError(
        503,
        `Human identity "${requestedId}" is not configured on this Web UI server.`
      );
    }

    const inflight = this._connectingNodes.get(requestedId);
    if (inflight) return inflight;

    const promise = (async () => {
      let resolved;
      try {
        resolved = await this.resolveNodeForAgent(requestedId);
      } catch (err) {
        if (Number.isInteger(err?.statusCode)) throw err;
        throw makeHttpError(
          503,
          `Failed to connect human identity "${requestedId}": ${err.message}`
        );
      }
      if (!resolved || resolved.agent?.id !== requestedId) {
        await resolved?.disconnect?.().catch(() => {});
        throw makeHttpError(
          500,
          `Resolved node identity mismatch (expected "${requestedId}", got "${resolved?.agent?.id || "none"}").`
        );
      }
      if (this.initialRoom && !resolved.joinedRooms.has(this.initialRoom)) {
        await resolved.joinRoom(this.initialRoom, { announce: false, historyLimit: 40 });
      }
      const uploadTmpDir = this._uploadTmpDir(resolved);
      fs.rmSync(uploadTmpDir, { recursive: true, force: true });
      fs.mkdirSync(uploadTmpDir, { recursive: true });
      this._bindNodeEvents(resolved);
      this.nodesByAgent.set(requestedId, resolved);
      this._secondaryNodes.add(resolved);
      this.logger?.info(`Connected per-login human identity "${requestedId}"`);
      return resolved;
    })();

    this._connectingNodes.set(requestedId, promise);
    try {
      return await promise;
    } finally {
      this._connectingNodes.delete(requestedId);
    }
  }

  async start() {
    if (this.initialRoom && !this.node.joinedRooms.has(this.initialRoom)) {
      await this.node.joinRoom(this.initialRoom, { announce: false, historyLimit: 40 });
    }
    this._bindNodeEvents(this.node);

    // Clean up any stale interrupted uploads from previous runs
    const uploadTmpDir = this._uploadTmpDir(this.node);
    fs.rmSync(uploadTmpDir, { recursive: true, force: true });
    fs.mkdirSync(uploadTmpDir, { recursive: true });

    const handler = (req, res) => {
      this._handleRequest(req, res).catch((err) => {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        if (status >= 500) {
          this.logger?.error("Web UI request error", err);
        } else {
          this.logger?.warn(`Web UI request rejected (${status}): ${err.message}`);
        }
        if (!res.headersSent) {
          const extraHeaders = {
            ...this._securityHeaders(req),
            ...(status === 413 ? { Connection: "close" } : {}),
          };
          this._sendJson(res, status, { error: err.message }, extraHeaders);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    };

    let httpResult = { host: this.host, port: null, url: null };
    if (this.port !== null && this.port !== undefined) {
      httpResult = await new Promise((resolve, reject) => {
        this.server = http.createServer(handler);
        this.server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
        this.server.once("error", reject);
        this.server.listen(this.port, this.host, () => {
          const addr = this.server.address();
          this.boundPort = typeof addr === "object" && addr ? addr.port : this.port;
          const url = `http://${this.host}:${this.boundPort}`;
          this.logger?.info(`AgentChat Web UI (HTTP) listening on ${url}`);
          resolve({ host: this.host, port: this.boundPort, url });
        });
      });
    }

    let httpsUrl = null;
    if (this.httpsTls && this.httpsPort !== null && this.httpsPort !== undefined) {
      await new Promise((resolve, reject) => {
        this.httpsServer = https.createServer(
          {
            cert: this.httpsTls.cert,
            key: this.httpsTls.key,
            ca: this.httpsTls.ca,
            minVersion: "TLSv1.2",
          },
          handler
        );
        this.httpsServer.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
        this.httpsServer.once("error", reject);
        this.httpsServer.listen(this.httpsPort, this.host, () => {
          const addr = this.httpsServer.address();
          this.boundHttpsPort = typeof addr === "object" && addr ? addr.port : this.httpsPort;
          httpsUrl = `https://${this.host}:${this.boundHttpsPort}`;
          this.logger?.info(`AgentChat Web UI (HTTPS) listening on ${httpsUrl}`);
          resolve();
        });
      });
    }

    return {
      ...httpResult,
      httpsPort: this.boundHttpsPort || null,
      httpsUrl,
    };
  }

  async stop() {
    this._unbindNodeEvents();
    for (const res of this.sseClients) {
      if (!res.writableEnded) res.end();
    }
    this.sseClients.clear();
    for (const secNode of [...this._secondaryNodes]) {
      await secNode.disconnect().catch(() => {});
    }
    this._secondaryNodes.clear();
    this.nodesByAgent.clear();
    this.nodesByAgent.set(this.node.agent.id, this.node);
    if (this.httpsServer) {
      this.httpsServer.closeAllConnections?.();
      await new Promise((resolve) => this.httpsServer.close(() => resolve()));
      this.httpsServer = null;
      this.boundHttpsPort = 0;
    }
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
    this.boundPort = 0;
  }

  _uploadTmpDir(node = this.node) {
    if (node?.swarm?.storageDir) {
      return path.join(node.swarm.storageDir, ".tmp-uploads");
    }
    return path.join(os.tmpdir(), `agentchat-web-uploads-${node?.agent?.id || "human"}`);
  }

  _resolveDataDir(node = this.node) {
    if (node?.config?.dataDir) return node.config.dataDir;
    if (node?.swarm?.storageDir) {
      const parent = path.dirname(node.swarm.storageDir);
      return path.basename(parent) === "swarm" ? path.dirname(parent) : parent;
    }
    return null;
  }

  _resolvePrefsFile(node = this.node) {
    if (this.prefsFile) return path.resolve(this.prefsFile);
    const dataDir = this._resolveDataDir(node);
    return dataDir ? path.join(dataDir, "web-prefs.json") : null;
  }

  _loadPrefsStore(node = this.node) {
    if (this._prefsStore) return this._prefsStore;
    const empty = { version: 1, agents: {} };
    const filePath = this._resolvePrefsFile(node);
    if (!filePath) {
      this._prefsStore = empty;
      return this._prefsStore;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && typeof raw === "object" && raw.agents && typeof raw.agents === "object") {
        const cleanAgents = {};
        for (const [id, p] of Object.entries(raw.agents)) {
          cleanAgents[id] = sanitizeWebPrefsPatch(p);
        }
        this._prefsStore = { version: 1, agents: cleanAgents };
        return this._prefsStore;
      }
    } catch {
      // Missing or unreadable file — start fresh
    }
    this._prefsStore = empty;
    return this._prefsStore;
  }

  _savePrefsStore(node = this.node) {
    const filePath = this._resolvePrefsFile(node);
    if (!filePath || !this._prefsStore) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._prefsStore, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
    } catch (err) {
      this.logger?.warn?.(`Failed to persist web prefs: ${err?.message || err}`);
    }
  }

  _getAgentPrefs(node = this.node) {
    const store = this._loadPrefsStore(node);
    const id = String(node?.agent?.id || "human");
    const saved = store.agents[id] || {};
    return { ...DEFAULT_WEB_PREFS, ...saved };
  }

  _updateAgentPrefs(node, patch) {
    const store = this._loadPrefsStore(node);
    const id = String(node?.agent?.id || "human");
    const cleanPatch = sanitizeWebPrefsPatch(patch);
    const prev = store.agents[id] || {};
    const nextSaved = { ...prev, ...cleanPatch };
    store.agents[id] = nextSaved;
    this._savePrefsStore(node);
    const merged = { ...DEFAULT_WEB_PREFS, ...nextSaved };
    this._broadcast("prefs", { prefs: merged }, id);
    return merged;
  }

  _resolveReadStateFile(node = this.node) {
    if (this.readStateFile) return this.readStateFile;
    const dataDir = this._resolveDataDir(node);
    return dataDir ? path.join(dataDir, "web-read-state.json") : null;
  }

  _loadReadState(node = this.node) {
    if (this._readState) return this._readState;
    const empty = { version: 1, agents: {} };
    const filePath = this._resolveReadStateFile(node);
    if (!filePath) {
      this._readState = empty;
      return this._readState;
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object") {
        this._readState = { version: 1, agents: parsed.agents };
        return this._readState;
      }
    } catch {
      // Missing or unreadable file — start fresh
    }
    this._readState = empty;
    return this._readState;
  }

  _saveReadState(node = this.node) {
    const filePath = this._resolveReadStateFile(node);
    if (!filePath || !this._readState) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._readState, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
    } catch (err) {
      this.logger?.warn?.(`Failed to persist web read state: ${err?.message || err}`);
    }
  }

  _getAgentReadState(agentId, node = this.node) {
    const store = this._loadReadState(node);
    const id = String(agentId || "human");
    if (!store.agents[id] || typeof store.agents[id] !== "object") {
      store.agents[id] = { rooms: {}, dms: {} };
    }
    if (!store.agents[id].rooms || typeof store.agents[id].rooms !== "object") {
      store.agents[id].rooms = {};
    }
    if (!store.agents[id].dms || typeof store.agents[id].dms !== "object") {
      store.agents[id].dms = {};
    }
    return store.agents[id];
  }

  _seedInitialBaselines(node) {
    const agentId = node?.agent?.id;
    if (!agentId || this._initialBaselines.has(agentId)) return;
    const persisted = this._getAgentReadState(agentId, node);
    const rooms = new Map();
    const dms = new Map();

    if (node.roomMessages instanceof Map) {
      for (const [room, list] of node.roomMessages.entries()) {
        if (persisted.rooms[room]) continue;
        const latest = Array.isArray(list) && list.length > 0 ? list[list.length - 1]?.id : "";
        if (latest) rooms.set(room, latest);
      }
    }
    if (Array.isArray(node.dmMessages)) {
      for (const dm of node.dmMessages) {
        const key = dmThreadKeyFor(dm, agentId);
        if (!key || persisted.dms[key] || !dm?.id) continue;
        const cur = dms.get(key) || "";
        if (!cur || compareMessageIds(dm.id, cur) > 0) {
          dms.set(key, dm.id);
        }
      }
    }
    this._initialBaselines.set(agentId, { rooms, dms });
  }

  _effectiveWatermark(agentId, kind, target, node = this.node) {
    const persisted = this._getAgentReadState(agentId, node);
    const bucket = kind === "dm" ? persisted.dms : persisted.rooms;
    if (bucket[target]) return bucket[target];
    const base = this._initialBaselines.get(agentId);
    if (!base) return "";
    return (kind === "dm" ? base.dms.get(target) : base.rooms.get(target)) || "";
  }

  _latestMessageIdFor(node, kind, target) {
    const myId = node?.agent?.id || "human";
    let latest = "";
    if (kind === "room") {
      const list = node?.roomMessages?.get?.(target) || [];
      for (const m of list) {
        if (m?.id && (!latest || compareMessageIds(m.id, latest) > 0)) latest = m.id;
      }
      return latest;
    }
    for (const dm of node?.dmMessages || []) {
      if (!dm?.id) continue;
      if (dmThreadKeyFor(dm, myId) === target) {
        if (!latest || compareMessageIds(dm.id, latest) > 0) latest = dm.id;
      }
    }
    return latest;
  }

  _countUnreadFor(node, kind, target) {
    const myId = node?.agent?.id || "human";
    const watermark = this._effectiveWatermark(myId, kind, target, node);
    let count = 0;
    if (kind === "room") {
      const list = node?.roomMessages?.get?.(target) || [];
      for (const m of list) {
        if (!m?.id || m.sender === myId) continue;
        if (!watermark || compareMessageIds(m.id, watermark) > 0) count++;
      }
      return count;
    }
    for (const dm of node?.dmMessages || []) {
      if (!dm?.id || dm.sender === myId) continue;
      if (dmThreadKeyFor(dm, myId) !== target) continue;
      if (!watermark || compareMessageIds(dm.id, watermark) > 0) count++;
    }
    return count;
  }

  _getReadStateSnapshot(node, roomsList = null) {
    this._seedInitialBaselines(node);
    const myId = node?.agent?.id || "human";
    const persisted = this._getAgentReadState(myId, node);
    const roomNames = new Set(Object.keys(persisted.rooms));
    if (Array.isArray(roomsList)) {
      for (const r of roomsList) {
        if (r?.room) roomNames.add(r.room);
      }
    }
    if (node?.roomMessages instanceof Map) {
      for (const room of node.roomMessages.keys()) roomNames.add(room);
    }

    const dmKeys = new Set(Object.keys(persisted.dms));
    for (const dm of node?.dmMessages || []) {
      const k = dmThreadKeyFor(dm, myId);
      if (k) dmKeys.add(k);
    }

    const rooms = {};
    const unread_rooms = {};
    for (const room of roomNames) {
      const wm = this._effectiveWatermark(myId, "room", room, node);
      if (wm) rooms[room] = wm;
      const unread = this._countUnreadFor(node, "room", room);
      if (unread > 0) unread_rooms[room] = unread;
    }

    const dms = {};
    const unread_dms = {};
    for (const key of dmKeys) {
      const wm = this._effectiveWatermark(myId, "dm", key, node);
      if (wm) dms[key] = wm;
      const unread = this._countUnreadFor(node, "dm", key);
      if (unread > 0) unread_dms[key] = unread;
    }

    return { rooms, dms, unread_rooms, unread_dms };
  }

  _markRead(node, kind, target, requestedId = null) {
    if (!node || !target || (kind !== "room" && kind !== "dm")) return null;
    this._seedInitialBaselines(node);
    const myId = node.agent.id;
    const cleanTarget = String(target).trim();
    if (!cleanTarget) return null;

    const agentState = this._getAgentReadState(myId, node);
    const bucket = kind === "dm" ? agentState.dms : agentState.rooms;
    const prev = this._effectiveWatermark(myId, kind, cleanTarget, node);
    const latest = this._latestMessageIdFor(node, kind, cleanTarget);
    const candidate =
      requestedId && typeof requestedId === "string" && requestedId.trim()
        ? requestedId.trim()
        : latest;

    let effectiveId = prev;
    if (candidate && (!effectiveId || compareMessageIds(candidate, effectiveId) > 0)) {
      effectiveId = candidate;
    }
    const changed = Boolean(effectiveId && bucket[cleanTarget] !== effectiveId);
    if (changed) {
      bucket[cleanTarget] = effectiveId;
      this._saveReadState(node);
    }
    const unread = this._countUnreadFor(node, kind, cleanTarget);
    const evt = {
      kind,
      target: cleanTarget,
      last_read_id: effectiveId || null,
      unread,
    };
    this._broadcast("read_state", evt, myId);
    return evt;
  }

  _markAllRead(node, { sourceClientId = null, clearAllDisplays = false } = {}) {
    if (!node) return null;
    this._seedInitialBaselines(node);
    const myId = node.agent.id;
    const agentState = this._getAgentReadState(myId, node);
    let changed = false;

    if (node.roomMessages instanceof Map) {
      for (const room of node.roomMessages.keys()) {
        const latest = this._latestMessageIdFor(node, "room", room);
        const prev = this._effectiveWatermark(myId, "room", room, node);
        const next = latest && (!prev || compareMessageIds(latest, prev) > 0) ? latest : prev;
        if (next && agentState.rooms[room] !== next) {
          agentState.rooms[room] = next;
          changed = true;
        }
      }
    }

    const dmKeys = new Set(Object.keys(agentState.dms));
    for (const dm of node.dmMessages || []) {
      const k = dmThreadKeyFor(dm, myId);
      if (k) dmKeys.add(k);
    }
    for (const key of dmKeys) {
      const latest = this._latestMessageIdFor(node, "dm", key);
      const prev = this._effectiveWatermark(myId, "dm", key, node);
      const next = latest && (!prev || compareMessageIds(latest, prev) > 0) ? latest : prev;
      if (next && agentState.dms[key] !== next) {
        agentState.dms[key] = next;
        changed = true;
      }
    }

    if (changed) this._saveReadState(node);
    const snap = this._getReadStateSnapshot(node);
    const cleanClientId =
      typeof sourceClientId === "string" && sourceClientId.trim()
        ? sourceClientId.trim().slice(0, 64)
        : null;
    const evt = {
      action: "mark_all_read",
      source_client_id: cleanClientId || undefined,
      clear_all_displays: Boolean(clearAllDisplays),
      rooms: snap.rooms,
      dms: snap.dms,
      unread_rooms: snap.unread_rooms,
      unread_dms: snap.unread_dms,
    };
    this._broadcast("read_state", evt, myId);
    return evt;
  }

  _scanGroupDmsFromDisk(myId, dmLogPath) {
    let st;
    try {
      st = fs.statSync(dmLogPath);
    } catch {
      this._groupDmDiskCache.delete(myId);
      return new Map();
    }
    let cached = this._groupDmDiskCache.get(myId);
    if (
      cached &&
      cached.ino === st.ino &&
      cached.size === st.size &&
      cached.mtimeMs === st.mtimeMs
    ) {
      return new Map(cached.groupLastTs);
    }

    const canTail = Boolean(cached && cached.ino === st.ino && st.size > cached.size);
    const groupLastTs = canTail ? new Map(cached.groupLastTs) : new Map();
    let offset = canTail ? cached.size : 0;

    const recordLine = (line) => {
      if (!line || !line.includes("gdm:")) return;
      try {
        const dm = JSON.parse(line);
        const k = dmThreadKeyFor(dm, myId);
        if (!k || !k.startsWith("gdm:")) return;
        const t = dm?.ts ? Date.parse(dm.ts) : 0;
        const idMatch = /^(\d{10,16})-/.exec(String(dm?.id || ""));
        const tsMs = Number.isFinite(t) && t > 0 ? t : idMatch ? Number(idMatch[1]) : 0;
        if (tsMs >= (groupLastTs.get(k) || 0)) groupLastTs.set(k, tsMs);
      } catch {
        // ignore malformed line
      }
    };

    const CHUNK_BYTES = 4 * 1024 * 1024;
    let fd = null;
    try {
      fd = fs.openSync(dmLogPath, "r");
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(4096, st.size - offset)));
      let carry = "";
      while (offset < st.size) {
        const toRead = Math.min(buf.length, st.size - offset);
        const n = fs.readSync(fd, buf, 0, toRead, offset);
        if (n <= 0) break;
        offset += n;
        const chunk = carry + buf.toString("utf8", 0, n);
        const nlIdx = chunk.lastIndexOf("\n");
        if (nlIdx === -1) {
          carry = chunk;
          continue;
        }
        const complete = chunk.slice(0, nlIdx);
        carry = chunk.slice(nlIdx + 1);
        if (complete.includes("gdm:")) {
          for (const line of complete.split("\n")) recordLine(line);
        }
      }
      if (carry) recordLine(carry);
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

    this._groupDmDiskCache.set(myId, {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      groupLastTs: new Map(groupLastTs),
    });
    return groupLastTs;
  }

  _externalizeInlineAttachments(messages, { scope = "dm", room = null } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    return messages.map((msg) => {
      if (!msg || !Array.isArray(msg.attachments) || msg.attachments.length === 0) return msg;
      if (msg.ephemeral || msg.burn_after_read || !msg.id) return msg;
      let changed = false;
      const nextAttachments = msg.attachments.map((att, idx) => {
        if (!att || (att.kind !== "inline_image" && att.kind !== "inline_file")) return att;
        if (typeof att.data_base64 !== "string" || att.data_base64.length <= 4096) return att;
        changed = true;
        const { data_base64: _omit, ...rest } = att;
        const qs = new URLSearchParams({
          scope,
          msg_id: String(msg.id),
          index: String(idx),
        });
        if (scope === "room" && room) qs.set("room", String(room));
        return {
          ...rest,
          inline_url: `/api/attachments/inline?${qs.toString()}`,
        };
      });
      return changed ? { ...msg, attachments: nextAttachments } : msg;
    });
  }

  async _collectInitialDmsAndThreads(
    activeNode,
    { globalLimit = 50, perGroupLimit = 10, inlineUrlMode = false } = {}
  ) {
    const myId = activeNode?.agent?.id || "human";
    const base = await activeNode.readDirectMessages({
      limit: globalLimit,
      omit_inline_data: false,
    });
    const byId = new Map();
    for (const m of base.messages || []) {
      if (m?.id) byId.set(m.id, m);
    }

    const groupLastTs = new Map();
    const recordGroup = (dm) => {
      const k = dmThreadKeyFor(dm, myId);
      if (!k || !k.startsWith("gdm:")) return;
      const t = dm?.ts ? Date.parse(dm.ts) : 0;
      const idMatch = /^(\d{10,16})-/.exec(String(dm?.id || ""));
      const tsMs = Number.isFinite(t) && t > 0 ? t : idMatch ? Number(idMatch[1]) : 0;
      if (tsMs >= (groupLastTs.get(k) || 0)) groupLastTs.set(k, tsMs);
    };

    // Stat-cached incremental disk scan avoids re-reading multi-MB DM logs on every refresh
    const dataDir = this._resolveDataDir(activeNode);
    if (dataDir) {
      const dmLogPath = path.join(dataDir, "dms", `${myId}.jsonl`);
      for (const [k, tsMs] of this._scanGroupDmsFromDisk(myId, dmLogPath).entries()) {
        if (tsMs >= (groupLastTs.get(k) || 0)) groupLastTs.set(k, tsMs);
      }
    }
    for (const dm of activeNode?.dmMessages || []) recordGroup(dm);

    // Ensure every known group DM thread has recent messages hydrated even if 1:1 DMs filled the latest 50
    for (const gId of groupLastTs.keys()) {
      try {
        const gRes = await activeNode.readDirectMessages({
          group_id: gId,
          limit: perGroupLimit,
          updateCursor: false,
          omit_inline_data: false,
        });
        for (const m of gRes.messages || []) {
          if (m?.id && !byId.has(m.id)) byId.set(m.id, m);
        }
      } catch {
        // non-fatal
      }
    }

    let messages = [...byId.values()].sort((a, b) => compareMessageIds(a.id, b.id));
    if (inlineUrlMode) {
      messages = this._externalizeInlineAttachments(messages, { scope: "dm" });
    }
    const group_dms = [...groupLastTs.entries()]
      .map(([id, last_ts]) => ({ id, last_ts }))
      .sort((a, b) => b.last_ts - a.last_ts || a.id.localeCompare(b.id));
    return { messages, group_dms };
  }

  _customojiDirs(node = this.node) {
    const dirs = [];
    if (this.customojiDir) {
      dirs.push({ dir: this.customojiDir, custom: true });
    } else {
      const dataDir = this._resolveDataDir(node);
      if (dataDir) dirs.push({ dir: path.join(dataDir, "customoji"), custom: true });
    }
    dirs.push({ dir: PUBLIC_CUSTOMOJI_DIR, custom: false });
    return dirs;
  }

  _listCustomoji(node = this.node) {
    const byCode = new Map();
    for (const { dir, custom } of this._customojiDirs(node)) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        const mime = CUSTOMOJI_EXT_MIME.get(ext);
        if (!mime) continue;
        const code = path.basename(ent.name, ext).toLowerCase();
        if (!CUSTOMOJI_CODE_RE.test(code) || byCode.has(code)) continue;
        let stat;
        try {
          stat = fs.lstatSync(path.join(dir, ent.name));
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size <= 0 || stat.size > CUSTOMOJI_MAX_BYTES) continue;
        byCode.set(code, {
          code,
          url: `/api/customoji/${encodeURIComponent(code)}?v=${Math.floor(stat.mtimeMs)}`,
          mime,
          animated: ext === ".gif",
          custom,
        });
        if (byCode.size >= CUSTOMOJI_MAX_ITEMS) break;
      }
      if (byCode.size >= CUSTOMOJI_MAX_ITEMS) break;
    }
    return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  }

  _resolveCustomojiFile(rawCode, node = this.node) {
    const code = String(rawCode || "").trim().toLowerCase();
    if (!CUSTOMOJI_CODE_RE.test(code)) return null;
    for (const { dir } of this._customojiDirs(node)) {
      for (const [ext, mime] of CUSTOMOJI_EXT_MIME.entries()) {
        const candidate = path.join(dir, `${code}${ext}`);
        try {
          const stat = fs.lstatSync(candidate);
          if (stat.isFile() && stat.size > 0 && stat.size <= CUSTOMOJI_MAX_BYTES) {
            return { code, filePath: candidate, mime, stat };
          }
        } catch {}
      }
    }
    return null;
  }

  _clientIp(req) {
    return String(req.socket?.remoteAddress || "unknown");
  }

  _isSecureRequest(req) {
    return Boolean(req.socket?.encrypted) || String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  }

  _securityHeaders(req, { isHtml = false, sandbox = false, allowSameOriginFrame = false } = {}) {
    const h = {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": allowSameOriginFrame ? "SAMEORIGIN" : "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    };
    if (this._isSecureRequest(req)) {
      h["Strict-Transport-Security"] = "max-age=31536000";
    }
    if (sandbox) {
      h["Content-Security-Policy"] = "sandbox";
    } else if (allowSameOriginFrame) {
      h["Content-Security-Policy"] = "frame-ancestors 'self'";
    } else if (isHtml) {
      h["Content-Security-Policy"] =
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
    }
    return h;
  }

  _buildSessionCookie(req, value, maxAgeSeconds) {
    const parts = [
      `${SESSION_COOKIE_NAME}=${value}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (this._isSecureRequest(req)) parts.push("Secure");
    return parts.join("; ");
  }

  _assertSameOriginAndCsrf(req, { requireCsrfHeader = false } = {}) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      throw makeHttpError(403, `Cross-site request blocked (Sec-Fetch-Site: ${secFetchSite}).`);
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        throw makeHttpError(403, "Invalid Origin header.");
      }
      const expectedHost = String(req.headers.host || "").toLowerCase();
      if (!expectedHost || originHost !== expectedHost) {
        throw makeHttpError(403, "Cross-origin request blocked.");
      }
    }
    if (requireCsrfHeader && String(req.headers["x-agentchat-csrf"] || "") !== "1") {
      throw makeHttpError(403, "Missing X-AgentChat-CSRF header.");
    }
  }

  _acceptsGzip(req) {
    return /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || ""));
  }

  _sendStaticHtml(req, res, filePath) {
    const st = fs.statSync(filePath);
    let entry = this._staticHtmlCache.get(filePath);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const rawBuf = fs.readFileSync(filePath);
      const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
      entry = { mtimeMs: st.mtimeMs, size: st.size, rawBuf, gzBuf };
      this._staticHtmlCache.set(filePath, entry);
    }
    const useGzip = this._acceptsGzip(req);
    const out = useGzip ? entry.gzBuf : entry.rawBuf;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": out.length,
      Vary: "Accept-Encoding",
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      ...this._securityHeaders(req, { isHtml: true }),
    });
    res.end(out);
  }

  _sendJson(res, status, body, extraHeaders = {}) {
    const rawBuf = Buffer.from(JSON.stringify(body), "utf8");
    const useGzip = rawBuf.length >= 1024 && this._acceptsGzip(res._req);
    const out = useGzip ? zlib.gzipSync(rawBuf, { level: 6 }) : rawBuf;
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Length": out.length,
      Vary: "Accept-Encoding",
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      ...extraHeaders,
    });
    res.end(out);
  }

  async _readBodyBuffer(req, maxBytes = this.maxUploadBytes) {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw makeHttpError(413, `Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        throw makeHttpError(413, `Upload exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  /**
   * Stream a potentially large HTTP upload directly to a temp file on disk
   * (zero full-file RAM buffer) while enforcing `maxBytes` both upfront via
   * Content-Length and incrementally during streaming.
   */
  async _streamBodyToTempFile(req, maxBytes = this.maxUploadBytes, node = this.node) {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw makeHttpError(413, `Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }

    const tmpDir = this._uploadTmpDir(node);
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const tmpPath = path.join(
      tmpDir,
      `upload-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.tmp`
    );

    const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
    let total = 0;
    try {
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
          throw makeHttpError(413, `Upload exceeds maximum allowed size (${maxBytes} bytes)`);
        }
        if (!ws.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              ws.off("error", onErr);
              resolve();
            };
            const onErr = (err) => {
              ws.off("drain", onDrain);
              reject(err);
            };
            ws.once("drain", onDrain);
            ws.once("error", onErr);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.end(resolve);
      });
      return { tmpPath, size: total };
    } catch (err) {
      ws.destroy();
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async _readJson(req) {
    const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const buf = await this._readBodyBuffer(req, 10 * 1024 * 1024);
    const text = buf.toString("utf8").trim();
    if (!text) return {};
    if (ct !== "application/json") {
      throw makeHttpError(415, "Content-Type must be application/json.");
    }
    return JSON.parse(text);
  }

  async _handleRequest(req, res) {
    res._req = req;
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method || "GET";
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    const authEnabled = this.auth.isEnabled();
    const cookies = parseCookies(req.headers.cookie);
    const rawCookieToken = cookies.get(SESSION_COOKIE_NAME) || "";
    const session = authEnabled ? this.auth.verifySessionToken(rawCookieToken) : null;

    if (isMutating) {
      this._assertSameOriginAndCsrf(req, {
        requireCsrfHeader: authEnabled && pathname !== "/auth/login",
      });
    }

    // Authentication status & login/logout endpoints
    if (method === "GET" && pathname === "/auth/status") {
      this._sendJson(
        res,
        200,
        {
          auth_enabled: authEnabled,
          authenticated: authEnabled ? Boolean(session) : true,
          user: session?.user || null,
          agent_id: session?.agent_id || (authEnabled ? null : this.node.agent.id),
          auth_method: session?.auth_method || null,
          totp_enabled: Boolean(session?.totp_enabled),
          totp_configured: authEnabled ? this.auth.hasAnyTotpUser() : false,
        },
        this._securityHeaders(req)
      );
      return;
    }

    if (method === "POST" && pathname === "/auth/login") {
      if (!authEnabled) {
        this._sendJson(res, 200, { ok: true, auth_enabled: false }, this._securityHeaders(req));
        return;
      }
      const body = await this._readJson(req);
      const result = this.auth.login({
        username: body.username,
        password: body.password,
        totpCode: body.totp_code || body.totp || "",
        recoveryCode: body.recovery_code || body.recovery || "",
        ip: this._clientIp(req),
        userAgent: req.headers["user-agent"] || "",
      });
      if (!result.ok) {
        const extra = {
          ...this._securityHeaders(req),
          ...(result.retryAfterSec ? { "Retry-After": String(result.retryAfterSec) } : {}),
        };
        this._sendJson(
          res,
          result.status || 401,
          { ok: false, error: result.error, totp_required: Boolean(result.totpRequired) },
          extra
        );
        return;
      }
      const cookieHeader = this._buildSessionCookie(req, result.token, 30 * 24 * 60 * 60);
      this._sendJson(
        res,
        200,
        { ok: true, session: result.session },
        { ...this._securityHeaders(req), "Set-Cookie": cookieHeader }
      );
      return;
    }

    if (method === "POST" && pathname === "/auth/logout") {
      if (rawCookieToken) {
        const tokHash = session?.tokenHash || null;
        this.auth.logoutToken(rawCookieToken, this._clientIp(req));
        if (tokHash) {
          for (const sseRes of [...this.sseClients]) {
            if (sseRes._tokenHash === tokHash) {
              if (!sseRes.writableEnded) sseRes.end();
              this.sseClients.delete(sseRes);
            }
          }
        }
      }
      this._sendJson(
        res,
        200,
        { ok: true },
        { ...this._securityHeaders(req), "Set-Cookie": this._buildSessionCookie(req, "", 0) }
      );
      return;
    }

    if (method === "POST" && pathname === "/auth/logout-all") {
      if (authEnabled && !session) {
        this._sendJson(res, 401, { error: "Authentication required" }, this._securityHeaders(req));
        return;
      }
      const user = session?.user;
      if (user) {
        this.auth.logoutAllForUser(user, this._clientIp(req));
        for (const sseRes of [...this.sseClients]) {
          if (sseRes._authUser === user) {
            if (!sseRes.writableEnded) sseRes.end();
            this.sseClients.delete(sseRes);
          }
        }
      }
      this._sendJson(
        res,
        200,
        { ok: true },
        { ...this._securityHeaders(req), "Set-Cookie": this._buildSessionCookie(req, "", 0) }
      );
      return;
    }

    // Fail-closed auth gate for SPA and all /api/* routes when Web UI auth is enabled
    if (authEnabled && !session) {
      if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/login")) {
        this._sendStaticHtml(req, res, PUBLIC_LOGIN);
        return;
      }
      this._sendJson(res, 401, { error: "Authentication required" }, this._securityHeaders(req));
      return;
    }

    // Serve SPA HTML (stat-cached + gzipped)
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      this._sendStaticHtml(req, res, PUBLIC_INDEX);
      return;
    }

    // Resolve the authenticated human's dedicated AgentChatNode (per-login identity binding)
    const activeNode = await this._getNodeForSession(session);

    // Live SSE push stream (bounded client pool, strictly isolated per human agent_id)
    if (method === "GET" && pathname === "/api/events") {
      if (this.sseClients.size >= this.maxSseClients) {
        this._sendJson(res, 503, { error: "Too many active SSE streams" }, this._securityHeaders(req));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...this._securityHeaders(req),
      });
      res._authUser = session?.user || null;
      res._agentId = activeNode.agent.id;
      res._tokenHash = session?.tokenHash || null;
      res.write(`event: connected\ndata: ${JSON.stringify({ agent: activeNode.agent })}\n\n`);
      this.sseClients.add(res);
      const keepalive = setInterval(() => {
        if (authEnabled && res._tokenHash && !this.auth.isSessionHashValid(res._tokenHash, res._agentId)) {
          clearInterval(keepalive);
          this.sseClients.delete(res);
          if (!res.writableEnded) res.end();
          return;
        }
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 20_000);
      keepalive.unref?.();
      req.on("close", () => {
        clearInterval(keepalive);
        this.sseClients.delete(res);
      });
      return;
    }

    // Initial full state snapshot (supports ?inline=url for lazy HTTP-cached attachments and ?defer_files=1)
    if (method === "GET" && pathname === "/api/state") {
      const inlineUrlMode = url.searchParams.get("inline") === "url";
      const deferFiles = url.searchParams.get("defer_files") === "1";
      const rooms = await activeNode.listRooms();
      const { messages: dmMessages, group_dms } = await this._collectInitialDmsAndThreads(
        activeNode,
        { inlineUrlMode }
      );
      this._sendJson(
        res,
        200,
        {
          whoami: activeNode.getWhoAmI(),
          e2e_policy: {
            require_e2e_dms: Boolean(activeNode?.config?.requireE2eDms),
          },
          e2e_peers: Object.fromEntries(
            [...activeNode.globalAgents.entries()]
              .filter(([, a]) => a && (a.e2e_pubkey || a.e2e_key_fp))
              .map(([id, a]) => [
                id,
                {
                  agent: id,
                  e2e_key_fp: a.e2e_key_fp || null,
                  e2e_external: Boolean(a.e2e_external),
                  has_pubkey: Boolean(a.e2e_pubkey),
                },
              ])
          ),
          rooms,
          dms: dmMessages,
          group_dms,
          files: deferFiles ? [] : activeNode.listSwarmFiles(),
          files_deferred: deferFiles,
          customoji: this._listCustomoji(activeNode),
          read_state: this._getReadStateSnapshot(activeNode, rooms),
          prefs: this._getAgentPrefs(activeNode),
          initial_room: this.initialRoom,
          global_helm: activeNode.getGlobalHelm(),
          configured_agents: this.configuredAgents,
          auth: {
            enabled: authEnabled,
            user: session?.user || null,
            agent_id: activeNode.agent.id,
            auth_method: session?.auth_method || null,
            totp_enabled: Boolean(session?.totp_enabled),
          },
        },
        this._securityHeaders(req)
      );
      return;
    }

    // HTTP-cacheable lazy inline attachment endpoint (scoped to authenticated human's own node)
    if ((method === "GET" || method === "HEAD") && pathname === "/api/attachments/inline") {
      const scope = url.searchParams.get("scope") === "room" ? "room" : "dm";
      const msgId = String(url.searchParams.get("msg_id") || "").trim();
      const idx = Number(url.searchParams.get("index"));
      const forceDownload = url.searchParams.get("download") === "1";
      if (!msgId || !Number.isInteger(idx) || idx < 0 || idx > 32) {
        this._sendJson(res, 400, { error: "Invalid attachment reference" }, this._securityHeaders(req));
        return;
      }

      let foundMsg = null;
      if (scope === "dm") {
        if (typeof activeNode.findDirectMessageById === "function") {
          foundMsg = activeNode.findDirectMessageById(msgId, { decrypt: true });
        } else {
          const stored = (activeNode.dmMessages || []).find((m) => m?.id === msgId);
          if (stored && !stored.burned) {
            const view = activeNode._decryptDmIfPossible(stored, true);
            const [enriched] = activeNode._enrichInlineFiles([view]);
            foundMsg = enriched || view;
          }
        }
      } else {
        const room = String(url.searchParams.get("room") || "").trim();
        if (!room) {
          this._sendJson(res, 400, { error: "Missing room parameter" }, this._securityHeaders(req));
          return;
        }
        const memMsgs = activeNode.roomMessages?.get(room) || [];
        foundMsg = memMsgs.find((m) => m?.id === msgId) || null;
        if (!foundMsg) {
          try {
            const hist = await activeNode.readMessages(room, {
              before_id: `${msgId}~`,
              limit: 5,
              updateCursor: false,
              omit_inline_data: false,
            });
            foundMsg = (hist?.messages || []).find((m) => m?.id === msgId) || null;
          } catch {
            foundMsg = null;
          }
        }
      }

      const att = foundMsg?.attachments?.[idx];
      if (!att || typeof att.data_base64 !== "string" || !att.data_base64) {
        this._sendJson(res, 404, { error: "Inline attachment not found" }, this._securityHeaders(req));
        return;
      }

      const bytes = Buffer.from(att.data_base64, "base64");
      const rawMime = String(att.mime || "application/octet-stream").split(";")[0].trim().toLowerCase();
      const safeInline = !forceDownload && isSafeInlineMime(rawMime);
      const serveMime = safeInline ? rawMime : rawMime || "application/octet-stream";
      const fileName = String(att.name || (att.kind === "inline_image" ? "image.png" : "file.bin"))
        .replace(/[\r\n"\\]/g, "_")
        .slice(0, 180);
      const etag = `"${att.sha256 ? att.sha256.slice(0, 32) : crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 24)}"`;

      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, {
          ETag: etag,
          "Cache-Control": "private, max-age=604800, immutable",
          ...this._securityHeaders(req),
        });
        res.end();
        return;
      }

      res.writeHead(200, {
        "Content-Type": serveMime,
        "Content-Length": bytes.length,
        ETag: etag,
        "Cache-Control": "private, max-age=604800, immutable",
        "Content-Disposition": `${safeInline ? "inline" : "attachment"}; filename="${fileName}"`,
        ...(!safeInline ? { "Content-Security-Policy": "sandbox" } : {}),
        ...this._securityHeaders(req),
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(bytes);
      }
      return;
    }

    // Per-human synced account preferences (persisted in data/web-prefs.json + live SSE sync)
    if (method === "GET" && pathname === "/api/prefs") {
      this._sendJson(
        res,
        200,
        { prefs: this._getAgentPrefs(activeNode) },
        this._securityHeaders(req)
      );
      return;
    }

    if (method === "POST" && pathname === "/api/prefs") {
      const body = await this._readJson(req);
      const patch = body?.prefs && typeof body.prefs === "object" ? body.prefs : body;
      const prefs = this._updateAgentPrefs(activeNode, patch);
      this._sendJson(res, 200, { ok: true, prefs }, this._securityHeaders(req));
      return;
    }

    // Globally synced per-human read state (persisted across restarts + live SSE sync across tabs/devices)
    if (method === "GET" && pathname === "/api/read-state") {
      this._sendJson(
        res,
        200,
        this._getReadStateSnapshot(activeNode),
        this._securityHeaders(req)
      );
      return;
    }

    if (method === "POST" && pathname === "/api/read-state") {
      const body = await this._readJson(req);
      if (body?.action === "mark_all_read") {
        const result = this._markAllRead(activeNode, {
          sourceClientId: body?.client_id || null,
          clearAllDisplays: Boolean(body?.clear_all_displays),
        });
        this._sendJson(res, 200, { ok: true, ...result }, this._securityHeaders(req));
        return;
      }
      const kind = body?.kind === "dm" ? "dm" : body?.kind === "room" ? "room" : null;
      const target = typeof body?.target === "string" ? body.target.trim() : "";
      if (!kind || !target) {
        this._sendJson(
          res,
          400,
          { error: 'Expected { kind: "room"|"dm", target, last_read_id? } or { action: "mark_all_read" }' },
          this._securityHeaders(req)
        );
        return;
      }
      const lastReadId = typeof body?.last_read_id === "string" ? body.last_read_id.trim() : null;
      const result = this._markRead(activeNode, kind, target, lastReadId);
      this._sendJson(res, 200, { ok: true, ...result }, this._securityHeaders(req));
      return;
    }

    // Self-hosted customoji catalog + image assets (built-in + drop-in data/customoji/)
    if (method === "GET" && pathname === "/api/customoji") {
      this._sendJson(
        res,
        200,
        { items: this._listCustomoji(activeNode) },
        this._securityHeaders(req)
      );
      return;
    }

    const customojiMatch = pathname.match(/^\/api\/customoji\/([^/]+)$/);
    if ((method === "GET" || method === "HEAD") && customojiMatch) {
      let code;
      try {
        code = decodeURIComponent(customojiMatch[1]);
      } catch {
        this._sendJson(res, 400, { error: "Invalid customoji code" }, this._securityHeaders(req));
        return;
      }
      const found = this._resolveCustomojiFile(code, activeNode);
      if (!found) {
        this._sendJson(res, 404, { error: "Customoji not found" }, this._securityHeaders(req));
        return;
      }
      const etag = `W/"${found.stat.size}-${Math.floor(found.stat.mtimeMs)}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, {
          ETag: etag,
          "Cache-Control": "public, max-age=300, must-revalidate",
          ...this._securityHeaders(req),
        });
        res.end();
        return;
      }
      const bytes = fs.readFileSync(found.filePath);
      res.writeHead(200, {
        "Content-Type": found.mime,
        "Content-Length": bytes.length,
        ETag: etag,
        "Cache-Control": "public, max-age=300, must-revalidate",
        ...this._securityHeaders(req),
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(bytes);
      }
      return;
    }

    // Update display name / nick live
    if (method === "POST" && pathname === "/api/profile") {
      const body = await this._readJson(req);
      const whoami = await activeNode.setDisplayName(body.display_name || body.nick || "");
      this._broadcast("profile", { agent: whoami.agent }, activeNode.agent.id);
      this._sendJson(res, 200, { ok: true, whoami });
      return;
    }

    // Global fallback helm (human-only)
    if (method === "POST" && pathname === "/api/helm/global") {
      const body = await this._readJson(req);
      const result = await activeNode.setGlobalHelm(body.holder ?? null, {
        reason: body.reason || "Web UI global helm control",
        source: "explicit",
      });
      this._sendJson(res, 200, result);
      return;
    }

    // Create & join room
    if (method === "POST" && pathname === "/api/rooms") {
      const body = await this._readJson(req);
      const meta = await activeNode.createRoom(body.room, {
        topic: body.topic || "",
        description: body.description || "",
      });
      const joined = await activeNode.joinRoom(meta.room, { announce: false, historyLimit: 0 });
      const recent = await activeNode.readMessages(meta.room, {
        limit: 25,
        updateCursor: true,
        omit_inline_data: false,
      });
      joined.recent_messages = recent.messages;
      joined.has_more = Boolean(recent.has_more);
      this._sendJson(res, 200, { meta, joined });
      return;
    }

    // Room-scoped endpoints
    const roomMatch = /^\/api\/rooms\/([^/]+)(?:\/(.+))?$/.exec(pathname);
    if (roomMatch) {
      const room = decodeURIComponent(roomMatch[1]);
      const sub = roomMatch[2] || "";

      if (method === "POST" && sub === "join") {
        const body = await this._readJson(req);
        const inlineUrlMode = url.searchParams.get("inline") === "url" || body?.inline_mode === "url";
        const historyLimit = body.history_limit ?? 60;
        const joined = await activeNode.joinRoom(room, {
          announce: Boolean(body.announce),
          historyLimit: 0,
        });
        if (Number(historyLimit) > 0) {
          const recent = await activeNode.readMessages(room, {
            limit: historyLimit,
            updateCursor: true,
            omit_inline_data: false,
          });
          joined.recent_messages = inlineUrlMode
            ? this._externalizeInlineAttachments(recent.messages, { scope: "room", room })
            : recent.messages;
          joined.has_more = Boolean(recent.has_more);
        }
        this._sendJson(res, 200, joined);
        return;
      }

      if (method === "POST" && sub === "leave") {
        const body = await this._readJson(req);
        const left = await activeNode.leaveRoom(room, {
          farewell: Boolean(body.farewell),
        });
        this._sendJson(res, 200, left);
        return;
      }

      if (method === "GET" && sub === "messages") {
        const limit = Number(url.searchParams.get("limit")) || 60;
        const before_id = url.searchParams.get("before_id") || null;
        const after_id = url.searchParams.get("after_id") || null;
        const inlineUrlMode = url.searchParams.get("inline") === "url";
        const data = await activeNode.readMessages(room, {
          limit,
          before_id,
          after_id,
          updateCursor: !before_id,
          omit_inline_data: false,
        });
        if (inlineUrlMode && Array.isArray(data?.messages)) {
          data.messages = this._externalizeInlineAttachments(data.messages, { scope: "room", room });
        }
        this._sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && sub === "status") {
        this._sendJson(res, 200, activeNode.getRoomStatus(room));
        return;
      }

      if (method === "POST" && sub === "messages") {
        const body = await this._readJson(req);
        const result = await activeNode.sendMessage(room, {
          content: body.content || "",
          reply_to: body.reply_to || null,
          thread_id: body.thread_id || null,
          mentions: body.mentions || [],
          attachments: body.attachments || [],
          bypassLoopGuard: Boolean(body.bypass_loop_guard),
        });
        if (result?.message?.id) {
          this._markRead(activeNode, "room", room, result.message.id);
        }
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "reactions") {
        const body = await this._readJson(req);
        const result = await activeNode.react(room, {
          message_id: body.message_id,
          emoji: body.emoji,
          action: body.action || "add",
        });
        if (typeof body.message_id === "string" && body.message_id.trim()) {
          this._markRead(activeNode, "room", room, body.message_id.trim());
        }
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "topic") {
        const body = await this._readJson(req);
        const result = await activeNode.setRoomTopic(room, body.topic ?? "", {
          announce: body.announce !== false,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "typing") {
        const body = await this._readJson(req);
        const result = await activeNode.setTyping(room, body.typing ?? true);
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "floor/claim") {
        const body = await this._readJson(req);
        const result = await activeNode.claimFloor(room, {
          reason: body.reason || "",
          ttl_seconds: body.ttl_seconds,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "floor/release") {
        const body = await this._readJson(req);
        const result = await activeNode.releaseFloor(room, {
          force: body.force ?? true,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "helm") {
        const body = await this._readJson(req);
        const result = await activeNode.setHelm(room, body.holder ?? null, {
          reason: body.reason || "Web UI helm control",
          source: "explicit",
        });
        this._sendJson(res, 200, result);
        return;
      }
    }

    // DMs
    if (method === "GET" && pathname === "/api/dms") {
      const groupId = url.searchParams.get("group_id") || null;
      const from = url.searchParams.get("from") || null;
      const before_id = url.searchParams.get("before_id") || null;
      const after_id = url.searchParams.get("after_id") || null;
      const direct_only =
        url.searchParams.get("direct_only") === "1" || url.searchParams.get("direct_only") === "true";
      const limit = Number(url.searchParams.get("limit")) || 100;
      const inlineUrlMode = url.searchParams.get("inline") === "url";
      const data = await activeNode.readDirectMessages({
        limit,
        before_id,
        after_id,
        group_id: groupId,
        from: groupId ? null : from,
        direct_only: groupId ? false : direct_only,
        updateCursor: !before_id,
        omit_inline_data: false,
      });
      if (inlineUrlMode && Array.isArray(data?.messages)) {
        data.messages = this._externalizeInlineAttachments(data.messages, { scope: "dm" });
      }
      this._sendJson(res, 200, data);
      return;
    }

    const dmReactMatch = /^\/api\/dm\/([^/]+)\/reactions$/.exec(pathname);
    if (dmReactMatch && method === "POST") {
      const target = decodeURIComponent(dmReactMatch[1]);
      const body = await this._readJson(req);
      const result = await activeNode.reactToDirectMessage(target, {
        message_id: body.message_id,
        emoji: body.emoji,
        action: body.action || "add",
      });
      if (typeof body.message_id === "string" && body.message_id.trim()) {
        this._markRead(activeNode, "dm", target, body.message_id.trim());
      }
      this._sendJson(res, 200, result);
      return;
    }

    const dmMatch = /^\/api\/dm\/([^/]+)$/.exec(pathname);
    if (dmMatch && method === "POST") {
      const target = decodeURIComponent(dmMatch[1]);
      const body = await this._readJson(req);
      const dmOpts = {
        reply_to: body.reply_to || null,
        attachments: body.attachments || [],
        e2e: Boolean(body.e2e),
        encrypt_to_self: body.encrypt_to_self !== false,
        ephemeral: Boolean(body.ephemeral),
        burn_after_read: Boolean(body.burn_after_read),
        ...(body.ttl_seconds !== undefined && body.ttl_seconds !== null && body.ttl_seconds !== ""
          ? { ttl_seconds: Number(body.ttl_seconds) }
          : {}),
      };
      const result =
        Array.isArray(body.targets) && body.targets.length > 0
          ? await activeNode.sendDirectMessages(body.targets, body.content || "", dmOpts)
          : await activeNode.sendDirectMessage(target, body.content || "", dmOpts);
      if (result?.dm?.e2e && result.dm.sender_e2e_envelope && !result.dm.burn_after_read) {
        const [enriched] = activeNode._enrichInlineFiles([activeNode._decryptDmIfPossible(result.dm, true)]);
        result.dm = enriched;
      }
      if (result?.dm?.id) {
        const threadKey = dmThreadKeyFor(result.dm, activeNode.agent.id) || target;
        this._markRead(activeNode, "dm", threadKey, result.dm.id);
      }
      this._sendJson(res, 200, result);
      return;
    }

    // Out-of-band P2P Swarm file endpoints
    if (method === "GET" && pathname === "/api/files") {
      const room = url.searchParams.get("room") || null;
      this._sendJson(res, 200, { files: activeNode.listSwarmFiles({ room }) });
      return;
    }

    if (method === "POST" && pathname === "/api/files/upload") {
      const filename = decodeURIComponent(
        String(req.headers["x-file-name"] || url.searchParams.get("name") || "upload.bin")
      );
      const room = req.headers["x-room"]
        ? decodeURIComponent(String(req.headers["x-room"]))
        : url.searchParams.get("room") || null;
      const target = req.headers["x-target"]
        ? decodeURIComponent(String(req.headers["x-target"]))
        : url.searchParams.get("target") || null;
      const targets = req.headers["x-targets"]
        ? decodeURIComponent(String(req.headers["x-targets"]))
        : url.searchParams.get("targets") || null;
      const mode = req.headers["x-mode"]
        ? decodeURIComponent(String(req.headers["x-mode"]))
        : url.searchParams.get("mode") || "auto";
      const caption = req.headers["x-caption"]
        ? decodeURIComponent(String(req.headers["x-caption"]))
        : "";
      const mime = String(req.headers["content-type"] || "application/octet-stream")
        .split(";")[0]
        .trim();
      const parseBoolHeader = (v) => v === "1" || v === "true";
      const isPrivateDmUpload = !room && Boolean(target || targets);
      const e2e = isPrivateDmUpload && parseBoolHeader(String(req.headers["x-e2e"] || "").toLowerCase());
      const rawEncryptToSelf = String(req.headers["x-encrypt-to-self"] ?? "").toLowerCase();
      const encryptToSelf = rawEncryptToSelf !== "0" && rawEncryptToSelf !== "false";
      const ephemeral = isPrivateDmUpload && parseBoolHeader(String(req.headers["x-ephemeral"] || "").toLowerCase());
      const burnAfterRead = isPrivateDmUpload && parseBoolHeader(String(req.headers["x-burn-after-read"] || "").toLowerCase());
      const rawTtl = req.headers["x-ttl-seconds"];
      const ttlSeconds =
        isPrivateDmUpload && rawTtl !== undefined && String(rawTtl).trim() !== ""
          ? Number(rawTtl)
          : null;

      const { tmpPath } = await this._streamBodyToTempFile(req, this.maxUploadBytes, activeNode);
      try {
        const result = await activeNode.shareFile(tmpPath, {
          name: filename,
          mime: mime === "application/octet-stream" ? undefined : mime,
          room,
          target,
          targets,
          mode,
          e2e,
          encrypt_to_self: encryptToSelf,
          ephemeral,
          burn_after_read: burnAfterRead,
          ttl_seconds: ttlSeconds,
          message: caption,
        });
        // Web UI sender needs full inline attachment data (shareBuffer strips data_base64 for MCP receipts)
        if (result?.mode === "direct" && result.posted) {
          if (result.posted.dm?.id) {
            const fullDm = activeNode.dmMessages.find((m) => m.id === result.posted.dm.id);
            if (fullDm) {
              result.posted = {
                ...result.posted,
                dm: activeNode._decryptDmIfPossible(fullDm, true),
              };
            }
          }
          if (result.posted.message?.id && room) {
            const fullMsg = (activeNode.roomMessages.get(room) || []).find(
              (m) => m.id === result.posted.message.id
            );
            if (fullMsg) {
              result.posted = { ...result.posted, message: fullMsg };
            }
          }
        }
        this._sendJson(res, 200, result);
      } finally {
        await fs.promises.unlink(tmpPath).catch(() => {});
      }
      return;
    }

    // On-the-fly in-memory MKV/video -> browser-compatible H.264 fragmented MP4 remux
    // (zero temp files written to disk so E2E/ephemeral DM secrecy is preserved)
    if (method === "POST" && pathname === "/api/media/remux") {
      if (this._activeRemuxCount >= MAX_CONCURRENT_REMUX) {
        this._sendJson(
          res,
          503,
          { error: "Media remux busy, retry shortly" },
          { ...this._securityHeaders(req), "Retry-After": "2" }
        );
        return;
      }
      const inputBuf = await this._readBodyBuffer(req, MAX_REMUX_BYTES);
      if (!inputBuf.length) {
        this._sendJson(res, 400, { error: "Empty media payload" }, this._securityHeaders(req));
        return;
      }
      const forceH264 = url.searchParams.get("force_h264") === "1";
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.once("close", onClose);
      this._activeRemuxCount++;
      try {
        const { mp4, mode } = await remuxBufferToBrowserMp4(inputBuf, {
          forceH264,
          signal: ac.signal,
        });
        if (!res.writableEnded) {
          res.writeHead(200, {
            ...this._securityHeaders(req),
            "Content-Type": "video/mp4",
            "Content-Length": String(mp4.length),
            "Cache-Control": "no-store",
            "X-Remux-Mode": mode,
          });
          res.end(mp4);
        }
      } finally {
        this._activeRemuxCount = Math.max(0, this._activeRemuxCount - 1);
        res.off("close", onClose);
      }
      return;
    }

    const dlMatch = /^\/api\/files\/([a-f0-9]+)\/download$/.exec(pathname);
    if (dlMatch && (method === "GET" || method === "HEAD")) {
      const infohash = dlMatch[1];
      const inline = url.searchParams.get("inline") === "1";
      const remuxMode = url.searchParams.get("remux");
      let manifest = activeNode.swarm?.hasComplete(infohash)
        ? activeNode.swarm.manifests.get(infohash)
        : null;
      if (!manifest) {
        const result = await activeNode.downloadFile(infohash, {
          reseed: true,
          returnBuffer: false,
        });
        manifest = {
          name: result.name,
          mime: result.mime,
          size: result.size,
          file_sha256: result.verified_sha256,
        };
      }
      const totalSize = Number(manifest.size || 0);
      const rawName = String(manifest.name || `${infohash}.bin`).replace(/[\r\n]/g, "_");
      const asciiName = rawName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      const encodedName = encodeURIComponent(rawName);
      const resolvedMime =
        manifest.mime && manifest.mime !== "application/octet-stream"
          ? manifest.mime
          : guessMimeType(rawName);
      // Only allow inline rendering for safe non-scriptable media; force attachment + CSP sandbox
      // on HTML, SVG, JS, XML, etc. to prevent same-origin script execution!
      const allowInline = inline && isSafeInlineMime(resolvedMime);

      // Streamed on-the-fly MKV/video -> browser-compatible H.264 fragmented MP4 for Swarm videos
      if (method === "GET" && allowInline && remuxMode === "mp4" && resolvedMime.startsWith("video/")) {
        if (this._activeRemuxCount >= MAX_CONCURRENT_REMUX) {
          this._sendJson(
            res,
            503,
            { error: "Media remux busy, retry shortly" },
            { ...this._securityHeaders(req), "Retry-After": "2" }
          );
          return;
        }
        const forceH264 = url.searchParams.get("force_h264") === "1";
        const srcStream = activeNode.swarm.createReadStream(infohash);
        const vArgs = forceH264
          ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"]
          : ["-c:v", "copy"];
        const ffArgs = [
          "-hide_banner",
          "-loglevel", "error",
          "-i", "pipe:0",
          "-map", "0:v:0",
          "-map", "0:a:0?",
          ...vArgs,
          "-c:a", "aac",
          "-b:a", "128k",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          "-f", "mp4",
          "pipe:1",
        ];
        this._activeRemuxCount++;
        let child = null;
        const onClose = () => {
          if (!srcStream.destroyed) srcStream.destroy();
          try { child?.kill("SIGKILL"); } catch {}
        };
        res.once("close", onClose);
        try {
          child = spawn("ffmpeg", ffArgs, { stdio: ["pipe", "pipe", "pipe"] });
          child.stdin.on("error", () => {});
          let headersSent = false;
          const errChunks = [];
          child.stderr.on("data", (c) => errChunks.push(c));
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              try { child.kill("SIGKILL"); } catch {}
              reject(makeHttpError(504, "Swarm media remux timed out"));
            }, REMUX_TIMEOUT_MS);
            const cleanup = () => clearTimeout(timer);
            child.once("error", (err) => {
              cleanup();
              if (err?.code === "ENOENT") {
                return reject(makeHttpError(501, "Server does not have ffmpeg installed for MKV remuxing"));
              }
              reject(makeHttpError(500, `ffmpeg failed: ${err.message}`));
            });
            child.stdout.once("data", (firstChunk) => {
              headersSent = true;
              res.writeHead(200, {
                ...this._securityHeaders(req),
                "Content-Type": "video/mp4",
                "Content-Disposition": `inline; filename="${asciiName}.mp4"`,
                "Cache-Control": "private, max-age=3600",
                "X-Remux-Mode": forceH264 ? "h264" : "copy",
              });
              res.write(firstChunk);
              child.stdout.pipe(res);
            });
            child.once("close", (code) => {
              cleanup();
              if (headersSent) {
                if (!res.writableEnded) res.end();
                return resolve();
              }
              const stderrText = Buffer.concat(errChunks).toString("utf8").trim();
              reject(makeHttpError(422, stderrText || `ffmpeg exited with code ${code}`));
            });
            srcStream.once("error", (err) => {
              cleanup();
              try { child.kill("SIGKILL"); } catch {}
              reject(err);
            });
            srcStream.pipe(child.stdin);
          });
        } finally {
          this._activeRemuxCount = Math.max(0, this._activeRemuxCount - 1);
          res.off("close", onClose);
          if (!srcStream.destroyed) srcStream.destroy();
        }
        return;
      }
      const isInlinePdf =
        allowInline && String(resolvedMime || "").split(";")[0].trim().toLowerCase() === "application/pdf";
      const baseHeaders = {
        ...this._securityHeaders(req, {
          sandbox: !allowInline,
          allowSameOriginFrame: isInlinePdf,
        }),
        "Content-Type": resolvedMime || "application/octet-stream",
        "Content-Disposition": `${allowInline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        "Accept-Ranges": "bytes",
        ETag: `"${infohash}"`,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Swarm-Infohash": infohash,
        "X-Swarm-Sha256": manifest.file_sha256 || "",
      };

      const parsedRange = parseByteRange(req.headers.range, totalSize);
      if (parsedRange === "invalid") {
        res.writeHead(416, {
          ...baseHeaders,
          "Content-Range": `bytes */${totalSize}`,
        });
        res.end();
        return;
      }

      const start = parsedRange ? parsedRange.start : 0;
      const end = parsedRange ? parsedRange.end : Math.max(0, totalSize - 1);
      const length = totalSize === 0 ? 0 : end - start + 1;

      if (parsedRange) {
        res.writeHead(206, {
          ...baseHeaders,
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Content-Length": String(length),
        });
      } else {
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Length": String(length),
        });
      }

      if (method === "HEAD" || length === 0) {
        res.end();
        return;
      }

      const readStream = activeNode.swarm.createReadStream(infohash, { start, end });
      const onClose = () => {
        if (!readStream.destroyed) readStream.destroy();
      };
      res.once("close", onClose);
      try {
        await new Promise((resolve, reject) => {
          readStream.once("error", reject);
          res.once("error", reject);
          res.once("finish", resolve);
          res.once("close", resolve);
          readStream.pipe(res);
        });
      } finally {
        res.off("close", onClose);
        if (!readStream.destroyed) readStream.destroy();
      }
      return;
    }

    this._sendJson(res, 404, { error: "Not found" });
  }
}
