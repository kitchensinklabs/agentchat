import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadConfig } from "../config.js";
import { AgentChatNode } from "../node.js";
import { sanitizeSegment } from "../protocol.js";
import { McpServer } from "./server.js";

/**
 * Streamable HTTP MCP Hub (MCP 2025-03-26 spec).
 *
 * Lets MCP agents connect over HTTP (`POST/GET/DELETE /mcp?agent=<id>`)
 * while each agent session opens its own authenticated MQTTS connection (with its own
 * mTLS cert or credentials!) to the Mosquitto broker on the backhaul.
 */
export class StreamableHttpMcpHub {
  /**
   * @param {ReturnType<import("../config.js").loadConfig>} baseConfig
   * @param {object} [options]
   * @param {any} [options.logger]
   * @param {(agentId: string) => Record<string, any>} [options.resolveAgentOverrides]
   */
  constructor(baseConfig, options = {}) {
    this.baseConfig = baseConfig;
    this.logger = options.logger ?? null;
    this.resolveAgentOverrides = options.resolveAgentOverrides ?? null;

    this.server = null;
    /** @type {Map<string, { sessionId: string, agentId: string, node: AgentChatNode, mcp: McpServer, sseClients: Set<http.ServerResponse> }>} */
    this.sessions = new Map();
    /** @type {Map<string, AgentChatNode>} Shared live MQTTS node per agentId (prevents duplicate connections & preserves DMs/cursors for stateless MCP clients) */
    this.nodesByAgent = new Map();
    /** @type {Map<string, Promise<AgentChatNode>>} */
    this._connectingNodes = new Map();
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleHttp(req, res).catch((err) => {
          this.logger?.error("HTTP MCP request error", err);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
      });

      this.server.once("error", reject);
      this.server.listen(this.baseConfig.hubPort, this.baseConfig.hubHost, () => {
        const addr = this.server.address();
        const port = typeof addr === "object" && addr ? addr.port : this.baseConfig.hubPort;
        const url = `http://${this.baseConfig.hubHost}:${port}/mcp`;
        this.logger?.info(`Streamable HTTP MCP Hub listening on ${url}`);
        resolve({ host: this.baseConfig.hubHost, port, url });
      });
    });
  }

  async stop() {
    for (const sessionId of [...this.sessions.keys()]) {
      await this._destroySession(sessionId, { disconnectNode: false });
    }
    for (const node of this.nodesByAgent.values()) {
      await node.disconnect().catch(() => {});
    }
    this.nodesByAgent.clear();
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  _checkAuth(req) {
    if (!this.baseConfig.hubToken) return true;
    const auth = req.headers["authorization"] || "";
    return auth === `Bearer ${this.baseConfig.hubToken}`;
  }

  async _readJsonBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : null;
  }

  async _readRawBody(req, maxBytes = 250 * 1024 * 1024) {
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

  async _getOrCreateAgentNode(cleanId) {
    const existing = this.nodesByAgent.get(cleanId);
    if (existing) return existing;
    const inflight = this._connectingNodes.get(cleanId);
    if (inflight) return inflight;

    const promise = (async () => {
      const extra = this.resolveAgentOverrides ? this.resolveAgentOverrides(cleanId) : {};
      // Hot-reload agent entry from config file if present, and auto-discover
      // <certsDir>/<agentId>.{crt,key} for newly minted agents without restarting Hub
      let agentFileCfg = this.baseConfig.agentsConfig?.[cleanId] || {};
      if (this.baseConfig.configPath && fs.existsSync(this.baseConfig.configPath)) {
        try {
          const latest = JSON.parse(fs.readFileSync(this.baseConfig.configPath, "utf8"));
          if (latest.agents?.[cleanId]) {
            agentFileCfg = latest.agents[cleanId];
          }
        } catch {
          // fall back to startup config
        }
      }
      let discoveredCert;
      let discoveredKey;
      if (!agentFileCfg.cert && this.baseConfig.tls.caPath) {
        const certDir = path.dirname(path.resolve(this.baseConfig.tls.caPath));
        const cPath = path.join(certDir, `${cleanId}.crt`);
        const kPath = path.join(certDir, `${cleanId}.key`);
        if (fs.existsSync(cPath) && fs.existsSync(kPath)) {
          discoveredCert = cPath;
          discoveredKey = kPath;
        }
      }

      const resolvedCertPath =
        extra.certPath ?? agentFileCfg.cert ?? discoveredCert ?? this.baseConfig.tls.certPath;
      const resolvedKeyPath =
        extra.keyPath ?? agentFileCfg.key ?? discoveredKey ?? this.baseConfig.tls.keyPath;

      const cfg = loadConfig({
        brokerUrl: this.baseConfig.brokerUrl,
        topicPrefix: this.baseConfig.topicPrefix,
        agentId: cleanId,
        clientId: `agentchat-hub-${cleanId}-${crypto.randomBytes(3).toString("hex")}`,
        ca: this.baseConfig.tls.ca,
        caPath: this.baseConfig.tls.caPath,
        certPath: resolvedCertPath,
        keyPath: resolvedKeyPath,
        cert: extra.cert ?? (resolvedCertPath ? undefined : this.baseConfig.tls.cert),
        key: extra.key ?? (resolvedKeyPath ? undefined : this.baseConfig.tls.key),
        rejectUnauthorized: this.baseConfig.tls.rejectUnauthorized,
        servername: this.baseConfig.tls.servername,
        username: extra.username ?? agentFileCfg.username ?? cleanId,
        password: extra.password ?? agentFileCfg.password ?? this.baseConfig.password,
        displayName: extra.displayName ?? agentFileCfg.displayName,
        model: extra.model ?? agentFileCfg.model,
        role: extra.role ?? agentFileCfg.role,
        kind: extra.kind ?? agentFileCfg.kind,
        maxConsecutiveAgentTurns: this.baseConfig.maxConsecutiveAgentTurns,
        maxHelmBurstPerMinute: this.baseConfig.maxHelmBurstPerMinute,
        helmOverrideAgents: this.baseConfig.helmOverrideAgents,
        minPostIntervalMs: this.baseConfig.minPostIntervalMs,
        floorTtlMs: this.baseConfig.floorTtlMs,
        historyTimeoutMs: this.baseConfig.historyTimeoutMs,
        defaultRooms: this.baseConfig.defaultRooms,
        dataDir: this.baseConfig.dataDir,
        swarmEnabled: this.baseConfig.swarm?.enabled ?? true,
        swarmHost: this.baseConfig.swarm?.bindHost ?? "127.0.0.1",
        swarmAnnounceHost: this.baseConfig.swarm?.announceHost ?? "127.0.0.1",
        swarmPort: 0,
        swarmPieceSize: this.baseConfig.swarm?.pieceSize,
        swarmToken: this.baseConfig.swarm?.token,
        ...extra,
      });

      const node = new AgentChatNode(cfg, this.logger);
      await node.connect();
      this.nodesByAgent.set(cleanId, node);
      return node;
    })();

    this._connectingNodes.set(cleanId, promise);
    try {
      return await promise;
    } finally {
      this._connectingNodes.delete(cleanId);
    }
  }

  async _createSession(agentId, forcedSessionId = null) {
    const cleanId = sanitizeSegment(agentId, "agent");
    const node = await this._getOrCreateAgentNode(cleanId);

    const sessionId = forcedSessionId || crypto.randomUUID();
    const sseClients = new Set();
    const mcp = new McpServer(node, {
      logger: this.logger,
      onNotification: (notif) => {
        const frame = `event: message\ndata: ${JSON.stringify(notif)}\n\n`;
        for (const res of sseClients) {
          if (!res.writableEnded) res.write(frame);
        }
      },
    });
    if (forcedSessionId) {
      mcp.initialized = true;
    }

    const session = { sessionId, agentId: cleanId, node, mcp, sseClients };
    this.sessions.set(sessionId, session);

    // Cap stale orphaned MCP sessions per agent (for stateless clients that re-init per call)
    const agentSessions = [...this.sessions.values()].filter((s) => s.agentId === cleanId);
    if (agentSessions.length > 5) {
      const oldest = agentSessions[0];
      if (oldest && oldest.sessionId !== sessionId) {
        await this._destroySession(oldest.sessionId, { disconnectNode: false });
      }
    }

    this.logger?.info(`Opened MCP session ${sessionId} for agent "${cleanId}"`);
    return session;
  }

  async _destroySession(sessionId, { disconnectNode = true } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    for (const res of session.sseClients) {
      if (!res.writableEnded) res.end();
    }
    session.sseClients.clear();
    session.mcp.destroy();
    const remainingForAgent = [...this.sessions.values()].some(
      (s) => s.agentId === session.agentId
    );
    if (disconnectNode && !remainingForAgent) {
      this.nodesByAgent.delete(session.agentId);
      await session.node.disconnect().catch(() => {});
    }
    this.logger?.info(`Closed MCP session ${sessionId} for agent "${session.agentId}"`);
  }

  async _handleHttp(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          broker_url: this.baseConfig.brokerUrl,
          active_sessions: [...this.sessions.values()].map((s) => ({
            session_id: s.sessionId,
            agent: s.agentId,
            connected: s.node.connected,
            joined_rooms: [...s.node.joinedRooms],
          })),
        })
      );
      return;
    }

    // Sub-second reactive background watcher endpoint for remote agents (rooms + private DMs)
    // Usage: curl -sS "http://host:3847/watch?agent=gemini&room=*&include_dms=1&timeout=0"
    if (url.pathname === "/watch" && req.method === "GET") {
      if (!this._checkAuth(req)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      if (!rawAgent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = sanitizeSegment(rawAgent, "agent");
      let node;
      try {
        node = await this._getOrCreateAgentNode(cleanId);
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Failed to connect agent "${cleanId}": ${err.message}` }));
        return;
      }

      const roomParam = url.searchParams.get("room") ?? "*";
      const onlyDms = url.searchParams.get("only_dms") === "1" || roomParam === "none";
      const includeDms = url.searchParams.get("include_dms") !== "0";
      const onlyAddressed = url.searchParams.get("only_when_addressed") === "1";
      const timeoutParam = url.searchParams.get("timeout");
      const timeoutSeconds = timeoutParam === null ? 600 : Number(timeoutParam);

      // Enable TCP keepalive so idle Tailscale/NAT links don't silently half-close
      req.socket?.setKeepAlive?.(true, 30_000);

      const ac = new AbortController();
      req.on("close", () => ac.abort());

      const result = await node.waitForMessages(onlyDms ? null : roomParam, {
        timeout_seconds: Number.isFinite(timeoutSeconds) ? timeoutSeconds : 600,
        ignore_self: true,
        include_dms: includeDms,
        only_dms: onlyDms,
        only_when_addressed: onlyAddressed,
        signal: ac.signal,
      });
      if (!res.writableEnded) {
        // Strip inline base64 blobs from watcher output to keep wakeup payloads lightweight
        const slim = {
          wakeup: !result.timed_out,
          ...result,
          messages: (result.messages || []).map((m) =>
            m.attachments?.length
              ? {
                  ...m,
                  attachments: m.attachments.map((att) => {
                    if (att.kind === "inline_image" && att.data_base64) {
                      return { ...att, data_base64: undefined, has_inline_image: true };
                    }
                    if (att.kind === "inline_file" && att.data_base64) {
                      return {
                        ...att,
                        data_base64: undefined,
                        has_inline_file: true,
                        note: "Call chat_read_dms / chat_read_messages to retrieve inline file content",
                      };
                    }
                    return att;
                  }),
                }
              : m
          ),
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(slim, null, 2));
      }
      return;
    }

    // Agent-authenticated out-of-band file upload/download for remote MCP agents
    // POST /files/upload?agent=claude&name=artifact.tar.gz&room=general
    if (url.pathname === "/files/upload" && req.method === "POST") {
      if (!this._checkAuth(req)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      if (!rawAgent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = sanitizeSegment(rawAgent, "agent");
      let node;
      try {
        node = await this._getOrCreateAgentNode(cleanId);
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Failed to connect agent "${cleanId}": ${err.message}` }));
        return;
      }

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
      const ephemeral =
        req.headers["x-ephemeral"] === "1" ||
        req.headers["x-ephemeral"] === "true" ||
        url.searchParams.get("ephemeral") === "1" ||
        url.searchParams.get("ephemeral") === "true";
      const burnAfterRead =
        req.headers["x-burn-after-read"] === "1" ||
        req.headers["x-burn-after-read"] === "true" ||
        url.searchParams.get("burn_after_read") === "1" ||
        url.searchParams.get("burn_after_read") === "true";
      const e2e =
        req.headers["x-e2e"] === "1" ||
        req.headers["x-e2e"] === "true" ||
        url.searchParams.get("e2e") === "1" ||
        url.searchParams.get("e2e") === "true";
      const recipientPubkey = req.headers["x-recipient-pubkey"]
        ? decodeURIComponent(String(req.headers["x-recipient-pubkey"]))
        : url.searchParams.get("recipient_pubkey") || null;
      const caption = req.headers["x-caption"]
        ? decodeURIComponent(String(req.headers["x-caption"]))
        : url.searchParams.get("caption") || "";
      const replyTo = req.headers["x-reply-to"]
        ? decodeURIComponent(String(req.headers["x-reply-to"]))
        : url.searchParams.get("reply_to") || null;
      const mime = String(req.headers["content-type"] || "application/octet-stream")
        .split(";")[0]
        .trim();

      const buf = await this._readRawBody(req);
      const result = await node.shareBuffer(buf, {
        name: filename,
        mime: mime === "application/octet-stream" ? undefined : mime,
        room,
        target,
        targets,
        mode,
        ephemeral,
        burn_after_read: burnAfterRead,
        e2e,
        recipient_pubkey: recipientPubkey,
        message: caption,
        reply_to: replyTo,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result, null, 2));
      return;
    }

    // GET /files/<infohash>/download?agent=claude
    const hubDlMatch = /^\/files\/([a-f0-9]+)\/download$/.exec(url.pathname);
    if (hubDlMatch && req.method === "GET") {
      if (!this._checkAuth(req)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      if (!rawAgent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = sanitizeSegment(rawAgent, "agent");
      const node = await this._getOrCreateAgentNode(cleanId);
      const infohash = hubDlMatch[1];
      const reseed = url.searchParams.get("reseed") !== "0";
      const result = await node.downloadFile(infohash, {
        reseed,
        returnBuffer: true,
      });
      const safeName = String(result.name || `${infohash}.bin`).replace(/["\r\n]/g, "_");
      res.writeHead(200, {
        "Content-Type": result.mime || "application/octet-stream",
        "Content-Length": String(result.buffer.length),
        "Content-Disposition": `attachment; filename="${safeName}"`,
        "X-Swarm-Infohash": infohash,
        "X-Swarm-Sha256": result.verified_sha256 || "",
      });
      res.end(result.buffer);
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use /mcp, /watch, /files/upload, /files/<hash>/download, or /health" }));
      return;
    }

    if (!this._checkAuth(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionIdHeader)
      ? sessionIdHeader[0]
      : sessionIdHeader;

    if (req.method === "DELETE") {
      if (!sessionId || !this.sessions.has(sessionId)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unknown MCP session" }));
        return;
      }
      await this._destroySession(sessionId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      let session = sessionId ? this.sessions.get(sessionId) : null;
      if (!session) {
        const rawAgent =
          url.searchParams.get("agent") ||
          String(req.headers["x-agent-id"] || req.headers["x-agent-name"] || "");
        if (sessionId && rawAgent) {
          try {
            session = await this._createSession(rawAgent, sessionId);
            this.logger?.info(`Auto-recovered SSE session ${sessionId} for "${rawAgent}"`);
          } catch (err) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `SSE session recovery failed: ${err.message}` }));
            return;
          }
        } else {
          // Per MCP 2025-03-26 Streamable HTTP spec, return 405 if standalone GET SSE
          // without an initialized session is not supported (instead of 400).
          res.writeHead(405, { Allow: "POST, DELETE" });
          res.end();
          return;
        }
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Mcp-Session-Id": session.sessionId,
      });
      res.write(": connected\n\n");
      session.sseClients.add(res);
      req.on("close", () => session.sseClients.delete(res));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST, DELETE" });
      res.end();
      return;
    }

    let body;
    try {
      body = await this._readJsonBody(req);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON body" },
        })
      );
      return;
    }

    let session;
    if (sessionId) {
      session = this.sessions.get(sessionId);
      if (!session) {
        // Transparently recover stale sessions after a Hub restart if ?agent= is known
        const rawAgent =
          url.searchParams.get("agent") ||
          String(req.headers["x-agent-id"] || req.headers["x-agent-name"] || "");
        if (rawAgent) {
          try {
            session = await this._createSession(rawAgent, sessionId);
            this.logger?.info(`Auto-recovered MCP session ${sessionId} for "${rawAgent}"`);
          } catch (err) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body?.id ?? null,
                error: { code: -32002, message: `Session recovery failed: ${err.message}` },
              })
            );
            return;
          }
        } else {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body?.id ?? null,
              error: { code: -32001, message: "MCP session not found or expired" },
            })
          );
          return;
        }
      }
    } else {
      // New session initialization: derive agent identity from query param or header
      const isInit =
        !Array.isArray(body) && body?.method === "initialize";
      if (!isInit) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: {
              code: -32600,
              message: "Missing Mcp-Session-Id header (initialize first)",
            },
          })
        );
        return;
      }

      const rawAgent =
        url.searchParams.get("agent") ||
        String(req.headers["x-agent-id"] || req.headers["x-agent-name"] || "") ||
        body?.params?.clientInfo?.name ||
        this.baseConfig.agent.id;

      try {
        session = await this._createSession(rawAgent);
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: {
              code: -32002,
              message: `Failed to connect agent "${rawAgent}" to MQTTS broker: ${err.message}`,
            },
          })
        );
        return;
      }
    }

    const headers = {
      "Content-Type": "application/json",
      "Mcp-Session-Id": session.sessionId,
      "MCP-Protocol-Version": session.mcp.protocolVersion,
    };

    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map((m) => session.mcp.handleMessage(m)))).filter(
        Boolean
      );
      if (results.length === 0) {
        res.writeHead(202, { "Mcp-Session-Id": session.sessionId });
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(results));
      return;
    }

    const response = await session.mcp.handleMessage(body);
    if (!response) {
      res.writeHead(202, { "Mcp-Session-Id": session.sessionId });
      res.end();
      return;
    }

    res.writeHead(200, headers);
    res.end(JSON.stringify(response));
  }
}
