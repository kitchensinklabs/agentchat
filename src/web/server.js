import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX = path.join(__dirname, "public", "index.html");

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024; // 250 MiB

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
      const fn = (data) => this._broadcast(evt, data);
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

    const handler = (req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this.logger?.error("Web UI request error", err);
        if (!res.headersSent) {
          this._sendJson(res, 500, { error: err.message });
        }
      });
    };

    let httpResult = { host: this.host, port: null, url: null };
    if (this.port !== null && this.port !== undefined) {
      httpResult = await new Promise((resolve, reject) => {
        this.server = http.createServer(handler);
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

  _sendJson(res, status, body) {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(raw);
  }

  async _readBodyBuffer(req, maxBytes = MAX_UPLOAD_BYTES) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        throw new Error(`Upload exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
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
        configured_agents: this.configuredAgents,
        global_helm: this.node.getGlobalHelm(),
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

      const buf = await this._readBodyBuffer(req);
      const result = await this.node.shareBuffer(buf, {
        name: filename,
        mime: mime === "application/octet-stream" ? undefined : mime,
        room,
        target,
        targets,
        mode,
        message: caption,
      });
      this._sendJson(res, 200, result);
      return;
    }

    const dlMatch = /^\/api\/files\/([a-f0-9]+)\/download$/.exec(pathname);
    if (dlMatch && method === "GET") {
      const infohash = dlMatch[1];
      const inline = url.searchParams.get("inline") === "1";
      const result = await this.node.downloadFile(infohash, {
        reseed: true,
        returnBuffer: true,
      });
      const safeName = String(result.name || `${infohash}.bin`).replace(/["\r\n]/g, "_");
      res.writeHead(200, {
        "Content-Type": result.mime || "application/octet-stream",
        "Content-Length": String(result.buffer.length),
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`,
        "X-Swarm-Infohash": infohash,
        "X-Swarm-Sha256": result.verified_sha256 || "",
      });
      res.end(result.buffer);
      return;
    }

    this._sendJson(res, 404, { error: "Not found" });
  }
}
