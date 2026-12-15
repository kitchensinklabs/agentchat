import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSegment } from "../protocol.js";

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const DUMMY_SALT = Buffer.from("agentchat-dummy-timing-salt-v1!!", "utf8");
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SESSION_IDLE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const SESSION_TOUCH_PERSIST_MS = 5 * 60 * 1000; // throttle session disk writes
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_FAILS = 5;

export const SESSION_COOKIE_NAME = "agentchat_session";

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

export function normalizeUsername(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s)) {
    throw new Error("Username must be 1-64 chars: lowercase letters, digits, '.', '_', '-'.");
  }
  return s;
}

export function normalizeAgentId(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return "human";
  }
  const cleaned = sanitizeSegment(String(raw).trim().replace(/^@/, "").toLowerCase(), "agent");
  if (cleaned === "archiver") {
    throw new Error('Identity "archiver" is reserved for the system archiver service.');
  }
  return cleaned;
}

export function hashPassword(password) {
  const pw = String(password ?? "");
  if (pw.length < 10) {
    throw new Error("Password must be at least 10 characters long.");
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pw, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return {
    alg: "scrypt",
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString("hex"),
    hash: derived.toString("hex"),
  };
}

export function verifyPassword(password, record) {
  const pw = String(password ?? "");
  if (!record || record.alg !== "scrypt" || !record.salt || !record.hash) {
    // Burn equivalent scrypt work to keep timing uniform
    crypto.scryptSync(pw, DUMMY_SALT, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    return false;
  }
  const salt = Buffer.from(record.salt, "hex");
  const expected = Buffer.from(record.hash, "hex");
  const actual = crypto.scryptSync(pw, salt, expected.length, {
    N: record.N || SCRYPT_N,
    r: record.r || SCRYPT_R,
    p: record.p || SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(raw) {
  const cleaned = String(raw || "").toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 TOTP secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function computeTotpCode(secretBase32, stepCounter) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  const hi = Math.floor(stepCounter / 0x100000000);
  const lo = stepCounter >>> 0;
  msg.writeUInt32BE(hi, 0);
  msg.writeUInt32BE(lo, 4);
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

export function verifyTotpCode(secretBase32, rawCode, { nowMs = Date.now(), lastUsedStep = -1, window = 1 } = {}) {
  const code = String(rawCode || "").replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(code)) return { ok: false, step: null };
  const currentStep = Math.floor(nowMs / 30_000);
  const codeBuf = Buffer.from(code, "utf8");
  for (let delta = -window; delta <= window; delta++) {
    const candidateStep = currentStep + delta;
    if (candidateStep <= lastUsedStep) continue; // Strict replay protection
    const expected = computeTotpCode(secretBase32, candidateStep);
    if (crypto.timingSafeEqual(codeBuf, Buffer.from(expected, "utf8"))) {
      return { ok: true, step: candidateStep };
    }
  }
  return { ok: false, step: null };
}

export function buildOtpauthUri({ issuer = "AgentChat", username, secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(username)}`;
  const q = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${q.toString()}`;
}

export function generateRecoveryCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(6).toString("hex").toUpperCase();
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`);
  }
  return codes;
}

function normalizeRecoveryCode(raw) {
  return String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
}

function hashRecoveryCode(code) {
  const norm = normalizeRecoveryCode(code);
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(norm, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return {
    alg: "scrypt",
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString("hex"),
    hash: derived.toString("hex"),
  };
}

function verifyRecoveryCode(rawCode, hashedRecord) {
  const norm = normalizeRecoveryCode(rawCode);
  if (!norm || !hashedRecord?.salt || !hashedRecord?.hash) return false;
  const salt = Buffer.from(hashedRecord.salt, "hex");
  const expected = Buffer.from(hashedRecord.hash, "hex");
  const actual = crypto.scryptSync(norm, salt, expected.length, {
    N: hashedRecord.N || SCRYPT_N,
    r: hashedRecord.r || SCRYPT_R,
    p: hashedRecord.p || SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function parseCookies(header) {
  const map = new Map();
  if (!header || typeof header !== "string") return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map.set(k, v);
  }
  return map;
}

/**
 * Zero-dependency Web UI authentication & session manager.
 *
 * - Hot-reloads `data/web-auth.json` (chmod 600) on mtime change.
 * - Stores ONLY SHA-256 hashes of opaque 256-bit session tokens in `data/web-sessions.json` (chmod 600).
 * - Supports salted `scrypt` passwords, RFC 6238 TOTP 2FA (with per-step replay protection),
 *   scrypt-hashed one-time recovery codes, per-IP + per-username brute-force lockout,
 *   and append-only auth audit logging (`data/web-auth-audit.jsonl`).
 */
export class WebAuthManager {
  /**
   * @param {object} [options]
   * @param {string|null} [options.authFile]
   * @param {string|null} [options.sessionsFile]
   * @param {string|null} [options.auditFile]
   * @param {boolean} [options.requireAuth=false]
   * @param {number} [options.maxLoginFails=5]
   * @param {number} [options.loginFailWindowMs=900000]
   * @param {any} [options.logger]
   */
  constructor(options = {}) {
    this.authFile = options.authFile ? path.resolve(options.authFile) : null;
    this.sessionsFile = options.sessionsFile ? path.resolve(options.sessionsFile) : null;
    this.auditFile = options.auditFile ? path.resolve(options.auditFile) : null;
    this.requireAuth = Boolean(options.requireAuth);
    this.maxLoginFails = options.maxLoginFails ?? LOGIN_MAX_FAILS;
    this.loginFailWindowMs = options.loginFailWindowMs ?? LOGIN_FAIL_WINDOW_MS;
    this.logger = options.logger ?? null;

    this._authCache = { mtimeMs: -1, doc: null };
    /** @type {Map<string, any>} sessionHash -> session record */
    this._sessions = new Map();
    /** @type {Map<string, number[]>} */
    this._failsByIp = new Map();
    /** @type {Map<string, number[]>} */
    this._failsByUser = new Map();
    /** @type {Map<string, number>} username -> last accepted TOTP step (in-memory + persisted) */
    this._lastTotpStep = new Map();

    this._loadSessions();
  }

  _loadAuthDoc() {
    if (!this.authFile || !fs.existsSync(this.authFile)) {
      this._authCache = { mtimeMs: -1, doc: { version: 1, require_auth: this.requireAuth, users: {} } };
      return this._authCache.doc;
    }
    try {
      const st = fs.statSync(this.authFile);
      if (this._authCache.doc && this._authCache.mtimeMs === st.mtimeMs) {
        return this._authCache.doc;
      }
      const parsed = JSON.parse(fs.readFileSync(this.authFile, "utf8"));
      const doc = {
        version: 1,
        require_auth: Boolean(parsed?.require_auth || this.requireAuth),
        users: parsed?.users && typeof parsed.users === "object" ? parsed.users : {},
      };
      this._authCache = { mtimeMs: st.mtimeMs, doc };
      return doc;
    } catch (err) {
      this.logger?.error("Failed to read web-auth.json — failing closed", err);
      return { version: 1, require_auth: true, users: {} };
    }
  }

  _saveAuthDoc(doc) {
    if (!this.authFile) return;
    atomicWriteJson(this.authFile, doc);
    try {
      const st = fs.statSync(this.authFile);
      this._authCache = { mtimeMs: st.mtimeMs, doc };
    } catch {
      this._authCache = { mtimeMs: -1, doc };
    }
  }

  _loadSessions() {
    this._sessions.clear();
    if (!this.sessionsFile || !fs.existsSync(this.sessionsFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.sessionsFile, "utf8"));
      const now = Date.now();
      for (const [hash, sess] of Object.entries(parsed?.sessions || {})) {
        if (!sess || !sess.user) continue;
        if (sess.absolute_expires_at <= now || sess.idle_expires_at <= now) continue;
        this._sessions.set(hash, sess);
      }
    } catch {
      // Ignore corrupt session cache; users simply re-authenticate
    }
  }

  _persistSessions() {
    if (!this.sessionsFile) return;
    const now = Date.now();
    const out = {};
    for (const [hash, sess] of this._sessions.entries()) {
      if (sess.absolute_expires_at <= now || sess.idle_expires_at <= now) {
        this._sessions.delete(hash);
        continue;
      }
      out[hash] = sess;
    }
    try {
      atomicWriteJson(this.sessionsFile, { version: 1, sessions: out });
    } catch (err) {
      this.logger?.warn(`Failed to persist web sessions: ${err.message}`);
    }
  }

  audit(event, fields = {}) {
    if (!this.auditFile) return;
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true, mode: 0o700 });
      const rec = {
        ts: new Date().toISOString(),
        event,
        ...fields,
      };
      fs.appendFileSync(this.auditFile, JSON.stringify(rec) + "\n", { mode: 0o600 });
      try {
        fs.chmodSync(this.auditFile, 0o600);
      } catch {
        // ignore
      }
    } catch {
      // ignore audit write failure
    }
  }

  /**
   * Auth is enforced whenever `requireAuth` is set OR at least one user exists in `web-auth.json`.
   */
  isEnabled() {
    const doc = this._loadAuthDoc();
    if (this.requireAuth || doc.require_auth) return true;
    return Object.keys(doc.users || {}).length > 0;
  }

  hasAnyTotpUser() {
    const doc = this._loadAuthDoc();
    return Object.values(doc.users || {}).some((u) => Boolean(u?.totp?.enabled));
  }

  _pruneWindow(map, key, now) {
    if (map.size > 2000) {
      for (const [k, arr] of map.entries()) {
        const recent = arr.filter((t) => now - t < this.loginFailWindowMs);
        if (recent.length === 0) map.delete(k);
        else map.set(k, recent);
      }
    }
    const arr = map.get(key) || [];
    const recent = arr.filter((t) => now - t < this.loginFailWindowMs);
    if (recent.length === 0) map.delete(key);
    else map.set(key, recent);
    return recent;
  }

  _checkLockout(ip, username, now) {
    const ipFails = this._pruneWindow(this._failsByIp, ip, now);
    if (ipFails.length >= this.maxLoginFails) {
      const retrySec = Math.max(1, Math.ceil((this.loginFailWindowMs - (now - ipFails[0])) / 1000));
      return { locked: true, retryAfterSec: retrySec, scope: "ip" };
    }
    if (username) {
      const userFails = this._pruneWindow(this._failsByUser, username, now);
      if (userFails.length >= this.maxLoginFails) {
        const retrySec = Math.max(1, Math.ceil((this.loginFailWindowMs - (now - userFails[0])) / 1000));
        return { locked: true, retryAfterSec: retrySec, scope: "user" };
      }
    }
    return { locked: false, retryAfterSec: 0, scope: null };
  }

  _recordLoginFailure(ip, username, now) {
    const ipFails = this._pruneWindow(this._failsByIp, ip, now);
    ipFails.push(now);
    this._failsByIp.set(ip, ipFails);
    if (username) {
      const userFails = this._pruneWindow(this._failsByUser, username, now);
      userFails.push(now);
      this._failsByUser.set(username, userFails);
    }
  }

  /**
   * Authenticate username + password (+ TOTP or one-time recovery code when TOTP is enabled).
   */
  login({ username, password, totpCode = "", recoveryCode = "", ip = "unknown", userAgent = "" }) {
    const now = Date.now();
    const rawUser = String(username || "").trim().toLowerCase();
    const lock = this._checkLockout(ip, rawUser, now);
    if (lock.locked) {
      this.audit("login_locked", { username: rawUser || null, ip, scope: lock.scope, retry_after_sec: lock.retryAfterSec });
      return {
        ok: false,
        status: 429,
        retryAfterSec: lock.retryAfterSec,
        error: `Too many failed login attempts. Try again in ${lock.retryAfterSec}s.`,
      };
    }

    const doc = this._loadAuthDoc();
    const userRec = rawUser && doc.users ? doc.users[rawUser] : null;
    const pwOk = verifyPassword(password, userRec?.disabled ? null : userRec?.password);

    if (!userRec || userRec.disabled || !pwOk) {
      this._recordLoginFailure(ip, rawUser, now);
      this.audit("login_fail", { username: rawUser || null, ip, reason: "invalid_credentials" });
      return { ok: false, status: 401, error: "Invalid username or password." };
    }

    let authMethod = "local";
    if (userRec.totp?.enabled && userRec.totp?.secret) {
      const suppliedTotp = String(totpCode || "").trim();
      const suppliedRecovery = String(recoveryCode || "").trim();
      let secondFactorOk = false;

      if (suppliedTotp) {
        const lastStep = Math.max(
          Number(userRec.totp.last_used_step ?? -1),
          Number(this._lastTotpStep.get(rawUser) ?? -1)
        );
        const totpRes = verifyTotpCode(userRec.totp.secret, suppliedTotp, {
          nowMs: now,
          lastUsedStep: lastStep,
        });
        if (totpRes.ok) {
          secondFactorOk = true;
          authMethod = "local+totp";
          this._lastTotpStep.set(rawUser, totpRes.step);
          userRec.totp.last_used_step = totpRes.step;
          this._saveAuthDoc(doc);
        }
      } else if (suppliedRecovery && Array.isArray(userRec.recovery_codes)) {
        const idx = userRec.recovery_codes.findIndex((rc) => verifyRecoveryCode(suppliedRecovery, rc));
        if (idx !== -1) {
          secondFactorOk = true;
          authMethod = "recovery_code";
          userRec.recovery_codes.splice(idx, 1);
          this._saveAuthDoc(doc);
          this.audit("recovery_code_used", {
            username: rawUser,
            ip,
            remaining_recovery_codes: userRec.recovery_codes.length,
          });
        }
      } else {
        return {
          ok: false,
          status: 401,
          totpRequired: true,
          error: "2FA code required (enter 6-digit TOTP code or recovery code).",
        };
      }

      if (!secondFactorOk) {
        this._recordLoginFailure(ip, rawUser, now);
        this.audit("login_fail", { username: rawUser, ip, reason: "invalid_2fa" });
        return {
          ok: false,
          status: 401,
          totpRequired: true,
          error: "Invalid or already-used 2FA code.",
        };
      }
    }

    // Successful login: clear failure counters for this user
    this._failsByUser.delete(rawUser);

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(rawToken);
    const agentId = normalizeAgentId(userRec.agent_id || "human");
    const session = {
      user: rawUser,
      agent_id: agentId,
      auth_method: authMethod,
      session_version: Number(userRec.session_version || 1),
      created_at: now,
      last_seen_at: now,
      last_persisted_at: now,
      absolute_expires_at: now + SESSION_ABSOLUTE_TTL_MS,
      idle_expires_at: now + SESSION_IDLE_TTL_MS,
      ip,
      user_agent: String(userAgent || "").slice(0, 180),
    };
    this._sessions.set(tokenHash, session);
    this._persistSessions();

    this.audit("login_ok", { username: rawUser, agent_id: agentId, ip, auth_method: authMethod });
    return {
      ok: true,
      token: rawToken,
      session: {
        user: session.user,
        agent_id: agentId,
        auth_method: session.auth_method,
        expires_at: new Date(session.absolute_expires_at).toISOString(),
      },
    };
  }

  /**
   * Validate a raw session cookie token against active sessions AND live user `session_version`.
   */
  verifySessionToken(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    const tokenHash = sha256Hex(rawToken);
    const sess = this._sessions.get(tokenHash);
    if (!sess) return null;

    const now = Date.now();
    if (sess.absolute_expires_at <= now || sess.idle_expires_at <= now) {
      this._sessions.delete(tokenHash);
      this._persistSessions();
      return null;
    }

    const doc = this._loadAuthDoc();
    const userRec = doc.users?.[sess.user];
    if (!userRec || userRec.disabled) {
      this._sessions.delete(tokenHash);
      this._persistSessions();
      return null;
    }
    if (Number(userRec.session_version || 1) !== Number(sess.session_version || 1)) {
      this._sessions.delete(tokenHash);
      this._persistSessions();
      return null;
    }

    sess.last_seen_at = now;
    sess.idle_expires_at = Math.min(sess.absolute_expires_at, now + SESSION_IDLE_TTL_MS);
    if (now - (sess.last_persisted_at || 0) >= SESSION_TOUCH_PERSIST_MS) {
      sess.last_persisted_at = now;
      this._persistSessions();
    }
    return {
      tokenHash,
      user: sess.user,
      agent_id: normalizeAgentId(userRec.agent_id || sess.agent_id || "human"),
      auth_method: sess.auth_method,
      totp_enabled: Boolean(userRec.totp?.enabled),
      expires_at: new Date(sess.absolute_expires_at).toISOString(),
    };
  }

  /**
   * Lightweight validation for already-open SSE streams using only the stored
   * session hash (never keeps raw tokens in memory). Detects expiration,
   * logout, user disablement, password/identity changes, and CLI revocations.
   */
  isSessionHashValid(tokenHash, expectedAgentId = null) {
    if (!tokenHash) return false;
    const sess = this._sessions.get(tokenHash);
    if (!sess) return false;
    const now = Date.now();
    if (sess.absolute_expires_at <= now || sess.idle_expires_at <= now) {
      this._sessions.delete(tokenHash);
      return false;
    }
    const doc = this._loadAuthDoc();
    const userRec = doc.users?.[sess.user];
    if (!userRec || userRec.disabled) return false;
    if (Number(userRec.session_version || 1) !== Number(sess.session_version || 1)) {
      this._sessions.delete(tokenHash);
      return false;
    }
    if (expectedAgentId) {
      const liveAgentId = normalizeAgentId(userRec.agent_id || sess.agent_id || "human");
      if (liveAgentId !== expectedAgentId) return false;
    }
    return true;
  }

  logoutToken(rawToken, ip = "unknown") {
    if (!rawToken) return false;
    const tokenHash = sha256Hex(rawToken);
    const sess = this._sessions.get(tokenHash);
    if (!sess) return false;
    this._sessions.delete(tokenHash);
    this._persistSessions();
    this.audit("logout", { username: sess.user, ip });
    return true;
  }

  logoutAllForUser(username, ip = "unknown") {
    const clean = normalizeUsername(username);
    const doc = this._loadAuthDoc();
    if (doc.users?.[clean]) {
      doc.users[clean].session_version = Number(doc.users[clean].session_version || 1) + 1;
      this._saveAuthDoc(doc);
    }
    let removed = 0;
    for (const [hash, sess] of [...this._sessions.entries()]) {
      if (sess.user === clean) {
        this._sessions.delete(hash);
        removed++;
      }
    }
    this._persistSessions();
    this.audit("logout_all", { username: clean, ip, revoked_count: removed });
    return removed;
  }

  // ---- Administrative helpers (used by scripts/web-auth.js & tests) ----

  addOrUpdateUser(username, password, { overwrite = false, agentId = undefined } = {}) {
    const clean = normalizeUsername(username);
    const doc = this._loadAuthDoc();
    if (doc.users[clean] && !overwrite) {
      throw new Error(`User "${clean}" already exists. Use 'passwd ${clean}' to change password.`);
    }
    const prev = doc.users[clean];
    const resolvedAgentId =
      agentId !== undefined ? normalizeAgentId(agentId) : normalizeAgentId(prev?.agent_id || "human");
    const nextVersion = Number(prev?.session_version || 0) + 1;
    doc.users[clean] = {
      ...(prev || {}),
      agent_id: resolvedAgentId,
      password: hashPassword(password),
      session_version: nextVersion,
      disabled: false,
      created_at: prev?.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this._saveAuthDoc(doc);
    this.audit(prev ? "passwd" : "user_added", {
      username: clean,
      agent_id: resolvedAgentId,
      session_version: nextVersion,
    });
    return { username: clean, agent_id: resolvedAgentId, session_version: nextVersion };
  }

  setUserIdentity(username, agentId) {
    const clean = normalizeUsername(username);
    const cleanAgentId = normalizeAgentId(agentId);
    const doc = this._loadAuthDoc();
    const userRec = doc.users[clean];
    if (!userRec) throw new Error(`User "${clean}" not found.`);
    const prevAgentId = normalizeAgentId(userRec.agent_id || "human");
    userRec.agent_id = cleanAgentId;
    userRec.session_version = Number(userRec.session_version || 1) + 1;
    userRec.updated_at = new Date().toISOString();
    this._saveAuthDoc(doc);
    // Revoke existing sessions in-memory so open browsers re-authenticate under the new identity
    for (const [hash, sess] of [...this._sessions.entries()]) {
      if (sess.user === clean) {
        this._sessions.delete(hash);
      }
    }
    this._persistSessions();
    this.audit("identity_changed", {
      username: clean,
      previous_agent_id: prevAgentId,
      agent_id: cleanAgentId,
      session_version: userRec.session_version,
    });
    return {
      username: clean,
      previous_agent_id: prevAgentId,
      agent_id: cleanAgentId,
      session_version: userRec.session_version,
    };
  }

  enableTotp(username) {
    const clean = normalizeUsername(username);
    const doc = this._loadAuthDoc();
    const userRec = doc.users[clean];
    if (!userRec) throw new Error(`User "${clean}" not found.`);
    const secret = generateTotpSecret();
    const recoveryCodes = generateRecoveryCodes(8);
    userRec.totp = {
      enabled: true,
      secret,
      last_used_step: -1,
      enabled_at: new Date().toISOString(),
    };
    userRec.recovery_codes = recoveryCodes.map((c) => hashRecoveryCode(c));
    userRec.session_version = Number(userRec.session_version || 1) + 1;
    userRec.updated_at = new Date().toISOString();
    this._saveAuthDoc(doc);
    this.audit("totp_enabled", { username: clean, recovery_codes_minted: recoveryCodes.length });
    return {
      username: clean,
      secret,
      otpauth_uri: buildOtpauthUri({ username: clean, secret }),
      recovery_codes: recoveryCodes,
    };
  }

  disableTotp(username) {
    const clean = normalizeUsername(username);
    const doc = this._loadAuthDoc();
    const userRec = doc.users[clean];
    if (!userRec) throw new Error(`User "${clean}" not found.`);
    userRec.totp = { enabled: false };
    userRec.recovery_codes = [];
    userRec.session_version = Number(userRec.session_version || 1) + 1;
    userRec.updated_at = new Date().toISOString();
    this._saveAuthDoc(doc);
    this.audit("totp_disabled", { username: clean });
    return { username: clean, totp_enabled: false };
  }

  getTotpPairing(username) {
    const clean = normalizeUsername(username);
    const doc = this._loadAuthDoc();
    const userRec = doc.users[clean];
    if (!userRec) throw new Error(`User "${clean}" not found.`);
    if (!userRec.totp?.enabled || !userRec.totp?.secret) {
      throw new Error(`TOTP 2FA is not enabled for "${clean}". Run 'totp-enable ${clean}' first.`);
    }
    return {
      username: clean,
      secret: userRec.totp.secret,
      otpauth_uri: buildOtpauthUri({ username: clean, secret: userRec.totp.secret }),
    };
  }

  revokeSessions(username = null) {
    const doc = this._loadAuthDoc();
    const targets = username ? [normalizeUsername(username)] : Object.keys(doc.users || {});
    for (const u of targets) {
      if (doc.users[u]) {
        doc.users[u].session_version = Number(doc.users[u].session_version || 1) + 1;
      }
    }
    this._saveAuthDoc(doc);
    let removed = 0;
    for (const [hash, sess] of [...this._sessions.entries()]) {
      if (!username || sess.user === targets[0]) {
        this._sessions.delete(hash);
        removed++;
      }
    }
    this._persistSessions();
    this.audit("sessions_revoked", { targets, revoked_count: removed });
    return { targets, revoked_count: removed };
  }

  getStatus() {
    const doc = this._loadAuthDoc();
    const users = Object.entries(doc.users || {}).map(([name, u]) => ({
      username: name,
      agent_id: normalizeAgentId(u.agent_id || "human"),
      disabled: Boolean(u.disabled),
      totp_enabled: Boolean(u.totp?.enabled),
      recovery_codes_remaining: Array.isArray(u.recovery_codes) ? u.recovery_codes.length : 0,
      session_version: Number(u.session_version || 1),
      updated_at: u.updated_at || u.created_at || null,
    }));
    return {
      enabled: this.isEnabled(),
      require_auth: Boolean(this.requireAuth || doc.require_auth),
      auth_file: this.authFile,
      users,
    };
  }
}
