import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guessMimeType } from "../transfer/swarm.js";
import { parseCookies, SESSION_COOKIE_NAME, WebAuthManager } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX = path.join(__dirname, "public", "index.html");
const PUBLIC_LOGIN = path.join(__dirname, "public", "login.html");

const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1000; // 30 min for large mobile/LAN uploads
const MAX_SSE_CLIENTS = 32;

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
    this.maxSseClients = options.maxSseClients ?? MAX_SSE_CLIENTS;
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
    this.httpsServer = null;
    this.boundHttpsPort = 0;
    /** @type {Set<http.ServerResponse>} */
    this.sseClients = new Set();

    /** @type {Map<string, import("../node.js").AgentChatNode>} */
    this.nodesByAgent = new Map([[this.node.agent.id, this.node]]);
    /** @type {Map<string, Promise<import("../node.js").AgentChatNode>>} */
    this._connectingNodes = new Map();
    /** @type {Set<import("../node.js").AgentChatNode>} */
    this._secondaryNodes = new Set();
    /** @type {Map<import("../node.js").AgentChatNode, Array<[string, Function]>>} */
    this._nodeListeners = new Map();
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

  _sendJson(res, status, body, extraHeaders = {}) {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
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
        const loginHtml = fs.readFileSync(PUBLIC_LOGIN, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...this._securityHeaders(req, { isHtml: true }),
        });
        res.end(loginHtml);
        return;
      }
      this._sendJson(res, 401, { error: "Authentication required" }, this._securityHeaders(req));
      return;
    }

    // Serve SPA HTML
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = fs.readFileSync(PUBLIC_INDEX, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...this._securityHeaders(req, { isHtml: true }),
      });
      res.end(html);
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

    // Initial full state snapshot
    if (method === "GET" && pathname === "/api/state") {
      const rooms = await activeNode.listRooms();
      const dms = await activeNode.readDirectMessages({ limit: 50, omit_inline_data: false });
      this._sendJson(
        res,
        200,
        {
          whoami: activeNode.getWhoAmI(),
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
          dms: dms.messages,
          files: activeNode.listSwarmFiles(),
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
          joined.recent_messages = recent.messages;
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
        const data = await activeNode.readMessages(room, {
          limit,
          before_id,
          after_id,
          updateCursor: !before_id,
          omit_inline_data: false,
        });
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
      const data = await activeNode.readDirectMessages({ limit: 100, omit_inline_data: false });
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

    const dlMatch = /^\/api\/files\/([a-f0-9]+)\/download$/.exec(pathname);
    if (dlMatch && (method === "GET" || method === "HEAD")) {
      const infohash = dlMatch[1];
      const inline = url.searchParams.get("inline") === "1";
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
