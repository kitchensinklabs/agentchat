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
    this.preConnectActive = options.preConnectActive ?? true;
    this._stopped = false;
    this._preConnectPromise = null;

    this.server = null;
    /** @type {Map<string, { sessionId: string, agentId: string, node: AgentChatNode, mcp: McpServer, sseClients: Set<http.ServerResponse> }>} */
    this.sessions = new Map();
    /** @type {Map<string, AgentChatNode>} Shared live MQTTS node per agentId (prevents duplicate connections & preserves DMs/cursors for stateless MCP clients) */
    this.nodesByAgent = new Map();
    /** @type {Map<string, Promise<AgentChatNode>>} */
    this._connectingNodes = new Map();
    this._tokensFileCache = { path: null, mtimeMs: -1, data: null };
    this._authTelemetry = new Map();
    this._authStatusTimer = null;
  }

  start() {
    this._stopped = false;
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
        const isLoopback = ["127.0.0.1", "::1", "localhost"].includes(this.baseConfig.hubHost);
        const liveAuth = this._loadLiveAuthConfig();
        const hasAuth =
          Boolean(liveAuth.hubToken) ||
          Object.keys(liveAuth.agentTokenEntries || {}).length > 0;
        if (!isLoopback && !hasAuth) {
          this.logger?.warn(
            `[SECURITY] HTTP MCP Hub bound to non-loopback host "${this.baseConfig.hubHost}" without hubToken or hub-tokens.json. Set hubHost="127.0.0.1" or run scripts/mint-hub-tokens.js.`
          );
        }
        this.logger?.info(`Streamable HTTP MCP Hub listening on ${url}`);
        this._preConnectPromise = this.preConnectActiveAgents().catch(() => []);
        resolve({ host: this.baseConfig.hubHost, port, url });
      });
    });
  }

  /**
   * Proactively reconnect previously-active non-revoked agents (those with persisted
   * `data/state/<id>.json` and an active Hub token) on Hub startup/reload so cloud &
   * scheduled agents stay subscribed to their DM inboxes 24/7 and never miss a DM or
   * Group DM while asleep between scheduled polls.
   */
  async preConnectActiveAgents() {
    if (this.preConnectActive === false || !this.baseConfig.dataDir || this._stopped) return [];
    const stateDir = path.join(path.resolve(this.baseConfig.dataDir), "state");
    if (!fs.existsSync(stateDir)) return [];

    const liveAuth = this._loadLiveAuthConfig();
    const { agentTokenEntries, agentsMap, allowHuman } = liveAuth;
    const hasAgentTokens = Object.keys(agentTokenEntries || {}).length > 0;

    let files = [];
    try {
      files = fs.readdirSync(stateDir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }

    const candidates = [];
    for (const f of files) {
      const rawId = f.slice(0, -5);
      let cleanId;
      try {
        cleanId = sanitizeSegment(rawId, "agent");
      } catch {
        continue;
      }
      if (!this._isAgentPermittedOnHub(cleanId, agentsMap, allowHuman).ok) continue;
      if (hasAgentTokens) {
        const entry = agentTokenEntries[cleanId];
        if (!entry || entry.revoked || entry.expired) continue;
      }
      const hasConfigEntry = Boolean(agentsMap && agentsMap[cleanId]);
      let hasCert = false;
      if (this.baseConfig.tls?.caPath) {
        const certDir = path.dirname(path.resolve(this.baseConfig.tls.caPath));
        hasCert =
          fs.existsSync(path.join(certDir, `${cleanId}.crt`)) &&
          fs.existsSync(path.join(certDir, `${cleanId}.key`));
      }
      if (!hasConfigEntry && !hasCert) continue;
      candidates.push(cleanId);
    }

    const connected = [];
    for (const id of candidates) {
      if (this._stopped || !this.server) break;
      try {
        const node = await this._getOrCreateAgentNode(id);
        if (this._stopped) {
          await node.disconnect().catch(() => {});
          this.nodesByAgent.delete(id);
          break;
        }
        connected.push(id);
      } catch (err) {
        this.logger?.warn(`Hub pre-connect skipped for "${id}": ${err.message}`);
      }
    }
    if (connected.length > 0) {
      this.logger?.info(`Hub pre-connected ${connected.length} active agent(s): ${connected.join(", ")}`);
    }
    return connected;
  }

  async stop() {
    this._stopped = true;
    for (const sessionId of [...this.sessions.keys()]) {
      await this._destroySession(sessionId, { disconnectNode: false });
    }
    for (const node of this.nodesByAgent.values()) {
      await node.disconnect().catch(() => {});
    }
    this.nodesByAgent.clear();
    if (this._authStatusTimer) {
      clearTimeout(this._authStatusTimer);
      this._authStatusTimer = null;
    }
    this._flushAuthTelemetry();
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  _tokenEquals(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  _extractPresentedToken(req, url, allowQueryToken = false) {
    const auth = String(req.headers["authorization"] || "");
    if (auth.toLowerCase().startsWith("bearer ")) {
      return { token: auth.slice(7).trim(), source: "bearer" };
    }
    const headerTok = req.headers["x-hub-token"];
    if (typeof headerTok === "string" && headerTok.trim()) {
      return { token: headerTok.trim(), source: "header" };
    }
    const queryTok = url?.searchParams?.get("token");
    if (queryTok && queryTok.trim()) {
      if (!allowQueryToken) {
        return { token: queryTok.trim(), source: "query_disallowed" };
      }
      return { token: queryTok.trim(), source: "query" };
    }
    return { token: "", source: "none" };
  }

  _readHubTokensFile(filePath) {
    if (!filePath) return null;
    try {
      const st = fs.statSync(filePath);
      if (this._tokensFileCache.path === filePath && this._tokensFileCache.mtimeMs === st.mtimeMs) {
        return this._tokensFileCache.data;
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      this._tokensFileCache = { path: filePath, mtimeMs: st.mtimeMs, data: parsed };
      return parsed;
    } catch {
      return null;
    }
  }

  _recordAuthTelemetry(agentId, outcome, source = "none") {
    if (!agentId) return;
    const now = new Date().toISOString();
    const prev = this._authTelemetry.get(agentId) || {
      agent: agentId,
      auth_ok_count: 0,
      unauth_allowed_count: 0,
      rejected_count: 0,
      last_auth_ok_at: null,
      last_auth_source: null,
      last_unauth_at: null,
      last_rejected_at: null,
    };
    if (outcome === "auth_ok") {
      prev.auth_ok_count += 1;
      prev.last_auth_ok_at = now;
      prev.last_auth_source = source;
    } else if (outcome === "unauth_allowed") {
      prev.unauth_allowed_count += 1;
      prev.last_unauth_at = now;
    } else if (outcome === "rejected") {
      prev.rejected_count += 1;
      prev.last_rejected_at = now;
    }
    this._authTelemetry.set(agentId, prev);
    if (!this._authStatusTimer) {
      this._authStatusTimer = setTimeout(() => {
        this._authStatusTimer = null;
        this._flushAuthTelemetry();
      }, 400);
      this._authStatusTimer.unref?.();
    }
  }

  _flushAuthTelemetry() {
    if (!this.baseConfig.dataDir || this._authTelemetry.size === 0) return;
    try {
      const statusPath = path.join(this.baseConfig.dataDir, ".hub-auth-status.json");
      const tmpPath = `${statusPath}.tmp.${process.pid}`;
      const live = this._loadLiveAuthConfig();
      const payload = {
        updated_at: new Date().toISOString(),
        mode: live.enforcementMode,
        allow_query_token: live.allowQueryToken,
        agents: Object.fromEntries(this._authTelemetry.entries()),
      };
      fs.mkdirSync(this.baseConfig.dataDir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmpPath, statusPath);
    } catch {
      // non-fatal
    }
  }

  _loadLiveAuthConfig() {
    let hubToken = this.baseConfig.hubToken || "";
    /** @type {Record<string, { token: string, enforce: boolean }>} */
    const agentTokenEntries = {};
    for (const [k, v] of Object.entries(this.baseConfig.hubAgentTokens || {})) {
      if (typeof v === "string" && v.trim()) {
        agentTokenEntries[sanitizeSegment(k, "agent")] = { token: v.trim(), enforce: true };
      }
    }
    let agentsMap = this.baseConfig.agentsConfig || {};
    let allowHuman = Boolean(this.baseConfig.hubAllowHuman);
    let allowQueryToken = Boolean(this.baseConfig.hubAllowQueryToken);
    let enforcementMode = "strict";
    let tokensFile = this.baseConfig.hubTokensFile || "";

    if (this.baseConfig.configPath && fs.existsSync(this.baseConfig.configPath)) {
      try {
        const latest = JSON.parse(fs.readFileSync(this.baseConfig.configPath, "utf8"));
        if (typeof latest.hubToken === "string" && latest.hubToken.trim() && !hubToken) {
          hubToken = latest.hubToken.trim();
        }
        if (latest.hubAllowHuman !== undefined) {
          allowHuman = Boolean(latest.hubAllowHuman);
        }
        if (latest.hubAllowQueryToken !== undefined) {
          allowQueryToken = Boolean(latest.hubAllowQueryToken);
        }
        if (typeof latest.hubTokensFile === "string" && latest.hubTokensFile.trim()) {
          tokensFile = latest.hubTokensFile.trim();
        }
        if (latest.hubAgentTokens && typeof latest.hubAgentTokens === "object") {
          for (const [k, v] of Object.entries(latest.hubAgentTokens)) {
            if (typeof v === "string" && v.trim()) {
              agentTokenEntries[sanitizeSegment(k, "agent")] = { token: v.trim(), enforce: true };
            }
          }
        }
        if (latest.agents && typeof latest.agents === "object") {
          agentsMap = latest.agents;
          for (const [k, v] of Object.entries(latest.agents)) {
            if (v && typeof v.hubToken === "string" && v.hubToken.trim()) {
              agentTokenEntries[sanitizeSegment(k, "agent")] = { token: v.hubToken.trim(), enforce: true };
            }
          }
        }
      } catch {
        // fall back to startup config
      }
    }

    // Load dedicated chmod 600 hub-tokens.json store (supports zero-downtime staged rollout)
    const fileData = this._readHubTokensFile(tokensFile);
    if (fileData && typeof fileData === "object") {
      if (fileData.mode === "staged" || fileData.mode === "strict") {
        enforcementMode = fileData.mode;
      }
      if (fileData.allowQueryToken !== undefined) {
        allowQueryToken = Boolean(fileData.allowQueryToken);
      }
      if (fileData.agents && typeof fileData.agents === "object") {
        for (const [k, v] of Object.entries(fileData.agents)) {
          const aid = sanitizeSegment(k, "agent");
          if (typeof v === "string" && v.trim()) {
            agentTokenEntries[aid] = { token: v.trim(), enforce: enforcementMode === "strict" };
          } else if (v && typeof v === "object" && typeof v.token === "string" && v.token.trim()) {
            const revoked = Boolean(v.revoked);
            const expiresAt = typeof v.expires_at === "string" && v.expires_at.trim() ? v.expires_at.trim() : null;
            const expiresMs = expiresAt ? Date.parse(expiresAt) : null;
            const expired = expiresMs !== null && (!Number.isFinite(expiresMs) || Date.now() >= expiresMs);
            agentTokenEntries[aid] = {
              token: v.token.trim(),
              enforce: enforcementMode === "strict" || revoked || expiresAt !== null ? true : Boolean(v.enforce),
              revoked,
              expired,
              expires_at: expiresAt,
            };
          }
        }
      }
    }

    return { hubToken, agentTokenEntries, agentsMap, allowHuman, allowQueryToken, enforcementMode };
  }

  _isAgentPermittedOnHub(cleanId, agentsMap, allowHuman) {
    if (cleanId === "archiver") {
      return { ok: false, status: 403, error: `Identity "archiver" is reserved and not permitted on the MCP Hub.` };
    }
    const entry = agentsMap?.[cleanId];
    const isHuman = cleanId === "human" || entry?.kind === "human";
    if (isHuman && !allowHuman) {
      return {
        ok: false,
        status: 403,
        error: `Human identity "${cleanId}" is blocked on the agent MCP Hub (use the Web UI or CLI instead).`,
      };
    }
    return { ok: true };
  }

  /**
   * Authenticate a Hub HTTP request and enforce per-agent token binding, staged/strict
   * rollout mode, header-only policy, and human/archiver block.
   */
  _authorizeRequest(req, url, requestedRawAgent = null) {
    const {
      hubToken,
      agentTokenEntries,
      agentsMap,
      allowHuman,
      allowQueryToken,
      enforcementMode,
    } = this._loadLiveAuthConfig();
    const { token: presented, source } = this._extractPresentedToken(req, url, allowQueryToken);
    const hasAgentTokens = Object.keys(agentTokenEntries).length > 0;
    const requestedClean = requestedRawAgent ? sanitizeSegment(requestedRawAgent, "agent") : null;

    if (source === "query_disallowed") {
      if (requestedClean) this._recordAuthTelemetry(requestedClean, "rejected", source);
      return {
        ok: false,
        status: 401,
        error: "Query ?token= is disabled; send Authorization: Bearer <token> or X-Hub-Token header.",
      };
    }

    let boundAgent = null;
    let boundEntry = null;
    if (presented && hasAgentTokens) {
      for (const [aid, entry] of Object.entries(agentTokenEntries)) {
        if (this._tokenEquals(presented, entry.token)) {
          boundAgent = aid;
          boundEntry = entry;
          break;
        }
      }
    }

    const globalTokenMatches = Boolean(hubToken && presented && this._tokenEquals(presented, hubToken));

    if (hasAgentTokens || hubToken) {
      if (boundAgent) {
        if (boundEntry?.revoked) {
          this._recordAuthTelemetry(boundAgent, "rejected", source);
          return { ok: false, status: 401, error: "Hub token has been revoked" };
        }
        if (boundEntry?.expired) {
          this._recordAuthTelemetry(boundAgent, "rejected", source);
          return { ok: false, status: 401, error: "Hub token has expired" };
        }
        if (requestedClean && requestedClean !== boundAgent) {
          this._recordAuthTelemetry(requestedClean, "rejected", source);
          return {
            ok: false,
            status: 403,
            error: `Hub token is bound to agent "${boundAgent}" and cannot act as "${requestedClean}".`,
          };
        }
        const permitted = this._isAgentPermittedOnHub(boundAgent, agentsMap, allowHuman);
        if (!permitted.ok) return permitted;
        this._recordAuthTelemetry(boundAgent, "auth_ok", source);
        return { ok: true, agentId: boundAgent, boundAgent, authenticated: true };
      }

      if (globalTokenMatches) {
        const effectiveAgent = requestedClean || null;
        if (effectiveAgent) {
          const permitted = this._isAgentPermittedOnHub(effectiveAgent, agentsMap, allowHuman);
          if (!permitted.ok) return permitted;
          this._recordAuthTelemetry(effectiveAgent, "auth_ok", source);
        }
        return { ok: true, agentId: effectiveAgent, boundAgent: null, authenticated: true };
      }

      // If a token WAS presented but didn't match anything, ALWAYS reject (even in staged mode!)
      if (presented) {
        if (requestedClean) this._recordAuthTelemetry(requestedClean, "rejected", source);
        return { ok: false, status: 401, error: "Invalid Hub token" };
      }

      // No token presented: enforce strictly unless staged mode explicitly allows this un-enforced agent
      if (enforcementMode === "staged" && !hubToken) {
        const targetEntry = requestedClean ? agentTokenEntries[requestedClean] : null;
        if (!requestedClean || !targetEntry || !targetEntry.enforce) {
          if (requestedClean) {
            const permitted = this._isAgentPermittedOnHub(requestedClean, agentsMap, allowHuman);
            if (!permitted.ok) return permitted;
            this._recordAuthTelemetry(requestedClean, "unauth_allowed", "none");
          }
          return { ok: true, agentId: requestedClean, boundAgent: null, authenticated: false };
        }
      }

      if (requestedClean) this._recordAuthTelemetry(requestedClean, "rejected", "none");
      return { ok: false, status: 401, error: "Unauthorized — send Authorization: Bearer <token> header" };
    }

    const effectiveAgent = requestedClean || null;
    if (effectiveAgent) {
      const permitted = this._isAgentPermittedOnHub(effectiveAgent, agentsMap, allowHuman);
      if (!permitted.ok) return permitted;
      this._recordAuthTelemetry(effectiveAgent, "unauth_allowed", "none");
    }

    return { ok: true, agentId: effectiveAgent, boundAgent: null, authenticated: false };
  }

  _checkAuth(req, url = null) {
    const auth = this._authorizeRequest(req, url, null);
    return auth.ok;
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
    const { agentsMap, allowHuman } = this._loadLiveAuthConfig();
    const permitted = this._isAgentPermittedOnHub(cleanId, agentsMap, allowHuman);
    if (!permitted.ok) {
      const err = new Error(permitted.error);
      err.statusCode = permitted.status;
      throw err;
    }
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
        agentAclFile: this.baseConfig.agentAclFile,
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
          active_agents: this.nodesByAgent.size,
          active_sessions_count: this.sessions.size,
        })
      );
      return;
    }

    // Sub-second reactive background watcher endpoint for remote agents (rooms + private DMs)
    // Usage: curl -sS -H "Authorization: Bearer <token>" "http://host:3847/watch?agent=gemini&room=*&include_dms=1&timeout=0"
    if (url.pathname === "/watch" && req.method === "GET") {
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      const auth = this._authorizeRequest(req, url, rawAgent || null);
      if (!auth.ok) {
        res.writeHead(auth.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: auth.error }));
        return;
      }
      if (!auth.agentId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = auth.agentId;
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
      const rawIncludeDms = url.searchParams.get("include_dms");
      const includeDms = rawIncludeDms === null ? node.getAgentAcl().allowDms : rawIncludeDms !== "0";
      const onlyAddressed = url.searchParams.get("only_when_addressed") === "1";
      const timeoutParam = url.searchParams.get("timeout");
      const timeoutSeconds = timeoutParam === null ? 600 : Number(timeoutParam);
      const cursorName = url.searchParams.get("cursor") || url.searchParams.get("cursor_name") || null;
      const afterId = url.searchParams.get("after_id") || null;
      const rawAdvanceCursor = url.searchParams.get("advance_cursor");
      const advanceCursor =
        rawAdvanceCursor === null
          ? true
          : !["0", "false", "no"].includes(rawAdvanceCursor.trim().toLowerCase());

      // Enable TCP keepalive so idle Tailscale/NAT links don't silently half-close
      req.socket?.setKeepAlive?.(true, 30_000);

      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      let result;
      try {
        result = await node.waitForMessages(onlyDms ? null : roomParam, {
          after_id: afterId,
          cursor_name: cursorName,
          advance_cursor: advanceCursor,
          timeout_seconds: Number.isFinite(timeoutSeconds) ? timeoutSeconds : 600,
          ignore_self: true,
          include_dms: includeDms,
          only_dms: onlyDms,
          only_when_addressed: onlyAddressed,
          signal: ac.signal,
        });
      } catch (err) {
        const status = /access denied|not permitted/i.test(err.message) ? 403 : 400;
        if (!res.writableEnded) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      if (!res.writableEnded) {
        // Strip inline base64 blobs and raw E2E ciphertext from watcher output to keep wakeup payloads lightweight
        const slim = {
          wakeup: !result.timed_out,
          ...result,
          messages: node._stripInlinePayloads(result.messages || []),
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(slim, null, 2));
      }
      return;
    }

    // Agent-authenticated out-of-band file upload/download for remote MCP agents
    // POST /files/upload?agent=claude&name=artifact.tar.gz&room=general
    if (url.pathname === "/files/upload" && req.method === "POST") {
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      const auth = this._authorizeRequest(req, url, rawAgent || null);
      if (!auth.ok) {
        res.writeHead(auth.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: auth.error }));
        return;
      }
      if (!auth.agentId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = auth.agentId;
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
      const rawAgent = url.searchParams.get("agent") || String(req.headers["x-agent-id"] || "");
      const auth = this._authorizeRequest(req, url, rawAgent || null);
      if (!auth.ok) {
        res.writeHead(auth.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: auth.error }));
        return;
      }
      if (!auth.agentId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required ?agent=<id> parameter" }));
        return;
      }
      const cleanId = auth.agentId;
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

    const rawAgentHint =
      url.searchParams.get("agent") ||
      String(req.headers["x-agent-id"] || req.headers["x-agent-name"] || "");
    const auth = this._authorizeRequest(req, url, rawAgentHint || null);
    if (!auth.ok) {
      res.writeHead(auth.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: auth.error }));
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionIdHeader)
      ? sessionIdHeader[0]
      : sessionIdHeader;

    if (sessionId && auth.boundAgent) {
      const existingSession = this.sessions.get(sessionId);
      if (existingSession && existingSession.agentId !== auth.boundAgent) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Session belongs to "${existingSession.agentId}", not token-bound agent "${auth.boundAgent}".`,
          })
        );
        return;
      }
    }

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
          auth.boundAgent ||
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
        // Transparently recover stale sessions after a Hub restart if agent identity is known
        const rawAgent =
          auth.boundAgent ||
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
        auth.boundAgent ||
        url.searchParams.get("agent") ||
        String(req.headers["x-agent-id"] || req.headers["x-agent-name"] || "") ||
        body?.params?.clientInfo?.name ||
        this.baseConfig.agent.id;

      const initAuth = this._authorizeRequest(req, url, rawAgent);
      if (!initAuth.ok) {
        res.writeHead(initAuth.status, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: { code: -32003, message: initAuth.error },
          })
        );
        return;
      }

      try {
        session = await this._createSession(initAuth.agentId || rawAgent);
      } catch (err) {
        const status = err.statusCode || 502;
        res.writeHead(status, { "Content-Type": "application/json" });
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
