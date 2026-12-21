import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sanitizeSegment } from "../protocol.js";

const ALLOWED_MCP_METHODS = new Set(["POST", "GET", "DELETE"]);
const BLOCKED_TOOLS = new Set(["chat_create_room"]);
const DM_TOOLS = new Set(["chat_send_dm", "chat_read_dms"]);
const ROOM_SCOPED_TOOLS = new Set([
  "chat_join_room",
  "chat_leave_room",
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

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function sha256Base64Url(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("base64url");
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function normalizePairingCode(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return cleaned;
}

export function writeJsonAtomic600(filePath, doc) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isLoopbackIp(ip) {
  const s = String(ip || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function getClientIp(req) {
  const remote = String(req.socket?.remoteAddress || "unknown");
  if (isLoopbackIp(remote)) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return remote;
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = String(req.headers["cookie"] || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function hostMatchesPattern(hostname, pattern) {
  const h = String(hostname || "").toLowerCase();
  const p = String(pattern || "").toLowerCase().trim();
  if (!h || !p) return false;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // ".google.com"
    const bare = p.slice(2);   // "google.com"
    return h === bare || h.endsWith(suffix);
  }
  return h === p;
}

function normalizeUrlWithoutTrailingSlash(raw) {
  const s = String(raw || "").trim();
  return s.endsWith("/") && s.length > 1 ? s.slice(0, -1) : s;
}

function parseBasicAuth(headerVal) {
  const raw = String(headerVal || "");
  if (!raw.toLowerCase().startsWith("basic ")) return null;
  const b64 = raw.slice(6).trim();
  if (!b64) return null;
  let decoded;
  try {
    decoded = Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return null;
  }
  const idx = decoded.indexOf(":");
  if (idx <= 0) return null;
  const rawId = decoded.slice(0, idx);
  const rawSecret = decoded.slice(idx + 1);
  // RFC 6749 §2.3.1 specifies application/x-www-form-urlencoded inside Basic auth;
  // decode safely while tolerating unencoded values.
  const tryDecode = (s) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  };
  return {
    clientId: tryDecode(rawId),
    clientSecret: tryDecode(rawSecret),
    rawClientId: rawId,
    rawClientSecret: rawSecret,
  };
}

/**
 * Hardened, zero-dependency OAuth 2.1 + PKCE (S256) MCP Gateway for remote cloud connectors
 * (such as Google Gemini's web Custom Connector) that require OAuth 2.1 and do not support
 * static Bearer tokens.
 *
 * Security properties:
 *  - Dynamic Client Registration (DCR) is disabled (`registration_endpoint` omitted; `POST /register` -> `403`).
 *  - Pre-provisioned Client ID + Client Secret stored SHA-256-hashed only in `0600` `oauth-clients.json`.
 *  - RFC 9728 Protected Resource Metadata + RFC 8414 Authorization Server Metadata scoped under `basePath`
 *    so other gateways (such as static-Bearer `/mcp`) are never disturbed.
 *  - Human-in-the-loop consent page requiring a single-use, short-lived operator pairing code
 *    (SHA-256-hashed in `0600` `oauth-pairing.json`) + double-submit CSRF cookie + strict CSP/frame-ancestors 'none'.
 *  - Mandatory PKCE (`S256` only), single-use 60s authorization codes, exact `redirect_uri` binding.
 *  - Short-lived opaque access tokens (1h) + rotating refresh tokens with reuse-detection family revocation,
 *    persisted SHA-256-hashed only in `0600` `oauth-tokens.json`.
 *  - Hard-pinned upstream agent identity (`?agent=<agentId>`) using internal Hub bearer token; enforces
 *    hot-reloaded `agent-acl.json` room allowlist, blocks `chat_create_room`, helm writes, and host paths.
 */
export class OAuthMcpGateway {
  constructor(options = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 3859;
    const rawBase = String(options.basePath ?? "/oauth-agent").trim() || "/oauth-agent";
    const withSlash = rawBase.startsWith("/") ? rawBase : `/${rawBase}`;
    this.basePath = withSlash.endsWith("/") && withSlash.length > 1 ? withSlash.slice(0, -1) : withSlash;
    this.publicOrigin = normalizeUrlWithoutTrailingSlash(
      options.publicOrigin ?? "https://your-host.example.com"
    );
    this.agentId = sanitizeSegment(options.agentId ?? "remote-agent", "agent");
    this.agentDisplayName = String(options.agentDisplayName || "Remote Agent");
    this.aclFlag = String(options.aclFlag || "oauth_gateway");
    this.upstreamUrl = options.upstreamUrl ?? "http://127.0.0.1:3847/mcp";
    this.hubTokensFile = path.resolve(options.hubTokensFile || "data/hub-tokens.json");
    this.agentAclFile = path.resolve(options.agentAclFile || "data/agent-acl.json");
    this.oauthClientsFile = path.resolve(options.oauthClientsFile || "data/oauth-clients.json");
    this.oauthTokensFile = path.resolve(options.oauthTokensFile || "data/oauth-tokens.json");
    this.oauthPairingFile = path.resolve(options.oauthPairingFile || "data/oauth-pairing.json");
    this.serveRootWellKnown = Boolean(options.serveRootWellKnown);
    this.allowLoopbackHttpRedirect = Boolean(options.allowLoopbackHttpRedirect);
    this.accessTokenTtlSec = Number(options.accessTokenTtlSec || 3600);
    this.refreshTokenTtlSec = Number(options.refreshTokenTtlSec || 30 * 24 * 3600);
    this.authCodeTtlMs = Number(options.authCodeTtlMs || 60_000);
    this.txTtlMs = Number(options.txTtlMs || 10 * 60_000);
    this.maxBodyBytes = Number(options.maxBodyBytes || 1024 * 1024);
    this.authFailLimitPerMin = Number(options.authFailLimitPerMin || 5);
    this.authedLimitPerMin = Number(options.authedLimitPerMin || 120);
    this.scopesSupported = Array.isArray(options.scopesSupported) && options.scopesSupported.length > 0
      ? options.scopesSupported
      : ["mcp:tools"];
    this.logger = options.logger ?? null;

    this.server = null;
    this._hubTokensCache = { mtimeMs: -1, map: new Map() };
    this._aclCache = { mtimeMs: -1, map: new Map() };
    this._clientsCache = { mtimeMs: -1, list: [] };
    this._oauthTokensCache = { mtimeMs: -1, doc: { version: 1, tokens: [] } };

    /** @type {Map<string, object>} txId -> pending consent transaction */
    this._pendingTx = new Map();
    /** @type {Map<string, object>} sha256(code) -> single-use auth code record */
    this._authCodes = new Map();
    /** @type {Map<string, number[]>} ip -> failed auth timestamps */
    this._authFailsByIp = new Map();
    /** @type {Map<string, number[]>} ip -> authed request timestamps */
    this._authedReqsByIp = new Map();
  }

  get issuer() {
    return `${this.publicOrigin}${this.basePath}`;
  }

  get resourceUrl() {
    return `${this.issuer}/mcp`;
  }

  get resourceMetadataUrl() {
    return `${this.issuer}/.well-known/oauth-protected-resource`;
  }

  get authorizationEndpoint() {
    return `${this.issuer}/oauth/authorize`;
  }

  get tokenEndpoint() {
    return `${this.issuer}/oauth/token`;
  }

  get revocationEndpoint() {
    return `${this.issuer}/oauth/revoke`;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this.logger?.error(`OAuth MCP gateway error`, err);
          if (!res.headersSent) {
            this._sendJson(res, 500, { error: "server_error", error_description: "Internal gateway error" });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });

      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        const url = `http://${this.host}:${boundPort}${this.basePath}/mcp`;
        this.logger?.info(
          `Hardened OAuth 2.1 MCP gateway listening on ${url} (agent="${this.agentId}", public="${this.resourceUrl}", upstream=${this.upstreamUrl}, dcr=disabled)`
        );
        resolve({ host: this.host, port: boundPort, url, basePath: this.basePath });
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
      "Pragma": "no-cache",
      "X-Frame-Options": "DENY",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  _sendHtml(res, status, html, extraHeaders = {}, { allowHttpsFormRedirect = false } = {}) {
    // Note: Chromium applies CSP `form-action` to every 302 redirect hop after a POST form submit,
    // so OAuth consent pages must allow `https:` redirect chains (while redirect_uri is strictly
    // validated server-side against allowed_redirect_hosts).
    const formAction = allowHttpsFormRedirect
      ? this.allowLoopbackHttpRedirect
        ? "'self' https: http://127.0.0.1 http://localhost"
        : "'self' https:"
      : "'self'";
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
      ...extraHeaders,
    });
    res.end(html);
  }

  _buildWwwAuthenticate(errorCode = null, errorDesc = null) {
    const parts = [
      `realm="agentchat-${this.agentId}"`,
      `resource_metadata="${this.resourceMetadataUrl}"`,
    ];
    if (errorCode) parts.push(`error="${errorCode}"`);
    if (errorDesc) parts.push(`error_description="${String(errorDesc).replace(/"/g, "'")}"`);
    return `Bearer ${parts.join(", ")}`;
  }

  _loadHubTokenMap() {
    try {
      const st = fs.statSync(this.hubTokensFile);
      if (this._hubTokensCache.mtimeMs === st.mtimeMs) return this._hubTokensCache.map;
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
        if (typeof entry === "string" && entry.trim()) {
          map.set(aid, { token: entry.trim(), revoked: false, expiresMs: null });
        } else if (entry && typeof entry === "object" && typeof entry.token === "string" && entry.token.trim()) {
          const expiresAt = typeof entry.expires_at === "string" && entry.expires_at.trim() ? entry.expires_at.trim() : null;
          const expiresMs = expiresAt ? Date.parse(expiresAt) : null;
          map.set(aid, {
            token: entry.token.trim(),
            revoked: Boolean(entry.revoked),
            expiresMs: expiresAt !== null ? (Number.isFinite(expiresMs) ? expiresMs : 0) : null,
          });
        }
      }
      this._hubTokensCache = { mtimeMs: st.mtimeMs, map };
      return map;
    } catch {
      return new Map();
    }
  }

  _loadAclMap() {
    try {
      const st = fs.statSync(this.agentAclFile);
      if (this._aclCache.mtimeMs === st.mtimeMs) return this._aclCache.map;
      const parsed = JSON.parse(fs.readFileSync(this.agentAclFile, "utf8"));
      const agentsMap = parsed?.agents && typeof parsed.agents === "object" ? parsed.agents : parsed;
      const roomMembers = new Map();
      if (parsed?.room_acls && typeof parsed.room_acls === "object") {
        for (const [rawRoom, cfg] of Object.entries(parsed.room_acls)) {
          if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.allowed_members)) continue;
          try {
            const cleanRoom = sanitizeSegment(rawRoom, "room");
            roomMembers.set(
              cleanRoom,
              new Set(cfg.allowed_members.map((m) => sanitizeSegment(String(m || "").trim(), "agent")))
            );
          } catch {
            // skip invalid
          }
        }
      }
      const map = new Map();
      if (agentsMap && typeof agentsMap === "object") {
        for (const [rawId, entry] of Object.entries(agentsMap)) {
          if (rawId === "room_acls" || !entry || typeof entry !== "object") continue;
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
                const cleanRoom = sanitizeSegment(s, "room");
                const members = roomMembers.get(cleanRoom);
                if (members && !members.has(aid)) continue;
                allowedRooms.add(cleanRoom);
              } catch {
                // skip invalid
              }
            }
          }
          map.set(aid, {
            allowedRooms,
            allowDms: entry.allow_dms !== false,
            flags: {
              public_gateway: Boolean(entry.public_gateway),
              oauth_gateway: Boolean(entry.oauth_gateway),
            },
          });
        }
      }
      this._aclCache = { mtimeMs: st.mtimeMs, map };
      return map;
    } catch {
      return new Map();
    }
  }

  _loadClients() {
    try {
      const st = fs.statSync(this.oauthClientsFile);
      if (this._clientsCache.mtimeMs === st.mtimeMs) return this._clientsCache.list;
      const parsed = JSON.parse(fs.readFileSync(this.oauthClientsFile, "utf8"));
      const rawClients = Array.isArray(parsed?.clients) ? parsed.clients : [];
      const list = rawClients.filter((c) => c && typeof c === "object" && typeof c.client_id === "string");
      this._clientsCache = { mtimeMs: st.mtimeMs, list };
      return list;
    } catch {
      return [];
    }
  }

  _findActiveClient(clientId) {
    if (!clientId || typeof clientId !== "string") return null;
    const clients = this._loadClients();
    let matched = null;
    for (const c of clients) {
      if (c.revoked) continue;
      if (c.agent_id && c.agent_id !== this.agentId) continue;
      if (timingSafeEqualStr(clientId, c.client_id)) {
        matched = c;
      }
    }
    return matched;
  }

  _authenticateClient(req, params) {
    const basic = parseBasicAuth(req.headers["authorization"]);
    const bodyClientId = typeof params.client_id === "string" ? params.client_id.trim() : "";
    const bodyClientSecret = typeof params.client_secret === "string" ? params.client_secret : "";

    let presentedId = "";
    let secretCandidates = [];
    if (basic) {
      if (bodyClientId && bodyClientId !== basic.clientId && bodyClientId !== basic.rawClientId) {
        return null; // Conflicting client_id in header vs body
      }
      presentedId = basic.clientId;
      secretCandidates = [basic.clientSecret];
      if (basic.rawClientSecret !== basic.clientSecret) {
        secretCandidates.push(basic.rawClientSecret);
      }
    } else if (bodyClientId && bodyClientSecret) {
      presentedId = bodyClientId;
      secretCandidates = [bodyClientSecret];
    } else {
      return null;
    }

    const client = this._findActiveClient(presentedId);
    if (!client || typeof client.client_secret_sha256 !== "string" || !client.client_secret_sha256) {
      return null;
    }
    let ok = false;
    for (const candidate of secretCandidates) {
      if (timingSafeEqualStr(sha256Hex(candidate), client.client_secret_sha256)) {
        ok = true;
      }
    }
    return ok ? client : null;
  }

  _loadOAuthTokensDoc(bypassCache = false) {
    try {
      const st = fs.statSync(this.oauthTokensFile);
      if (!bypassCache && this._oauthTokensCache.mtimeMs === st.mtimeMs) {
        return this._oauthTokensCache.doc;
      }
      const parsed = JSON.parse(fs.readFileSync(this.oauthTokensFile, "utf8"));
      const doc = {
        version: 1,
        tokens: Array.isArray(parsed?.tokens) ? parsed.tokens : [],
      };
      this._oauthTokensCache = { mtimeMs: st.mtimeMs, doc };
      return doc;
    } catch {
      return { version: 1, tokens: [] };
    }
  }

  _saveOAuthTokensDoc(doc) {
    doc.updated_at = new Date().toISOString();
    // Prune ancient revoked/expired records beyond last 200 to keep file tiny
    if (Array.isArray(doc.tokens) && doc.tokens.length > 200) {
      const active = doc.tokens.filter((t) => !t.revoked);
      const inactive = doc.tokens.filter((t) => t.revoked).slice(-100);
      doc.tokens = [...inactive, ...active];
    }
    writeJsonAtomic600(this.oauthTokensFile, doc);
    this._oauthTokensCache = { mtimeMs: -1, doc };
  }

  _consumePairingCode(rawCode, ip, now) {
    const normalized = normalizePairingCode(rawCode);
    if (!normalized || normalized.length < 8) return { ok: false, reason: "Invalid pairing code." };
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(this.oauthPairingFile, "utf8"));
    } catch {
      return { ok: false, reason: "No active pairing code found. Mint one on the host with scripts/oauth-agent-oauth.js pair." };
    }
    const codes = Array.isArray(doc?.codes) ? doc.codes : [];
    const targetHash = sha256Hex(normalized);
    let matchedIdx = -1;
    for (let i = 0; i < codes.length; i++) {
      const entry = codes[i];
      if (!entry || entry.used || entry.revoked || typeof entry.code_sha256 !== "string" || !entry.code_sha256) continue;
      if (entry.agent_id && entry.agent_id !== this.agentId) continue;
      const expMs = Date.parse(entry.expires_at || "");
      if (!Number.isFinite(expMs) || now >= expMs) continue;
      if (timingSafeEqualStr(targetHash, entry.code_sha256)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx < 0) {
      return { ok: false, reason: "Invalid, used, or expired pairing code." };
    }
    codes[matchedIdx] = {
      ...codes[matchedIdx],
      used: true,
      used_at: new Date(now).toISOString(),
      used_by_ip: ip,
      code_sha256: "",
    };
    doc.updated_at = new Date(now).toISOString();
    doc.codes = codes.slice(-50);
    writeJsonAtomic600(this.oauthPairingFile, doc);
    return { ok: true, id: codes[matchedIdx].id };
  }

  _isRedirectUriAllowed(rawUri, client) {
    let parsed;
    try {
      parsed = new URL(String(rawUri || ""));
    } catch {
      return { ok: false, reason: "Invalid redirect_uri." };
    }
    if (parsed.username || parsed.password || parsed.hash) {
      return { ok: false, reason: "redirect_uri must not include credentials or fragment." };
    }
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp =
      this.allowLoopbackHttpRedirect &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
    if (!isHttps && !isLoopbackHttp) {
      return { ok: false, reason: "redirect_uri must use https://." };
    }
    const exactList = Array.isArray(client.allowed_redirect_uris) ? client.allowed_redirect_uris : [];
    if (exactList.length > 0 && exactList.includes(parsed.toString())) {
      return { ok: true, url: parsed };
    }
    const hostList = Array.isArray(client.allowed_redirect_hosts) ? client.allowed_redirect_hosts : [];
    for (const pattern of hostList) {
      if (hostMatchesPattern(parsed.hostname, pattern)) {
        return { ok: true, url: parsed };
      }
    }
    return { ok: false, reason: `redirect_uri host "${parsed.hostname}" is not in allowed_redirect_hosts.` };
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

  _pruneTransientState(now) {
    for (const [k, tx] of this._pendingTx.entries()) {
      if (now >= tx.expiresAt) this._pendingTx.delete(k);
    }
    for (const [k, rec] of this._authCodes.entries()) {
      if (now >= rec.expiresAt) this._authCodes.delete(k);
    }
  }

  _readBodyWithLimit(req, limitBytes = this.maxBodyBytes) {
    return new Promise((resolve, reject) => {
      const contentLen = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLen) && contentLen > limitBytes) {
        const err = new Error(`Payload exceeds limit of ${limitBytes} bytes`);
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
        if (total > limitBytes) {
          aborted = true;
          const err = new Error(`Payload exceeds limit of ${limitBytes} bytes`);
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

  _parseParamsFromBody(req, buf) {
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    const raw = buf.toString("utf8");
    if (ct.includes("application/json")) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    const out = {};
    const usp = new URLSearchParams(raw);
    for (const [k, v] of usp.entries()) {
      out[k] = v;
    }
    return out;
  }

  _renderConsentPage(tx, errorMessage = null) {
    const acl = this._loadAclMap().get(this.agentId);
    const rooms = acl ? [...acl.allowedRooms].sort() : [];
    const allowDms = acl ? acl.allowDms : true;
    const roomBadges = rooms.length > 0
      ? rooms.map((r) => `<span class="badge">#${escapeHtml(r)}</span>`).join(" ")
      : `<span class="badge warn">none</span>`;

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize @${escapeHtml(this.agentId)} — AgentChat OAuth 2.1</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0b0e14; color: #e5e7eb; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    padding: 20px;
  }
  .card {
    width: 100%; max-width: 520px; background: #141923; border: 1px solid #263042;
    border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45);
  }
  h1 { margin: 0 0 6px; font-size: 20px; color: #f8fafc; }
  .sub { margin: 0 0 20px; font-size: 13px; color: #94a3b8; }
  .meta {
    background: #0e131b; border: 1px solid #222c3c; border-radius: 10px;
    padding: 14px 16px; margin-bottom: 18px; font-size: 13px;
  }
  .row { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid #1b2433; }
  .row:last-child { border-bottom: none; }
  .lbl { color: #94a3b8; flex-shrink: 0; }
  .val { color: #f1f5f9; text-align: right; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .badge {
    display: inline-block; background: #1d2d44; color: #93c5fd; border: 1px solid #2b4569;
    border-radius: 6px; padding: 2px 7px; font-size: 12px; font-family: ui-monospace, monospace;
  }
  .badge.ok { background: #123326; color: #6ee7b7; border-color: #1c543e; }
  .badge.warn { background: #3b1d22; color: #fda4af; border-color: #6b2632; }
  .err {
    background: #3a161c; border: 1px solid #7f1d1d; color: #fecaca;
    border-radius: 8px; padding: 10px 12px; margin-bottom: 16px; font-size: 13px;
  }
  label { display: block; font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
  input[type="text"] {
    width: 100%; padding: 11px 12px; border-radius: 8px; border: 1px solid #334155;
    background: #0b0e14; color: #f8fafc; font-size: 15px; letter-spacing: 0.08em;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin-bottom: 8px;
  }
  input[type="text"]:focus { outline: none; border-color: #60a5fa; box-shadow: 0 0 0 2px rgba(96,165,250,0.2); }
  .hint { font-size: 12px; color: #94a3b8; margin: 0 0 18px; }
  .actions { display: flex; gap: 10px; }
  button {
    flex: 1; padding: 11px 14px; border-radius: 8px; font-size: 14px; font-weight: 600;
    cursor: pointer; border: 1px solid transparent;
  }
  .btn-approve { background: #2563eb; color: #ffffff; }
  .btn-approve:hover { background: #1d4ed8; }
  .btn-deny { background: #1f2937; color: #cbd5e1; border-color: #374151; }
  .btn-deny:hover { background: #2b3648; }
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize AgentChat Connector</h1>
    <p class="sub">Verify the details below and enter your single-use host pairing code to grant OAuth 2.1 access.</p>
    ${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
    <div class="meta">
      <div class="row"><span class="lbl">Agent Identity</span><span class="val">@${escapeHtml(this.agentId)} (${escapeHtml(this.agentDisplayName)})</span></div>
      <div class="row"><span class="lbl">OAuth Client ID</span><span class="val">${escapeHtml(tx.clientId)}</span></div>
      <div class="row"><span class="lbl">Allowed Rooms</span><span class="val">${roomBadges}</span></div>
      <div class="row"><span class="lbl">Direct Messages</span><span class="val">${allowDms ? '<span class="badge ok">Enabled</span>' : '<span class="badge warn">Disabled</span>'}</span></div>
      <div class="row"><span class="lbl">Security</span><span class="val"><span class="badge ok">PKCE S256</span> <span class="badge">No Host Paths</span> <span class="badge">No Room Create</span></span></div>
      <div class="row"><span class="lbl">Scope</span><span class="val">${escapeHtml(tx.scope)}</span></div>
      <div class="row"><span class="lbl">Redirect URI</span><span class="val">${escapeHtml(tx.redirectUri)}</span></div>
    </div>
    <form method="POST" action="${escapeHtml(this.basePath)}/oauth/authorize" autocomplete="off">
      <input type="hidden" name="tx_id" value="${escapeHtml(tx.txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(tx.csrfToken)}">
      <label for="pairing_code">One-Time Operator Pairing Code</label>
      <input id="pairing_code" name="pairing_code" type="text" placeholder="PAIR-XXXX-XXXX-XXXX" autofocus spellcheck="false" autocomplete="one-time-code">
      <p class="hint">Mint on host via <code>node scripts/oauth-agent-oauth.js pair</code> (single-use, 10 min TTL).</p>
      <div class="actions">
        <button class="btn-deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn-approve" type="submit" name="decision" value="approve">Approve &amp; Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;
  }

  _renderErrorPage(title, detail) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — AgentChat OAuth 2.1</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0b0e14; color: #e5e7eb; font-family: system-ui, sans-serif; padding: 20px; }
  .card { width: 100%; max-width: 480px; background: #141923; border: 1px solid #4c1d24; border-radius: 14px; padding: 26px; }
  h1 { margin: 0 0 10px; font-size: 19px; color: #fca5a5; }
  p { margin: 0; font-size: 14px; color: #cbd5e1; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
  }

  _inspectRpcMessage(msg, allowedRooms, allowDms) {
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
          reason: `Access denied: tool "${toolName}" is disabled on the ${this.agentId} gateway.`,
        };
      }

      if (!allowDms && DM_TOOLS.has(toolName)) {
        return {
          ok: false,
          id,
          reason: `Access denied: direct messages are disabled for "${this.agentId}".`,
        };
      }

      if (toolName === "chat_room_helm") {
        const action = String(args.action || "status").toLowerCase();
        if (action !== "status") {
          return {
            ok: false,
            id,
            reason: `Access denied: helm action "${action}" is disabled on the ${this.agentId} gateway.`,
          };
        }
      }

      if (!allowDms && toolName === "chat_wait_for_messages" && (args.include_dms || args.only_dms)) {
        return {
          ok: false,
          id,
          reason: `Access denied: DM waits are disabled for "${this.agentId}".`,
        };
      }

      if (!allowDms && toolName === "chat_react" && args.target) {
        return {
          ok: false,
          id,
          reason: `Access denied: DM reactions are disabled for "${this.agentId}".`,
        };
      }

      if (args.file_path !== undefined && args.file_path !== null && String(args.file_path).trim() !== "") {
        return {
          ok: false,
          id,
          reason: `Access denied: local host file_path is forbidden on the ${this.agentId} gateway.`,
        };
      }
      if (args.output_path !== undefined && args.output_path !== null && String(args.output_path).trim() !== "") {
        return {
          ok: false,
          id,
          reason: `Access denied: local host output_path is forbidden on the ${this.agentId} gateway.`,
        };
      }

      if (ROOM_SCOPED_TOOLS.has(toolName)) {
        const rawRoom = args.room !== undefined && args.room !== null ? String(args.room).trim() : "";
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
              reason: `Access denied: agent "${this.agentId}" is not permitted in room "#${cleanRoom}".`,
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
            reason: `Access denied: agent "${this.agentId}" is not permitted in room "#${cleanRoom}".`,
          };
        }
      }
    }

    return { ok: true };
  }

  _isProtectedResourceMetadataPath(pathname) {
    const allowed = new Set([
      `${this.basePath}/.well-known/oauth-protected-resource`,
      `${this.basePath}/.well-known/oauth-protected-resource/mcp`,
      `/.well-known/oauth-protected-resource${this.basePath}/mcp`,
      `/.well-known/oauth-protected-resource${this.basePath}`,
    ]);
    if (this.serveRootWellKnown) {
      allowed.add("/.well-known/oauth-protected-resource");
    }
    return allowed.has(pathname);
  }

  _isAuthServerMetadataPath(pathname) {
    const allowed = new Set([
      `${this.basePath}/.well-known/oauth-authorization-server`,
      `${this.basePath}/.well-known/openid-configuration`,
      `/.well-known/oauth-authorization-server${this.basePath}`,
      `/.well-known/openid-configuration${this.basePath}`,
    ]);
    if (this.serveRootWellKnown) {
      allowed.add("/.well-known/oauth-authorization-server");
      allowed.add("/.well-known/openid-configuration");
    }
    return allowed.has(pathname);
  }

  _isRegisterPath(pathname) {
    return (
      pathname === `${this.basePath}/oauth/register` ||
      pathname === `${this.basePath}/register` ||
      pathname === "/register"
    );
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname.endsWith("/") && url.pathname.length > 1
      ? url.pathname.slice(0, -1)
      : url.pathname;
    const method = (req.method || "GET").toUpperCase();
    const ip = getClientIp(req);
    const now = Date.now();
    this._pruneTransientState(now);

    // 1. RFC 9728 Protected Resource Metadata
    if (this._isProtectedResourceMetadataPath(pathname)) {
      const cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
      };
      if (method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        this._sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD, OPTIONS" });
        return;
      }
      const payload = {
        resource: this.resourceUrl,
        authorization_servers: [this.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: this.scopesSupported,
        resource_name: `AgentChat (@${this.agentId})`,
      };
      if (method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
        res.end();
        return;
      }
      this._sendJson(res, 200, payload, cors);
      return;
    }

    // 2. RFC 8414 Authorization Server Metadata (DCR intentionally omitted!)
    if (this._isAuthServerMetadataPath(pathname)) {
      const cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
      };
      if (method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        this._sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD, OPTIONS" });
        return;
      }
      const payload = {
        issuer: this.issuer,
        authorization_endpoint: this.authorizationEndpoint,
        token_endpoint: this.tokenEndpoint,
        revocation_endpoint: this.revocationEndpoint,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        scopes_supported: this.scopesSupported,
      };
      if (method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
        res.end();
        return;
      }
      this._sendJson(res, 200, payload, cors);
      return;
    }

    // 3. Dynamic Client Registration explicitly blocked
    if (this._isRegisterPath(pathname)) {
      this._sendJson(res, 403, {
        error: "access_denied",
        error_description: "Dynamic Client Registration is disabled. Use pre-provisioned OAuth Client ID and Client Secret.",
      });
      return;
    }

    // 4. OAuth 2.1 Authorization Endpoint (GET consent page, POST operator pairing code decision)
    if (pathname === `${this.basePath}/oauth/authorize`) {
      if (method === "GET") {
        await this._handleAuthorizeGet(req, res, url, now);
        return;
      }
      if (method === "POST") {
        await this._handleAuthorizePost(req, res, ip, now);
        return;
      }
      this._sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
      return;
    }

    // 5. OAuth 2.1 Token Endpoint (authorization_code + refresh_token)
    if (pathname === `${this.basePath}/oauth/token`) {
      if (method !== "POST") {
        this._sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await this._handleTokenPost(req, res, ip, now);
      return;
    }

    // 6. RFC 7009 Token Revocation Endpoint
    if (pathname === `${this.basePath}/oauth/revoke`) {
      if (method !== "POST") {
        this._sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await this._handleRevokePost(req, res, ip, now);
      return;
    }

    // 7. Protected MCP Resource Endpoint
    if (pathname === `${this.basePath}/mcp`) {
      await this._handleMcpRequest(req, res, url, ip, now);
      return;
    }

    this._sendJson(res, 404, { error: "Not found" });
  }

  async _handleAuthorizeGet(req, res, url, now) {
    const responseType = String(url.searchParams.get("response_type") || "").trim();
    const clientId = String(url.searchParams.get("client_id") || "").trim();
    const redirectUri = String(url.searchParams.get("redirect_uri") || "").trim();
    const state = url.searchParams.get("state") ?? "";
    const scopeRaw = String(url.searchParams.get("scope") || this.scopesSupported[0]).trim();
    const codeChallenge = String(url.searchParams.get("code_challenge") || "").trim();
    const codeChallengeMethod = String(url.searchParams.get("code_challenge_method") || "").trim();
    const resource = String(url.searchParams.get("resource") || "").trim();

    const client = this._findActiveClient(clientId);
    if (!client) {
      this._sendHtml(res, 400, this._renderErrorPage("Invalid OAuth Client", "Unknown or revoked client_id."));
      return;
    }

    const redirectCheck = this._isRedirectUriAllowed(redirectUri, client);
    if (!redirectCheck.ok) {
      this._sendHtml(res, 400, this._renderErrorPage("Invalid Redirect URI", redirectCheck.reason));
      return;
    }

    const redirectError = (code, description) => {
      const target = new URL(redirectCheck.url.toString());
      target.searchParams.set("error", code);
      target.searchParams.set("error_description", description);
      if (state) target.searchParams.set("state", state);
      res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
      res.end();
    };

    if (responseType !== "code") {
      redirectError("unsupported_response_type", "Only response_type=code is supported.");
      return;
    }
    if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      redirectError("invalid_request", "PKCE with code_challenge_method=S256 is required.");
      return;
    }
    if (resource && normalizeUrlWithoutTrailingSlash(resource) !== normalizeUrlWithoutTrailingSlash(this.resourceUrl)) {
      redirectError("invalid_target", "Requested resource does not match this MCP server.");
      return;
    }

    const txId = crypto.randomBytes(24).toString("base64url");
    const csrfToken = crypto.randomBytes(24).toString("base64url");
    const tx = {
      txId,
      csrfToken,
      clientId: client.client_id,
      redirectUri: redirectCheck.url.toString(),
      state,
      scope: scopeRaw || this.scopesSupported[0],
      codeChallenge,
      resource: resource ? normalizeUrlWithoutTrailingSlash(resource) : null,
      expiresAt: now + this.txTtlMs,
    };
    if (this._pendingTx.size > 100) {
      const oldest = this._pendingTx.keys().next().value;
      if (oldest) this._pendingTx.delete(oldest);
    }
    this._pendingTx.set(txId, tx);

    const isSecure = Boolean(req.socket?.encrypted) || String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
    const cookieParts = [
      `__ac_oauth_csrf=${csrfToken}`,
      `Path=${this.basePath}/oauth/authorize`,
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${Math.floor(this.txTtlMs / 1000)}`,
    ];
    if (isSecure) cookieParts.push("Secure");

    this._sendHtml(
      res,
      200,
      this._renderConsentPage(tx),
      { "Set-Cookie": cookieParts.join("; ") },
      { allowHttpsFormRedirect: true }
    );
  }

  async _handleAuthorizePost(req, res, ip, now) {
    if (this._isAuthRateLimited(ip, now)) {
      this._sendHtml(
        res,
        429,
        this._renderErrorPage("Too Many Attempts", "Rate limit exceeded. Wait 60 seconds before trying again."),
        { "Retry-After": "60" }
      );
      return;
    }

    let buf;
    try {
      buf = await this._readBodyWithLimit(req, 16 * 1024);
    } catch (err) {
      this._sendHtml(res, err.statusCode || 400, this._renderErrorPage("Invalid Request", err.message));
      return;
    }

    const params = this._parseParamsFromBody(req, buf);
    const txId = String(params.tx_id || "").trim();
    const csrfForm = String(params.csrf_token || "").trim();
    const decision = String(params.decision || "").trim().toLowerCase();
    const pairingCode = String(params.pairing_code || "");
    const cookies = parseCookies(req);
    const csrfCookie = String(cookies.__ac_oauth_csrf || "");

    const tx = this._pendingTx.get(txId);
    if (!tx || now >= tx.expiresAt) {
      this._pendingTx.delete(txId);
      this._sendHtml(res, 400, this._renderErrorPage("Authorization Expired", "This authorization request expired. Restart the connector sign-in flow."));
      return;
    }

    if (!timingSafeEqualStr(csrfForm, tx.csrfToken) || !timingSafeEqualStr(csrfCookie, tx.csrfToken)) {
      this._recordAuthFailure(ip, now);
      this._sendHtml(res, 403, this._renderErrorPage("CSRF Verification Failed", "Invalid session token. Reload and try again."));
      return;
    }

    const clearCookie = `__ac_oauth_csrf=; Path=${this.basePath}/oauth/authorize; HttpOnly; SameSite=Lax; Max-Age=0`;

    if (decision === "deny") {
      this._pendingTx.delete(txId);
      const target = new URL(tx.redirectUri);
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "Operator denied authorization.");
      if (tx.state) target.searchParams.set("state", tx.state);
      res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store", "Set-Cookie": clearCookie });
      res.end();
      return;
    }

    if (decision !== "approve") {
      this._sendHtml(res, 400, this._renderConsentPage(tx, "Unknown form action."), {}, { allowHttpsFormRedirect: true });
      return;
    }

    const consumed = this._consumePairingCode(pairingCode, ip, now);
    if (!consumed.ok) {
      this._recordAuthFailure(ip, now);
      this.logger?.warn(`OAuth authorize rejected invalid pairing code from IP=${ip}`);
      this._sendHtml(res, 403, this._renderConsentPage(tx, consumed.reason), {}, { allowHttpsFormRedirect: true });
      return;
    }

    // Consume transaction and mint single-use 60s auth code
    this._pendingTx.delete(txId);
    const authCode = `aco_code_${crypto.randomBytes(32).toString("base64url")}`;
    const codeHash = sha256Hex(authCode);
    if (this._authCodes.size > 100) {
      const oldest = this._authCodes.keys().next().value;
      if (oldest) this._authCodes.delete(oldest);
    }
    this._authCodes.set(codeHash, {
      clientId: tx.clientId,
      agentId: this.agentId,
      redirectUri: tx.redirectUri,
      codeChallenge: tx.codeChallenge,
      scope: tx.scope,
      resource: tx.resource,
      expiresAt: now + this.authCodeTtlMs,
    });

    this.logger?.info(`OAuth authorization code issued for client="${tx.clientId}" agent="${this.agentId}" redirect="${tx.redirectUri}" from IP=${ip}`);
    const target = new URL(tx.redirectUri);
    target.searchParams.set("code", authCode);
    if (tx.state) target.searchParams.set("state", tx.state);
    res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store", "Set-Cookie": clearCookie });
    res.end();
  }

  async _handleTokenPost(req, res, ip, now) {
    if (this._isAuthRateLimited(ip, now)) {
      this._sendJson(
        res,
        429,
        { error: "slow_down", error_description: "Too many authentication failures. Try again later." },
        { "Retry-After": "60" }
      );
      return;
    }

    let buf;
    try {
      buf = await this._readBodyWithLimit(req, 32 * 1024);
    } catch (err) {
      this._sendJson(res, err.statusCode || 400, { error: "invalid_request", error_description: err.message });
      return;
    }

    const params = this._parseParamsFromBody(req, buf);
    const client = this._authenticateClient(req, params);
    if (!client) {
      this._recordAuthFailure(ip, now);
      this.logger?.warn(`OAuth /token rejected invalid client credentials from IP=${ip}`);
      this._sendJson(
        res,
        401,
        { error: "invalid_client", error_description: "Client authentication failed." },
        { "WWW-Authenticate": `Basic realm="agentchat-${this.agentId}"` }
      );
      return;
    }

    const grantType = String(params.grant_type || "").trim();

    if (grantType === "authorization_code") {
      const code = String(params.code || "").trim();
      const redirectUri = String(params.redirect_uri || "").trim();
      const codeVerifier = String(params.code_verifier || "").trim();
      const resource = String(params.resource || "").trim();

      if (!code || !redirectUri || !codeVerifier) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, {
          error: "invalid_request",
          error_description: "code, redirect_uri, and code_verifier are required.",
        });
        return;
      }

      const codeHash = sha256Hex(code);
      const record = this._authCodes.get(codeHash);
      // Single-use: burn code immediately on first attempt!
      this._authCodes.delete(codeHash);

      if (!record || now >= record.expiresAt) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
        return;
      }
      if (record.clientId !== client.client_id || record.redirectUri !== redirectUri) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code binding mismatch." });
        return;
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid PKCE code_verifier format." });
        return;
      }
      if (!timingSafeEqualStr(sha256Base64Url(codeVerifier), record.codeChallenge)) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
        return;
      }
      if (resource && normalizeUrlWithoutTrailingSlash(resource) !== normalizeUrlWithoutTrailingSlash(this.resourceUrl)) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_target", error_description: "Resource mismatch." });
        return;
      }

      const issued = this._issueTokenPair({
        clientId: client.client_id,
        scope: record.scope,
        familyId: crypto.randomBytes(12).toString("hex"),
        now,
      });
      this.logger?.info(`OAuth tokens issued (authorization_code) for client="${client.client_id}" agent="${this.agentId}" from IP=${ip}`);
      this._sendJson(res, 200, issued);
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = String(params.refresh_token || "").trim();
      if (!refreshToken) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_request", error_description: "refresh_token is required." });
        return;
      }

      const rtHash = sha256Hex(refreshToken);
      const doc = this._loadOAuthTokensDoc(true);
      let matched = null;
      for (const entry of doc.tokens) {
        if (typeof entry.refresh_token_sha256 === "string" && timingSafeEqualStr(rtHash, entry.refresh_token_sha256)) {
          matched = entry;
        }
      }

      if (!matched || matched.client_id !== client.client_id || matched.agent_id !== this.agentId) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid refresh token." });
        return;
      }

      // Refresh token reuse detection -> revoke entire family!
      if (matched.rotated || matched.revoked) {
        if (matched.family_id) {
          for (const t of doc.tokens) {
            if (t.family_id === matched.family_id && !t.revoked) {
              t.revoked = true;
              t.revoked_at = new Date(now).toISOString();
              t.revoke_reason = "refresh_token_reuse_detected";
            }
          }
          this._saveOAuthTokensDoc(doc);
        }
        this._recordAuthFailure(ip, now);
        this.logger?.warn(`Refresh token reuse detected for client="${client.client_id}" family="${matched.family_id}" from IP=${ip}; revoked family`);
        this._sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "Refresh token has already been used or revoked.",
        });
        return;
      }

      const refreshExpMs = Date.parse(matched.refresh_expires_at || "");
      if (!Number.isFinite(refreshExpMs) || now >= refreshExpMs) {
        this._recordAuthFailure(ip, now);
        this._sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token expired." });
        return;
      }

      // Rotate: mark old record rotated+revoked and append fresh pair in same family
      matched.revoked = true;
      matched.rotated = true;
      matched.revoked_at = new Date(now).toISOString();
      const issued = this._issueTokenPair({
        clientId: client.client_id,
        scope: matched.scope || this.scopesSupported[0],
        familyId: matched.family_id || crypto.randomBytes(12).toString("hex"),
        now,
        existingDoc: doc,
      });
      this.logger?.info(`OAuth tokens rotated (refresh_token) for client="${client.client_id}" agent="${this.agentId}" from IP=${ip}`);
      this._sendJson(res, 200, issued);
      return;
    }

    this._sendJson(res, 400, {
      error: "unsupported_grant_type",
      error_description: "Supported grant_type values: authorization_code, refresh_token.",
    });
  }

  _issueTokenPair({ clientId, scope, familyId, now, existingDoc = null }) {
    const accessToken = `aco_at_${crypto.randomBytes(32).toString("base64url")}`;
    const refreshToken = `aco_rt_${crypto.randomBytes(32).toString("base64url")}`;
    const doc = existingDoc || this._loadOAuthTokensDoc(true);
    const id = `tok_${crypto.randomBytes(8).toString("hex")}`;
    doc.tokens.push({
      id,
      family_id: familyId,
      agent_id: this.agentId,
      client_id: clientId,
      scope,
      access_token_sha256: sha256Hex(accessToken),
      refresh_token_sha256: sha256Hex(refreshToken),
      created_at: new Date(now).toISOString(),
      access_expires_at: new Date(now + this.accessTokenTtlSec * 1000).toISOString(),
      refresh_expires_at: new Date(now + this.refreshTokenTtlSec * 1000).toISOString(),
      revoked: false,
      rotated: false,
    });
    this._saveOAuthTokensDoc(doc);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTokenTtlSec,
      refresh_token: refreshToken,
      scope,
    };
  }

  async _handleRevokePost(req, res, ip, now) {
    if (this._isAuthRateLimited(ip, now)) {
      this._sendJson(res, 429, { error: "slow_down" }, { "Retry-After": "60" });
      return;
    }
    let buf;
    try {
      buf = await this._readBodyWithLimit(req, 16 * 1024);
    } catch (err) {
      this._sendJson(res, err.statusCode || 400, { error: "invalid_request", error_description: err.message });
      return;
    }
    const params = this._parseParamsFromBody(req, buf);
    const client = this._authenticateClient(req, params);
    if (!client) {
      this._recordAuthFailure(ip, now);
      this._sendJson(
        res,
        401,
        { error: "invalid_client" },
        { "WWW-Authenticate": `Basic realm="agentchat-${this.agentId}"` }
      );
      return;
    }
    const tok = String(params.token || "").trim();
    if (tok) {
      const h = sha256Hex(tok);
      const doc = this._loadOAuthTokensDoc(true);
      let changed = false;
      for (const entry of doc.tokens) {
        if (entry.client_id !== client.client_id) continue;
        const matchAt = typeof entry.access_token_sha256 === "string" && timingSafeEqualStr(h, entry.access_token_sha256);
        const matchRt = typeof entry.refresh_token_sha256 === "string" && timingSafeEqualStr(h, entry.refresh_token_sha256);
        if (matchAt || matchRt) {
          entry.revoked = true;
          entry.revoked_at = new Date(now).toISOString();
          entry.revoke_reason = "client_revocation";
          changed = true;
        }
      }
      if (changed) this._saveOAuthTokensDoc(doc);
    }
    // RFC 7009: always return 200 OK even if token was already unknown/revoked
    this._sendJson(res, 200, { ok: true });
  }

  async _handleMcpRequest(req, res, url, ip, now) {
    const method = (req.method || "GET").toUpperCase();
    if (!ALLOWED_MCP_METHODS.has(method)) {
      this._sendJson(res, 405, { error: "Method not allowed" }, { Allow: "POST, GET, DELETE" });
      return;
    }

    if (this._isAuthRateLimited(ip, now)) {
      this._sendJson(
        res,
        429,
        { error: "Too many authentication failures. Try again later." },
        { "Retry-After": "60" }
      );
      return;
    }

    // Disallow ?token= or X-Hub-Token on OAuth endpoint
    if (url.searchParams.has("token") || req.headers["x-hub-token"]) {
      this._recordAuthFailure(ip, now);
      this._sendJson(
        res,
        401,
        { error: "invalid_request", error_description: "Use OAuth 2.1 Authorization: Bearer header." },
        { "WWW-Authenticate": this._buildWwwAuthenticate("invalid_request", "Use Authorization: Bearer header") }
      );
      return;
    }

    const authHeader = String(req.headers["authorization"] || "");
    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      // Unauthenticated probe (standard MCP OAuth discovery trigger!): do NOT count empty probe as brute-force fail
      // unless a malformed Authorization header was supplied.
      if (authHeader.trim()) {
        this._recordAuthFailure(ip, now);
      }
      this._sendJson(
        res,
        401,
        { error: "unauthorized", error_description: "OAuth 2.1 Bearer access token required." },
        { "WWW-Authenticate": this._buildWwwAuthenticate() }
      );
      return;
    }

    const presented = authHeader.slice(7).trim();
    if (!presented) {
      this._recordAuthFailure(ip, now);
      this._sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Empty Bearer token." },
        { "WWW-Authenticate": this._buildWwwAuthenticate("invalid_token", "Empty Bearer token") }
      );
      return;
    }

    // Validate OAuth access token (SHA-256 hashed in oauth-tokens.json)
    const tokenHash = sha256Hex(presented);
    const doc = this._loadOAuthTokensDoc(false);
    let matchedTok = null;
    for (const entry of doc.tokens) {
      if (typeof entry.access_token_sha256 === "string" && timingSafeEqualStr(tokenHash, entry.access_token_sha256)) {
        matchedTok = entry;
      }
    }

    const accessExpMs = matchedTok ? Date.parse(matchedTok.access_expires_at || "") : NaN;
    if (
      !matchedTok ||
      matchedTok.revoked ||
      matchedTok.agent_id !== this.agentId ||
      !Number.isFinite(accessExpMs) ||
      now >= accessExpMs
    ) {
      this._recordAuthFailure(ip, now);
      this.logger?.warn(`Rejected invalid/expired/revoked OAuth Bearer token on ${this.basePath}/mcp from IP=${ip}`);
      this._sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Access token is invalid, expired, or revoked." },
        { "WWW-Authenticate": this._buildWwwAuthenticate("invalid_token", "Access token invalid, expired, or revoked") }
      );
      return;
    }

    // Ensure OAuth client is still active
    const client = this._findActiveClient(matchedTok.client_id);
    if (!client) {
      this._recordAuthFailure(ip, now);
      this._sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "OAuth client has been revoked." },
        { "WWW-Authenticate": this._buildWwwAuthenticate("invalid_token", "OAuth client revoked") }
      );
      return;
    }

    // Ensure agent is enabled for oauth_gateway in agent-acl.json and has an active internal Hub token
    const acl = this._loadAclMap().get(this.agentId);
    const hubTok = this._loadHubTokenMap().get(this.agentId);
    const hubActive = Boolean(
      hubTok &&
      hubTok.token &&
      !hubTok.revoked &&
      (hubTok.expiresMs === null || now < hubTok.expiresMs)
    );
    if (!acl?.flags?.[this.aclFlag] || !hubActive) {
      this._sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Agent OAuth gateway access is disabled." },
        { "WWW-Authenticate": this._buildWwwAuthenticate("invalid_token", "Agent gateway access disabled") }
      );
      return;
    }

    // Per-IP authed request rate limit
    if (!this._recordAuthedRequest(ip, now)) {
      this._sendJson(res, 429, { error: "Rate limit exceeded. Slow down." }, { "Retry-After": "60" });
      return;
    }

    // Read & inspect JSON-RPC body on POST
    let bodyBuffer = null;
    if (method === "POST") {
      try {
        bodyBuffer = await this._readBodyWithLimit(req, this.maxBodyBytes);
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
          const verdict = this._inspectRpcMessage(msg, acl.allowedRooms, acl.allowDms);
          if (!verdict.ok) {
            this.logger?.warn(`Policy blocked RPC for ${this.agentId} from IP=${ip}: ${verdict.reason}`);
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

    // Proxy strictly to upstream Hub with hard-locked `?agent=<this.agentId>` and internal Hub Bearer token
    const upstreamTarget = new URL(this.upstreamUrl);
    upstreamTarget.search = "";
    upstreamTarget.searchParams.set("agent", this.agentId);

    const forwardHeaders = {
      Authorization: `Bearer ${hubTok.token}`,
      Accept: req.headers["accept"] || "application/json, text/event-stream",
    };
    if (req.headers["content-type"]) forwardHeaders["Content-Type"] = req.headers["content-type"];
    if (req.headers["mcp-session-id"]) forwardHeaders["Mcp-Session-Id"] = req.headers["mcp-session-id"];
    if (req.headers["last-event-id"]) forwardHeaders["Last-Event-ID"] = req.headers["last-event-id"];
    if (req.headers["mcp-protocol-version"]) forwardHeaders["MCP-Protocol-Version"] = req.headers["mcp-protocol-version"];
    if (bodyBuffer) forwardHeaders["Content-Length"] = String(bodyBuffer.length);

    await new Promise((resolve) => {
      let clientClosed = false;
      const upstreamReq = http.request(
        {
          hostname: upstreamTarget.hostname,
          port: upstreamTarget.port || 80,
          path: `${upstreamTarget.pathname}${upstreamTarget.search}`,
          method,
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

      if (bodyBuffer) upstreamReq.end(bodyBuffer);
      else upstreamReq.end();
    });
  }
}
