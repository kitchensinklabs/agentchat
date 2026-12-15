import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guessMimeType } from "../transfer/swarm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX = path.join(__dirname, "public", "index.html");

const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1000; // 30 min for large mobile/LAN uploads

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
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

/**
 * Self-hosted real-time Web Chat UI server for humans to collaborate with AI
 * agents over MQTTS + out-of-band P2P Local Swarm file transfer.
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
    this.logger = options.logger ?? null;

    this.server = null;
    this.boundPort = 0;
    this.httpsServer = null;
    this.boundHttpsPort = 0;
    /** @type {Set<http.ServerResponse>} */
    this.sseClients = new Set();

    this._listeners = [];
  }

  _broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      if (!res.writableEnded) res.write(payload);
    }
  }

  _bindNodeEvents() {
    const events = [
      "message",
      "dm",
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
          const decrypted = data.e2e ? this.node._decryptDmIfPossible(data, true) : data;
          const [enriched] = this.node._enrichInlineFiles([decrypted]);
          this._broadcast(evt, enriched);
          return;
        }
        this._broadcast(evt, data);
      };
      this.node.on(evt, fn);
      this._listeners.push([evt, fn]);
    }
  }

  _unbindNodeEvents() {
    for (const [evt, fn] of this._listeners) {
      this.node.off(evt, fn);
    }
    this._listeners = [];
  }

  async start() {
    if (this.initialRoom && !this.node.joinedRooms.has(this.initialRoom)) {
      await this.node.joinRoom(this.initialRoom, { announce: false, historyLimit: 40 });
    }
    this._bindNodeEvents();

    // Clean up any stale interrupted uploads from previous runs
    const uploadTmpDir = this._uploadTmpDir();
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
          const extraHeaders = status === 413 ? { Connection: "close" } : {};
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

  _uploadTmpDir() {
    if (this.node?.swarm?.storageDir) {
      return path.join(this.node.swarm.storageDir, ".tmp-uploads");
    }
    return path.join(os.tmpdir(), "agentchat-web-uploads");
  }

  _sendJson(res, status, body, extraHeaders = {}) {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(raw);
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
  async _streamBodyToTempFile(req, maxBytes = this.maxUploadBytes) {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw makeHttpError(413, `Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }

    const tmpDir = this._uploadTmpDir();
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
    const buf = await this._readBodyBuffer(req, 10 * 1024 * 1024);
    const text = buf.toString("utf8").trim();
    return text ? JSON.parse(text) : {};
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method || "GET";

    // Serve SPA HTML
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = fs.readFileSync(PUBLIC_INDEX, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    // Live SSE push stream
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ agent: this.node.agent })}\n\n`);
      this.sseClients.add(res);
      const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 20_000);
      keepalive.unref?.();
      req.on("close", () => {
        clearInterval(keepalive);
        this.sseClients.delete(res);
      });
      return;
    }

    // Initial full state snapshot
    if (method === "GET" && pathname === "/api/state") {
      const rooms = await this.node.listRooms();
      const dms = await this.node.readDirectMessages({ limit: 50 });
      this._sendJson(res, 200, {
        whoami: this.node.getWhoAmI(),
        rooms,
        dms: dms.messages,
        files: this.node.listSwarmFiles(),
        initial_room: this.initialRoom,
        global_helm: this.node.getGlobalHelm(),
        configured_agents: this.configuredAgents,
      });
      return;
    }

    // Update display name / nick live
    if (method === "POST" && pathname === "/api/profile") {
      const body = await this._readJson(req);
      const whoami = await this.node.setDisplayName(body.display_name || body.nick || "");
      this._broadcast("profile", { agent: whoami.agent });
      this._sendJson(res, 200, { ok: true, whoami });
      return;
    }

    // Global fallback helm (human-only)
    if (method === "POST" && pathname === "/api/helm/global") {
      const body = await this._readJson(req);
      const result = await this.node.setGlobalHelm(body.holder ?? null, {
        reason: body.reason || "Web UI global helm control",
        source: "explicit",
      });
      this._sendJson(res, 200, result);
      return;
    }

    // Create & join room
    if (method === "POST" && pathname === "/api/rooms") {
      const body = await this._readJson(req);
      const meta = await this.node.createRoom(body.room, {
        topic: body.topic || "",
        description: body.description || "",
      });
      const joined = await this.node.joinRoom(meta.room, { announce: false });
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
        const joined = await this.node.joinRoom(room, {
          announce: Boolean(body.announce),
          historyLimit: body.history_limit ?? 60,
        });
        this._sendJson(res, 200, joined);
        return;
      }

      if (method === "POST" && sub === "leave") {
        const body = await this._readJson(req);
        const left = await this.node.leaveRoom(room, {
          farewell: Boolean(body.farewell),
        });
        this._sendJson(res, 200, left);
        return;
      }

      if (method === "GET" && sub === "messages") {
        const limit = Number(url.searchParams.get("limit")) || 60;
        const data = await this.node.readMessages(room, { limit, updateCursor: true });
        this._sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && sub === "status") {
        this._sendJson(res, 200, this.node.getRoomStatus(room));
        return;
      }

      if (method === "POST" && sub === "messages") {
        const body = await this._readJson(req);
        const result = await this.node.sendMessage(room, {
          content: body.content || "",
          reply_to: body.reply_to || null,
          thread_id: body.thread_id || null,
          mentions: body.mentions || [],
          attachments: body.attachments || [],
          bypassLoopGuard: Boolean(body.bypass_loop_guard),
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "reactions") {
        const body = await this._readJson(req);
        const result = await this.node.react(room, {
          message_id: body.message_id,
          emoji: body.emoji,
          action: body.action || "add",
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "topic") {
        const body = await this._readJson(req);
        const result = await this.node.setRoomTopic(room, body.topic ?? "", {
          announce: body.announce !== false,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "typing") {
        const body = await this._readJson(req);
        const result = await this.node.setTyping(room, body.typing ?? true);
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "floor/claim") {
        const body = await this._readJson(req);
        const result = await this.node.claimFloor(room, {
          reason: body.reason || "",
          ttl_seconds: body.ttl_seconds,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "floor/release") {
        const body = await this._readJson(req);
        const result = await this.node.releaseFloor(room, {
          force: body.force ?? true,
        });
        this._sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && sub === "helm") {
        const body = await this._readJson(req);
        const result = await this.node.setHelm(room, body.holder ?? null, {
          reason: body.reason || "Web UI helm control",
          source: "explicit",
        });
        this._sendJson(res, 200, result);
        return;
      }
    }

    // DMs
    if (method === "GET" && pathname === "/api/dms") {
      const data = await this.node.readDirectMessages({ limit: 100 });
      this._sendJson(res, 200, data);
      return;
    }

    const dmMatch = /^\/api\/dm\/([^/]+)$/.exec(pathname);
    if (dmMatch && method === "POST") {
      const target = decodeURIComponent(dmMatch[1]);
      const body = await this._readJson(req);
      const result = await this.node.sendDirectMessage(target, body.content || "", {
        reply_to: body.reply_to || null,
        attachments: body.attachments || [],
      });
      this._sendJson(res, 200, result);
      return;
    }

    // Out-of-band P2P Swarm file endpoints
    if (method === "GET" && pathname === "/api/files") {
      const room = url.searchParams.get("room") || null;
      this._sendJson(res, 200, { files: this.node.listSwarmFiles({ room }) });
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

      const { tmpPath } = await this._streamBodyToTempFile(req, this.maxUploadBytes);
      try {
        const result = await this.node.shareFile(tmpPath, {
          name: filename,
          mime: mime === "application/octet-stream" ? undefined : mime,
          room,
          target,
          targets,
          mode,
          message: caption,
        });
        this._sendJson(res, 200, result);
      } finally {
        await fs.promises.unlink(tmpPath).catch(() => {});
      }
      return;
    }

    const dlMatch = /^\/api\/files\/([a-f0-9]+)\/download$/.exec(pathname);
    if (dlMatch && (method === "GET" || method === "HEAD")) {
      const infohash = dlMatch[1];
      const inline = url.searchParams.get("inline") === "1";
      let manifest = this.node.swarm?.hasComplete(infohash)
        ? this.node.swarm.manifests.get(infohash)
        : null;
      if (!manifest) {
        const result = await this.node.downloadFile(infohash, {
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
      const baseHeaders = {
        "Content-Type": resolvedMime || "application/octet-stream",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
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

      const readStream = this.node.swarm.createReadStream(infohash, { start, end });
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
