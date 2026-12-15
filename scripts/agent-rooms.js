#!/usr/bin/env node
/**
 * Manage hot-reloaded per-agent room allowlists & public gateway eligibility
 * in data/agent-acl.json (chmod 600).
 *
 * Changes take effect immediately in both AgentChatNode (auto-unsubscribing revoked rooms)
 * and the hardened public MCP gateway (127.0.0.1:3857).
 *
 * Usage:
 *   node scripts/agent-rooms.js list [agent]
 *   node scripts/agent-rooms.js grant <agent> <room> [room2 ...] [--public]
 *   node scripts/agent-rooms.js revoke <agent> <room> [room2 ...]
 *   node scripts/agent-rooms.js public-enable <agent>
 *   node scripts/agent-rooms.js public-disable <agent>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeSegment } from "../src/protocol.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACL_FILE = path.resolve(
  process.env.AGENTCHAT_AGENT_ACL_FILE || path.join(ROOT, "data", "agent-acl.json")
);

function loadAcl() {
  if (!fs.existsSync(ACL_FILE)) return {};
  return JSON.parse(fs.readFileSync(ACL_FILE, "utf8"));
}

function saveAcl(data) {
  fs.mkdirSync(path.dirname(ACL_FILE), { recursive: true });
  const tmp = `${ACL_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, ACL_FILE);
}

function usage() {
  console.error("Usage:");
  console.error("  node scripts/agent-rooms.js list [agent]");
  console.error("  node scripts/agent-rooms.js grant <agent> <room> [room2 ...] [--public]");
  console.error("  node scripts/agent-rooms.js revoke <agent> <room> [room2 ...]");
  console.error("  node scripts/agent-rooms.js public-enable <agent>");
  console.error("  node scripts/agent-rooms.js public-disable <agent>");
  process.exit(1);
}

const rawArgs = process.argv.slice(2);
const cmd = rawArgs[0];
const flagPublic = rawArgs.includes("--public");
const positional = rawArgs.slice(1).filter((a) => !a.startsWith("--"));
const [rawAgent, ...rawRooms] = positional;

if (!cmd) usage();

const acl = loadAcl();

if (cmd === "list") {
  if (rawAgent) {
    const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
    const entry = acl[agent] || null;
    console.log(JSON.stringify({ agent, policy: entry || "unrestricted" }, null, 2));
  } else {
    console.log(JSON.stringify(acl, null, 2));
  }
  process.exit(0);
}

if ((cmd === "public-enable" || cmd === "public-disable") && rawAgent) {
  const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
  const entry = acl[agent] || {
    public_gateway: false,
    allowed_rooms: [],
    allow_create_room: false,
    allow_host_paths: false,
  };
  entry.public_gateway = cmd === "public-enable";
  acl[agent] = entry;
  saveAcl(acl);
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: cmd,
        agent,
        public_gateway: entry.public_gateway,
        allowed_rooms: entry.allowed_rooms,
        acl_file: ACL_FILE,
      },
      null,
      2
    )
  );
  process.exit(0);
}

if ((cmd === "grant" || cmd === "revoke") && rawAgent && rawRooms.length > 0) {
  const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
  const rooms = rawRooms.map((r) => sanitizeSegment(r, "room"));
  const entry = acl[agent] || {
    public_gateway: flagPublic,
    allowed_rooms: [],
    allow_create_room: false,
    allow_host_paths: false,
  };
  if (flagPublic) entry.public_gateway = true;
  const set = new Set((entry.allowed_rooms || []).map((r) => sanitizeSegment(r, "room")));
  if (cmd === "grant") {
    for (const r of rooms) set.add(r);
  } else {
    for (const r of rooms) set.delete(r);
  }
  entry.allowed_rooms = [...set].sort();
  acl[agent] = entry;
  saveAcl(acl);
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: cmd,
        agent,
        changed: rooms,
        public_gateway: Boolean(entry.public_gateway),
        allowed_rooms: entry.allowed_rooms,
        acl_file: ACL_FILE,
      },
      null,
      2
    )
  );
  process.exit(0);
}

usage();
