#!/usr/bin/env node
/**
 * Provision and manage Human Web UI accounts (scrypt passwords + optional RFC 6238 TOTP 2FA)
 * in `data/web-auth.json` (chmod 600, hot-reloaded by `[web]` with no restart).
 *
 * Passwords are read from a masked terminal prompt (never argv, shell history, or chat).
 *
 * Usage:
 *   node scripts/web-auth.js adduser <username> [--agent <human_id>]
 *   node scripts/web-auth.js set-identity <username> <human_id>
 *   node scripts/web-auth.js passwd <username>
 *   node scripts/web-auth.js totp-enable <username>
 *   node scripts/web-auth.js totp-qr <username>
 *   node scripts/web-auth.js totp-disable <username>
 *   node scripts/web-auth.js revoke-sessions [username]
 *   node scripts/web-auth.js status
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebAuthManager } from "../src/web/auth.js";
import { renderQrTerminal } from "../src/web/qr.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.resolve(process.env.AGENTCHAT_DATA_DIR || path.join(ROOT, "data"));
const AUTH_FILE = path.resolve(process.env.AGENTCHAT_WEB_AUTH_FILE || path.join(DATA_DIR, "web-auth.json"));
const SESSIONS_FILE = path.resolve(process.env.AGENTCHAT_WEB_SESSIONS_FILE || path.join(DATA_DIR, "web-sessions.json"));
const AUDIT_FILE = path.resolve(process.env.AGENTCHAT_WEB_AUTH_AUDIT_FILE || path.join(DATA_DIR, "web-auth-audit.jsonl"));

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] || ""));
      process.stdin.on("error", reject);
      return;
    }
    let value = "";
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (buf) => {
      const s = buf.toString("utf8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
        }
      }
    };
    // Disable kernel TTY echo BEFORE printing the prompt so fast typing/pasting never echoes
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);
    process.stdin.on("error", onError);
    process.stdout.write(label);
  });
}

function usage() {
  console.error(`Usage:
  node scripts/web-auth.js adduser <username> [--agent <human_id>]
  node scripts/web-auth.js set-identity <username> <human_id>
  node scripts/web-auth.js passwd <username>
  node scripts/web-auth.js totp-enable <username>
  node scripts/web-auth.js totp-qr <username>
  node scripts/web-auth.js totp-disable <username>
  node scripts/web-auth.js revoke-sessions [username]
  node scripts/web-auth.js status`);
  process.exit(1);
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

const { positional, flags } = parseCliArgs(process.argv.slice(2));
const [cmd, targetUser, thirdArg] = positional;
if (!cmd) usage();

const auth = new WebAuthManager({
  authFile: AUTH_FILE,
  sessionsFile: SESSIONS_FILE,
  auditFile: AUDIT_FILE,
});

if (cmd === "status") {
  console.log(JSON.stringify(auth.getStatus(), null, 2));
  process.exit(0);
}

if (cmd === "set-identity" && targetUser && thirdArg) {
  const res = auth.setUserIdentity(targetUser, thirdArg);
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: "set-identity",
        ...res,
        auth_file: AUTH_FILE,
        ...(res.agent_id !== "human"
          ? {
              mtls_cert_hint: `Ensure an mTLS cert exists for "${res.agent_id}": ./deploy/mosquitto/add-agent-cert.sh ./deploy/mosquitto/certs ${res.agent_id}`,
            }
          : {}),
      },
      null,
      2
    )
  );
  process.exit(0);
}

if ((cmd === "adduser" || cmd === "passwd") && targetUser) {
  const requestedAgent = flags.agent || flags.identity || undefined;
  const pw1 = await promptHidden(`New password for ${targetUser} (min 10 chars): `);
  if (pw1.length < 10) {
    console.error("Error: Password must be at least 10 characters.");
    process.exit(1);
  }
  const pw2 = await promptHidden("Confirm password: ");
  if (pw1 !== pw2) {
    console.error("Error: Passwords do not match.");
    process.exit(1);
  }
  const res = auth.addOrUpdateUser(targetUser, pw1, {
    overwrite: cmd === "passwd",
    ...(requestedAgent !== undefined ? { agentId: requestedAgent } : {}),
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: cmd,
        username: res.username,
        agent_id: res.agent_id,
        session_version: res.session_version,
        auth_file: AUTH_FILE,
        ...(res.agent_id !== "human"
          ? {
              mtls_cert_hint: `Ensure an mTLS cert exists for "${res.agent_id}": ./deploy/mosquitto/add-agent-cert.sh ./deploy/mosquitto/certs ${res.agent_id}`,
            }
          : {}),
        next_step: `Optionally enable 2FA: node scripts/web-auth.js totp-enable ${res.username}`,
      },
      null,
      2
    )
  );
  process.exit(0);
}

if (cmd === "totp-enable" && targetUser) {
  const res = auth.enableTotp(targetUser);
  console.log(`\nTOTP 2FA enabled for "${res.username}" (previous sessions invalidated).\n`);
  console.log("Scan with 1Password / Google Authenticator / Apple Passwords:\n");
  console.log(renderQrTerminal(res.otpauth_uri));
  console.log(`\nBase32 Secret : ${res.secret}`);
  console.log(`otpauth URI   : ${res.otpauth_uri}`);
  console.log(`\nOne-time recovery codes (store offline in your password manager — shown ONCE):`);
  for (const code of res.recovery_codes) {
    console.log(`  ${code}`);
  }
  console.log("");
  process.exit(0);
}

if (cmd === "totp-qr" && targetUser) {
  const res = auth.getTotpPairing(targetUser);
  console.log(`\nTOTP 2FA QR code for "${res.username}" (existing secret unchanged):\n`);
  console.log(renderQrTerminal(res.otpauth_uri));
  console.log(`\nBase32 Secret : ${res.secret}`);
  console.log(`otpauth URI   : ${res.otpauth_uri}\n`);
  process.exit(0);
}

if (cmd === "totp-disable" && targetUser) {
  const res = auth.disableTotp(targetUser);
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  process.exit(0);
}

if (cmd === "revoke-sessions") {
  const res = auth.revokeSessions(targetUser || null);
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  process.exit(0);
}

usage();
