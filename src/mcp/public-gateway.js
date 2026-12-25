import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sanitizeSegment } from "../protocol.js";

const ALLOWED_METHODS = new Set(["POST", "GET", "DELETE"]);
const BLOCKED_TOOLS = new Set(["chat_create_room"]);
const ROOM_SCOPED_TOOLS = new Set([
  "chat_join_room",
  "chat_send_message",
  "chat_read_messages",
  "chat_wait_for_messages",
  "chat_react",
  "chat_set_typing",
  "chat_room_status",
  "chat_claim_floor",
  "chat_release_floor",
  "chat_room_helm",
  "chat_share_file",
  "chat_send_file",
  "chat_upload_file",
  "chat_list_files",
]);

function tokenEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isLoopbackIp(ip) {
  const s = String(ip || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function getClientIp(req) {
  const remote = String(req.socket?.remoteAddress || "unknown");
  // Trust X-Forwarded-For only when fronted by local loopback (e.g., Tailscale Funnel).
  // Use the RIGHTMOST entry (appended by the trusted local proxy), NOT the leftmost
  // (which an attacker can spoof/rotate to bypass per-IP rate limiting).
  if (isLoopbackIp(remote)) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return remote;
}

function extractPresentedToken(req, url) {
  const auth = String(req.headers["authorization"] || "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    return { token: auth.slice(7).trim(), source: "bearer" };
  }
  const headerTok = req.headers["x-hub-token"];
  if (typeof headerTok === "string" && headerTok.trim()) {
    return { token: headerTok.trim(), source: "header" };
  }
  const queryTok = url.searchParams.get("token");
  if (queryTok && queryTok.trim()) {
    return { token: queryTok.trim(), source: "query_disallowed" };
  }
  return { token: "", source: "none" };
}

/**
 * Hardened public MCP gateway intended to sit strictly on loopback behind a single
 * Tailscale Funnel route (`127.0.0.1:3857` -> upstream Hub `127.0.0.1:3847/mcp`).
 *
 * Supports either:
 *  - Multi-agent allowlist mode (`allowedAgents: "acl"` or `agentId: null`): hot-loads ONLY
 *    agents explicitly marked `"public_gateway": true` in `data/agent-acl.json`, derives the
 *    agent identity cryptographically from the matched Bearer token, and enforces each agent's
 *    own independent room ACL. All internal agents' tokens are rejected (`401`).
 *  - Single-agent pinned mode (`agentId: "remote-agent"`): accepts ONLY that one agent's Bearer token.
 *
 * Security properties:
 *  - Accepts ONLY allowlisted public-gateway Bearer tokens from `hub-tokens.json`; rejects all
 *    other agents' tokens (`401`) and rejects `?token=` (`401`).
 *  - Exposes ONLY `/mcp` (`POST`, `GET`, `DELETE`); every other path returns `404`.
 *  - Hard-locks upstream identity to `?agent=<tokenMatchedAgent>` (strips caller `?agent=` / `X-Agent-Id`).
 *  - Enforces per-IP sliding-window rate limits on failed auth and authed requests (`429`).
 *  - Enforces strict request body size cap (default 1 MiB -> `413`).
 *  - Belt-and-suspenders JSON-RPC tool/resource filter enforcing hot-reloaded `agent-acl.json`
 *    room allowlist, blocking `chat_create_room`, blocking helm writes, and blocking host paths.
 */
export class PublicMcpGateway {
  /**
   * @param {object} options
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=3857]
   * @param {string|null} [options.agentId=null] Optional single-agent pin; omit or set null to allow all `public_gateway: true` entries in `agent-acl.json`
   * @param {string} [options.upstreamUrl="http://127.0.0.1:3847/mcp"]
   * @param {string} options.hubTokensFile
   * @param {string} options.agentAclFile
   * @param {number} [options.maxBodyBytes=1048576]
   * @param {number} [options.authFailLimitPerMin=10]
   * @param {number} [options.authedLimitPerMin=120]
   * @param {any} [options.logger=null]
   */
  constructor(options = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 3857;
    const rawPath = String(options.path ?? "/mcp").trim() || "/mcp";
    const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    this.path = normalizedPath.endsWith("/") && normalizedPath.length > 1
      ? normalizedPath.slice(0, -1)
      : normalizedPath;
    this.pinnedAgentId =
      options.agentId !== undefined && options.agentId !== null && String(options.agentId).trim() !== ""
        ? sanitizeSegment(options.agentId, "agent")
        : null;
    this.upstreamUrl = options.upstreamUrl ?? "http://127.0.0.1:3847/mcp";
    this.hubTokensFile = path.resolve(options.hubTokensFile || "data/hub-tokens.json");
    this.agentAclFile = path.resolve(options.agentAclFile || "data/agent-acl.json");
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    this.enableTransferTickets = Boolean(options.enableTransferTickets);
    this.maxUploadBytes = options.maxUploadBytes ?? 50 * 1024 * 1024;
    this.publicBaseUrl = options.publicBaseUrl
      ? String(options.publicBaseUrl).trim().replace(/\/+$/, "")
      : null;
    this.fallbackPublicBaseUrl = options.fallbackPublicBaseUrl
      ? String(options.fallbackPublicBaseUrl).trim().replace(/\/+$/, "")
      : null;
    this.authFailLimitPerMin = options.authFailLimitPerMin ?? 10;
    this.authedLimitPerMin = options.authedLimitPerMin ?? 120;
    this.logger = options.logger ?? null;

    this.server = null;
    this._tokensCache = { mtimeMs: -1, map: new Map() };
    this._aclCache = { mtimeMs: -1, map: new Map() };
    /** @type {Map<string, number[]>} ip -> failed auth timestamps (ms) */
    this._authFailsByIp = new Map();
    /** @type {Map<string, number[]>} ip -> authed request timestamps (ms) */
    this._authedReqsByIp = new Map();
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this.logger?.error("Public MCP gateway request error", err);
          if (!res.headersSent) {
            this._sendJson(res, 500, { error: "Internal gateway error" });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });

      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        const url = `http://${this.host}:${boundPort}${this.path}`;
        const modeDesc = this.pinnedAgentId
          ? `pinned agent="${this.pinnedAgentId}"`
          : `public_gateway ACL allowlist (${[...this._loadAclMap().entries()].filter(([, v]) => v.publicGateway).map(([k]) => k).join(", ") || "none"})`;
        this.logger?.info(
          `Hardened public MCP gateway listening on ${url} (${modeDesc}, upstream=${this.upstreamUrl})`
        );
        resolve({ host: this.host, port: boundPort, url });
      });
    });
  }

  async stop() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  _sendJson(res, status, payload, extraHeaders = {}) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  /** @returns {Map<string, { token: string, revoked: boolean, expiresMs: number|null }>} agentId -> token metadata */
  _loadTokenMap() {
    try {
      const st = fs.statSync(this.hubTokensFile);
      if (this._tokensCache.mtimeMs === st.mtimeMs) {
        return this._tokensCache.map;
      }
      const parsed = JSON.parse(fs.readFileSync(this.hubTokensFile, "utf8"));
      const map = new Map();
      const agents = parsed?.agents && typeof parsed.agents === "object" ? parsed.agents : {};
      for (const [rawId, entry] of Object.entries(agents)) {
        let aid;
        try {
          aid = sanitizeSegment(rawId, "agent");
        } catch {
          continue;
        }
        if (typeof entry === "string") {
          const tok = entry.trim();
          if (tok) map.set(aid, { token: tok, revoked: false, expiresMs: null });
        } else if (entry && typeof entry === "object" && typeof entry.token === "string") {
          const tok = entry.token.trim();
          if (!tok) continue;
          const expiresAt =
            typeof entry.expires_at === "string" && entry.expires_at.trim()
              ? entry.expires_at.trim()
              : null;
          const expiresMs = expiresAt ? Date.parse(expiresAt) : null;
          map.set(aid, {
            token: tok,
            revoked: Boolean(entry.revoked),
            expiresMs: expiresAt !== null ? (Number.isFinite(expiresMs) ? expiresMs : 0) : null,
          });
        }
      }
      this._tokensCache = { mtimeMs: st.mtimeMs, map };
      return map;
    } catch {
      return new Map();
    }
  }

  /**
   * Hot-load per-agent ACL entries from `agent-acl.json`.
   * @returns {Map<string, { allowedRooms: Set<string>, publicGateway: boolean }>}
   */
  _loadAclMap() {
    try {
      const st = fs.statSync(this.agentAclFile);
      if (this._aclCache.mtimeMs === st.mtimeMs) {
        return this._aclCache.map;
      }
      const parsed = JSON.parse(fs.readFileSync(this.agentAclFile, "utf8"));
      const agentsMap = parsed?.agents && typeof parsed.agents === "object" ? parsed.agents : parsed;
      const map = new Map();
      if (agentsMap && typeof agentsMap === "object") {
        for (const [rawId, entry] of Object.entries(agentsMap)) {
          if (!entry || typeof entry !== "object") continue;
          let aid;
          try {
            aid = sanitizeSegment(rawId, "agent");
          } catch {
            continue;
          }
          const allowedRooms = new Set();
          if (Array.isArray(entry.allowed_rooms)) {
            for (const r of entry.allowed_rooms) {
              const s = String(r || "").trim();
              if (!s) continue;
              try {
                allowedRooms.add(sanitizeSegment(s, "room"));
              } catch {
                // skip invalid
              }
            }
          }
          map.set(aid, {
            allowedRooms,
            publicGateway: Boolean(entry.public_gateway),
          });
        }
      }
      this._aclCache = { mtimeMs: st.mtimeMs, map };
      return map;
    } catch {
      return new Map();
    }
  }

  _isTokenActive(tokMeta, now) {
    if (!tokMeta || !tokMeta.token) return false;
    if (tokMeta.revoked) return false;
    if (tokMeta.expiresMs !== null && now >= tokMeta.expiresMs) return false;
    return true;
  }

  /**
   * Build the active list of agents permitted to authenticate through this public gateway.
   * Internal agents (not pinned and not marked `public_gateway: true`) are excluded completely.
   * @returns {Array<{ agentId: string, token: string, allowedRooms: Set<string> }>}
   */
  _loadAllowedGatewayAgents(now = Date.now()) {
    const tokenMap = this._loadTokenMap();
    const aclMap = this._loadAclMap();
    const list = [];

    if (this.pinnedAgentId) {
      const tokMeta = tokenMap.get(this.pinnedAgentId);
      if (this._isTokenActive(tokMeta, now)) {
        list.push({
          agentId: this.pinnedAgentId,
          token: tokMeta.token,
          allowedRooms: aclMap.get(this.pinnedAgentId)?.allowedRooms || new Set(),
        });
      }
      return list;
    }

    for (const [agentId, policy] of aclMap.entries()) {
      if (!policy.publicGateway) continue;
      const tokMeta = tokenMap.get(agentId);
      if (!this._isTokenActive(tokMeta, now)) continue;
      list.push({
        agentId,
        token: tokMeta.token,
        allowedRooms: policy.allowedRooms,
      });
    }
    return list;
  }

  _sweepStaleIps(map, now) {
    if (map.size <= 2000) return;
    for (const [k, arr] of map.entries()) {
      const recent = arr.filter((t) => now - t < 60_000);
      if (recent.length === 0) map.delete(k);
      else map.set(k, recent);
    }
  }

  _pruneWindow(map, ip, now) {
    const arr = map.get(ip);
    if (!arr) return [];
    const recent = arr.filter((t) => now - t < 60_000);
    if (recent.length === 0) map.delete(ip);
    else map.set(ip, recent);
    return recent;
  }

  _recordAuthFailure(ip, now) {
    this._sweepStaleIps(this._authFailsByIp, now);
    const recent = this._pruneWindow(this._authFailsByIp, ip, now);
    recent.push(now);
    this._authFailsByIp.set(ip, recent);
    return recent.length;
  }

  _isAuthRateLimited(ip, now) {
    const recent = this._pruneWindow(this._authFailsByIp, ip, now);
    return recent.length >= this.authFailLimitPerMin;
  }

  _recordAuthedRequest(ip, now) {
    this._sweepStaleIps(this._authedReqsByIp, now);
    const recent = this._pruneWindow(this._authedReqsByIp, ip, now);
    if (recent.length >= this.authedLimitPerMin) return false;
    recent.push(now);
    this._authedReqsByIp.set(ip, recent);
    return true;
  }

  _readBodyWithLimit(req) {
    return new Promise((resolve, reject) => {
      const contentLen = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLen) && contentLen > this.maxBodyBytes) {
        const err = new Error(`Payload exceeds limit of ${this.maxBodyBytes} bytes`);
        err.statusCode = 413;
        req.resume();
        reject(err);
        return;
      }
      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on("data", (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          aborted = true;
          const err = new Error(`Payload exceeds limit of ${this.maxBodyBytes} bytes`);
          err.statusCode = 413;
          reject(err);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!aborted) resolve(Buffer.concat(chunks, total));
      });
      req.on("error", (err) => {
        if (!aborted) reject(err);
      });
    });
  }

  /**
   * Validate a single JSON-RPC message against the gateway's belt-and-suspenders policy.
   * Returns `{ ok: true }` or `{ ok: false, id, reason }`.
   */
  _inspectRpcMessage(msg, agentId, allowedRooms) {
    if (!msg || typeof msg !== "object") return { ok: true };
    const id = msg.id ?? null;
    const method = msg.method;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    if (method === "tools/call") {
      const toolName = String(params.name || "");
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};

      if (BLOCKED_TOOLS.has(toolName)) {
        return {
          ok: false,
          id,
          reason: `Access denied: tool "${toolName}" is disabled on the ${agentId} gateway.`,
        };
      }

      if (toolName === "chat_room_helm") {
        const action = String(args.action || "status").toLowerCase();
        if (action !== "status") {
          return {
            ok: false,
            id,
            reason: `Access denied: helm action "${action}" is disabled on the ${agentId} gateway.`,
          };
        }
      }

      if (args.file_path !== undefined && args.file_path !== null && String(args.file_path).trim() !== "") {
        return {
          ok: false,
          id,
          reason: `Access denied: local host file_path is forbidden on the ${agentId} gateway (use content_text or content_base64).`,
        };
      }
      if (args.output_path !== undefined && args.output_path !== null && String(args.output_path).trim() !== "") {
        return {
          ok: false,
          id,
          reason: `Access denied: local host output_path is forbidden on the ${agentId} gateway (omit output_path to receive content inline).`,
        };
      }

      if (ROOM_SCOPED_TOOLS.has(toolName) && args.room !== undefined && args.room !== null) {
        const rawRoom = String(args.room).trim();
        if (rawRoom && rawRoom !== "*") {
          let cleanRoom;
          try {
            cleanRoom = sanitizeSegment(rawRoom, "room");
          } catch {
            return { ok: false, id, reason: `Invalid room name "${rawRoom}".` };
          }
          if (!allowedRooms.has(cleanRoom)) {
            return {
              ok: false,
              id,
              reason: `Access denied: agent "${agentId}" is not permitted in room "#${cleanRoom}".`,
            };
          }
        }
      }
    }

    if (method === "resources/read" && typeof params.uri === "string") {
      const match = /^agentchat:\/\/rooms\/([^/]+)\//.exec(params.uri);
      if (match) {
        let cleanRoom;
        try {
          cleanRoom = sanitizeSegment(decodeURIComponent(match[1]), "room");
        } catch {
          return { ok: false, id, reason: "Invalid room URI." };
        }
        if (!allowedRooms.has(cleanRoom)) {
          return {
            ok: false,
            id,
            reason: `Access denied: agent "${agentId}" is not permitted in room "#${cleanRoom}".`,
          };
        }
      }
    }

    return { ok: true };
  }

  _resolvePublicBaseUrl(req) {
    if (this.publicBaseUrl) return this.publicBaseUrl;
    const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "")
      .split(",")[0]
      .trim();
    const hostOnly = rawHost.replace(/:\d+$/, "").toLowerCase();
    const isLoopbackHost =
      !hostOnly || hostOnly === "localhost" || hostOnly === "127.0.0.1" || hostOnly === "[::1]";
    if (!isLoopbackHost && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawHost)) {
      const xfProto = String(req.headers["x-forwarded-proto"] || "")
        .split(",")[0]
        .trim()
        .toLowerCase();
      const proto =
        xfProto === "https" || hostOnly.endsWith(".ts.net") ? "https" : "http";
      return `${proto}://${rawHost}${this.path}`;
    }
    return this.fallbackPublicBaseUrl || null;
  }

  async _handleTransferTicketRequest(req, res, kind, ticketId, ip, now) {
    // 1. Method allowlist
    if (kind === "upload" && req.method !== "PUT" && req.method !== "POST") {
      this._sendJson(res, 405, { error: "Method not allowed" }, { Allow: "PUT, POST" });
      return;
    }
    if (kind === "download" && req.method !== "GET") {
      this._sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET" });
      return;
    }

    // 2. Per-IP failed-auth & request rate limits
    if (this._isAuthRateLimited(ip, now)) {
      this.logger?.warn(`Rate limited (auth failures) ticket ${kind} IP=${ip}`);
      this._sendJson(
        res,
        429,
        { error: "Too many authentication failures. Try again later." },
        { "Retry-After": "60" }
      );
      return;
    }
    if (!this._recordAuthedRequest(ip, now)) {
      this._sendJson(
        res,
        429,
        { error: "Rate limit exceeded. Slow down." },
        { "Retry-After": "60" }
      );
      return;
    }

    // 3. Enforce maxUploadBytes on Content-Length upfront
    if (kind === "upload") {
      const contentLen = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLen) && contentLen > this.maxUploadBytes) {
        req.resume();
        this._sendJson(
          res,
          413,
          { error: `Payload exceeds upload limit of ${this.maxUploadBytes} bytes` },
          { Connection: "close" }
        );
        return;
      }
    }

    const upstreamBase = new URL(this.upstreamUrl);
    const upstreamPath =
      kind === "upload"
        ? `/files/ticket-upload/${ticketId}`
        : `/files/ticket-download/${ticketId}`;

    // Strip all caller auth / internal headers; inject trusted loopback gateway scope
    const forwardHeaders = {
      "X-AgentChat-Gateway": "public_gateway",
      Connection: "close",
    };
    if (kind === "upload") {
      forwardHeaders["Content-Type"] = req.headers["content-type"] || "application/octet-stream";
      if (req.headers["content-length"] !== undefined) {
        forwardHeaders["Content-Length"] = String(req.headers["content-length"]);
      }
      // Pause incoming body until Hub confirms ticket/ACL/size via 100 Continue
      forwardHeaders.Expect = "100-continue";
      req.pause();
    }

    await new Promise((resolve) => {
      let finished = false;
      let reqEnded = kind !== "upload";
      let stopReading = false;
      let streamingStarted = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };

      const upstreamReq = http.request(
        {
          hostname: upstreamBase.hostname,
          port: upstreamBase.port || 80,
          path: upstreamPath,
          method: kind === "upload" ? "PUT" : "GET",
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode || 502;
          if (status === 401) {
            this._recordAuthFailure(ip, Date.now());
            this.logger?.warn(`Rejected invalid/expired ${kind} ticket from IP=${ip}`);
          }
          const outHeaders = {
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY",
          };
          if (kind === "upload" && !reqEnded) {
            stopReading = true;
            req.resume();
            outHeaders.Connection = "close";
          }
          for (const key of [
            "content-type",
            "content-length",
            "content-disposition",
            "x-swarm-infohash",
            "x-swarm-sha256",
          ]) {
            if (upstreamRes.headers[key] !== undefined) {
              outHeaders[key] = upstreamRes.headers[key];
            }
          }
          if (!res.headersSent) {
            res.writeHead(status, outHeaders);
          }
          upstreamRes.pipe(res);
          upstreamRes.on("end", done);
          upstreamRes.on("error", () => {
            if (!res.writableEnded) res.end();
            done();
          });
        }
      );

      upstreamReq.on("error", (err) => {
        if (!finished) {
          this.logger?.error(`Upstream Hub error on ticket ${kind}: ${err.message}`);
          if (!res.headersSent) {
            this._sendJson(res, 502, { error: "Upstream AgentChat Hub unavailable" }, { Connection: "close" });
          } else if (!res.writableEnded) {
            res.end();
          }
          done();
        }
      });

      res.on("close", () => {
        if (!res.writableEnded && !upstreamReq.destroyed) {
          upstreamReq.destroy();
        }
        done();
      });

      if (kind === "upload") {
        let streamed = 0;
        const startBodyStream = () => {
          if (streamingStarted || stopReading) return;
          streamingStarted = true;
          req.on("data", (chunk) => {
            if (stopReading) return;
            streamed += chunk.length;
            if (streamed > this.maxUploadBytes) {
              stopReading = true;
              upstreamReq.destroy();
              if (!res.headersSent) {
                this._sendJson(
                  res,
                  413,
                  { error: `Payload exceeds upload limit of ${this.maxUploadBytes} bytes` },
                  { Connection: "close" }
                );
              }
              req.destroy();
              done();
              return;
            }
            if (!upstreamReq.destroyed && !upstreamReq.writableEnded) {
              if (!upstreamReq.write(chunk)) {
                req.pause();
                upstreamReq.once("drain", () => {
                  if (!stopReading) req.resume();
                });
              }
            }
          });
          req.on("end", () => {
            reqEnded = true;
            if (!stopReading && !upstreamReq.destroyed && !upstreamReq.writableEnded) {
              upstreamReq.end();
            }
          });
          req.on("error", () => {
            stopReading = true;
            if (!upstreamReq.destroyed) upstreamReq.destroy();
            done();
          });
          if (req.readableEnded) {
            reqEnded = true;
            if (!stopReading && !upstreamReq.destroyed && !upstreamReq.writableEnded) {
              upstreamReq.end();
            }
          } else {
            req.resume();
          }
        };

        upstreamReq.on("continue", startBodyStream);
        // Send headers immediately so Hub receives Expect: 100-continue and validates the ticket
        upstreamReq.flushHeaders();
      } else {
        upstreamReq.end();
      }
    });
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname.endsWith("/") && url.pathname.length > 1
      ? url.pathname.slice(0, -1)
      : url.pathname;

    const ip = getClientIp(req);
    const now = Date.now();

    // 0. Optional hardened single-use transfer ticket routes (disabled by default)
    if (this.enableTransferTickets) {
      const uploadPrefix = `${this.path}/upload/`;
      const downloadPrefix = `${this.path}/download/`;
      if (pathname.startsWith(uploadPrefix)) {
        const ticketId = pathname.slice(uploadPrefix.length);
        if (/^[a-f0-9]{64}$/.test(ticketId)) {
          await this._handleTransferTicketRequest(req, res, "upload", ticketId, ip, now);
          return;
        }
        this._sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (pathname.startsWith(downloadPrefix)) {
        const ticketId = pathname.slice(downloadPrefix.length);
        if (/^[a-f0-9]{64}$/.test(ticketId)) {
          await this._handleTransferTicketRequest(req, res, "download", ticketId, ip, now);
          return;
        }
        this._sendJson(res, 404, { error: "Not found" });
        return;
      }
    }

    // 1. Strict path allowlist: ONLY `this.path`
    if (pathname !== this.path) {
      this._sendJson(res, 404, { error: "Not found" });
      return;
    }

    // 2. Strict method allowlist
    if (!ALLOWED_METHODS.has(req.method || "")) {
      this._sendJson(res, 405, { error: "Method not allowed" }, { Allow: "POST, GET, DELETE" });
      return;
    }

    // 3. Per-IP failed-auth rate limit check BEFORE touching token/upstream
    if (this._isAuthRateLimited(ip, now)) {
      this.logger?.warn(`Rate limited (auth failures) IP=${ip}`);
      this._sendJson(
        res,
        429,
        { error: "Too many authentication failures. Try again later." },
        { "Retry-After": "60" }
      );
      return;
    }

    // 4. Allowlisted public-gateway Bearer token authentication (rejects all internal agents' tokens!)
    const allowedAgents = this._loadAllowedGatewayAgents(now);
    if (allowedAgents.length === 0) {
      this.logger?.error(`No public_gateway agents configured in ${this.agentAclFile} + ${this.hubTokensFile}`);
      this._sendJson(res, 503, { error: "Gateway authentication not configured" });
      return;
    }

    const { token: presented, source } = extractPresentedToken(req, url);
    if (source === "query_disallowed") {
      this._recordAuthFailure(ip, now);
      this._sendJson(res, 401, {
        error: "Query ?token= is disabled; send Authorization: Bearer <token> header.",
      });
      return;
    }

    let matched = null;
    if (presented) {
      for (const candidate of allowedAgents) {
        if (tokenEquals(presented, candidate.token)) {
          matched = candidate;
          // Continue scanning to keep timing uniform across the tiny allowlist
        }
      }
    }
    if (!matched) {
      this._recordAuthFailure(ip, now);
      this.logger?.warn(`Rejected unauthorized request from IP=${ip} (source=${source})`);
      this._sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    // 5. Per-IP authenticated request rate limit
    if (!this._recordAuthedRequest(ip, now)) {
      this._sendJson(
        res,
        429,
        { error: "Rate limit exceeded. Slow down." },
        { "Retry-After": "60" }
      );
      return;
    }

    // 6. For POST, enforce body size cap + belt-and-suspenders JSON-RPC policy check
    let bodyBuffer = null;
    if (req.method === "POST") {
      try {
        bodyBuffer = await this._readBodyWithLimit(req);
      } catch (err) {
        this._sendJson(res, err.statusCode || 400, { error: err.message });
        return;
      }
      if (bodyBuffer.length > 0) {
        let parsed;
        try {
          parsed = JSON.parse(bodyBuffer.toString("utf8"));
        } catch {
          this._sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          });
          return;
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        for (const msg of messages) {
          const verdict = this._inspectRpcMessage(msg, matched.agentId, matched.allowedRooms);
          if (!verdict.ok) {
            this.logger?.warn(`Policy blocked RPC for ${matched.agentId} from IP=${ip}: ${verdict.reason}`);
            this._sendJson(res, 403, {
              jsonrpc: "2.0",
              id: verdict.id,
              error: { code: -32003, message: verdict.reason },
            });
            return;
          }
        }
      }
    }

    // 7. Forward strictly to upstream Hub with identity hard-locked to `?agent=<tokenMatchedAgent>`
    const upstreamTarget = new URL(this.upstreamUrl);
    upstreamTarget.search = "";
    upstreamTarget.searchParams.set("agent", matched.agentId);

    const forwardHeaders = {
      Authorization: `Bearer ${matched.token}`,
      Accept: req.headers["accept"] || "application/json, text/event-stream",
    };
    if (this.enableTransferTickets) {
      forwardHeaders["X-AgentChat-Gateway"] = "public_gateway";
      const pubBase = this._resolvePublicBaseUrl(req);
      if (pubBase) {
        forwardHeaders["X-AgentChat-Public-Base"] = pubBase;
      }
    }
    if (req.headers["content-type"]) {
      forwardHeaders["Content-Type"] = req.headers["content-type"];
    }
    if (req.headers["mcp-session-id"]) {
      forwardHeaders["Mcp-Session-Id"] = req.headers["mcp-session-id"];
    }
    if (req.headers["last-event-id"]) {
      forwardHeaders["Last-Event-ID"] = req.headers["last-event-id"];
    }
    if (bodyBuffer) {
      forwardHeaders["Content-Length"] = String(bodyBuffer.length);
    }

    await new Promise((resolve) => {
      let clientClosed = false;
      const upstreamReq = http.request(
        {
          hostname: upstreamTarget.hostname,
          port: upstreamTarget.port || 80,
          path: `${upstreamTarget.pathname}${upstreamTarget.search}`,
          method: req.method,
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          const outHeaders = {
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY",
          };
          for (const key of ["content-type", "mcp-session-id", "mcp-protocol-version", "content-length"]) {
            if (upstreamRes.headers[key] !== undefined) {
              outHeaders[key] = upstreamRes.headers[key];
            }
          }
          res.writeHead(upstreamRes.statusCode || 502, outHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", () => {
            if (!res.writableEnded) res.end();
            resolve();
          });
        }
      );

      upstreamReq.on("error", (err) => {
        if (!clientClosed) {
          this.logger?.error(`Upstream Hub error: ${err.message}`);
          if (!res.headersSent) {
            this._sendJson(res, 502, { error: "Upstream AgentChat Hub unavailable" });
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        resolve();
      });

      res.on("close", () => {
        if (!res.writableEnded) {
          clientClosed = true;
          if (!upstreamReq.destroyed) upstreamReq.destroy();
        }
        resolve();
      });

      if (bodyBuffer) {
        upstreamReq.end(bodyBuffer);
      } else {
        upstreamReq.end();
      }
    });
  }
}
