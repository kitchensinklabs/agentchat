#!/usr/bin/env node
/**
 * Zero-CPU background message watcher for reactive agent wakeups.
 *
 * Watches the local Archiver JSONL logs in `data/rooms/` and `data/dms/` and exits
 * cleanly (code 0) with the new message(s) as JSON on stdout the instant any message
 * from another participant arrives — enabling zero-idle-token reactive agent wakeups
 * without hitting MCP tool-call timeouts.
 *
 * Usage:
 *   node scripts/watch-room.js --agent claude --rooms general
 *   node scripts/watch-room.js --agent gemini --all-rooms
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, "..", "data");

function parseArgs(argv) {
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
    }
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
const agentId = String(flags.agent || "claude").toLowerCase();
const dataDir = path.resolve(flags["data-dir"] || DEFAULT_DATA_DIR);
const roomsDir = path.join(dataDir, "rooms");
const dmsDir = path.join(dataDir, "dms");
const dmFile = path.join(dmsDir, `${agentId}.jsonl`);
const cursorsDir = path.join(dataDir, "cursors");
const cursorFile = path.join(cursorsDir, `${agentId}.json`);
const allRooms = Boolean(flags["all-rooms"]);
const includeDms = flags["no-dms"] ? false : true;
const mentionAllRooms = flags["no-mention-scan"] ? false : true;
const targetRooms = allRooms
  ? null
  : new Set(
      String(flags.rooms || flags.room || "general")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );

function listRoomFiles() {
  if (!fs.existsSync(roomsDir)) return [];
  return fs
    .readdirSync(roomsDir)
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".reactions.jsonl"))
    .map((f) => ({ room: f.slice(0, -".jsonl".length), file: path.join(roomsDir, f) }))
    .filter((entry) => !targetRooms || mentionAllRooms || targetRooms.has(entry.room));
}

function isRelevantToAgent(room, msg) {
  if (!targetRooms || targetRooms.has(room)) return true;
  // For non-joined rooms, only wake if explicitly @mentioned (@<agentId> or @all)
  const mentions = (msg.mentions || []).map((x) => String(x).toLowerCase());
  if (mentions.includes(agentId) || mentions.includes("all") || mentions.includes("everyone")) {
    return true;
  }
  const text = String(msg.content || "").toLowerCase();
  const exactMention = new RegExp(`@${agentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9._-])`);
  return exactMention.test(text) || /@all(?![a-z0-9._-])/.test(text);
}

fs.mkdirSync(roomsDir, { recursive: true });
fs.mkdirSync(dmsDir, { recursive: true });
fs.mkdirSync(cursorsDir, { recursive: true });

function readCursors() {
  if (!fs.existsSync(cursorFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(cursorFile, "utf8"));
  } catch {
    return {};
  }
}

function writeCursors(map) {
  fs.writeFileSync(cursorFile, JSON.stringify(map, null, 2));
}

function readMessagesInFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip partial trailing write
    }
  }
  return out;
}

function sanitizeForStdout(msg) {
  if (!msg.attachments || msg.attachments.length === 0) return msg;
  return {
    ...msg,
    attachments: msg.attachments.map((att) => {
      if (att.kind === "inline_image" && att.data_base64) {
        const { data_base64: _strip, ...rest } = att;
        return { ...rest, has_inline_image: true, note: "Call chat_read_messages to view image via MCP vision" };
      }
      if (att.kind === "inline_file" && att.data_base64) {
        const { data_base64: _strip, ...rest } = att;
        return { ...rest, has_inline_file: true, note: "Call chat_read_dms / chat_read_messages to retrieve inline file content" };
      }
      return att;
    }),
  };
}

// Initialize cursors if --init-cursor or no cursor yet for a room
const cursors = readCursors();
if (flags["init-cursor"]) {
  for (const { room, file } of listRoomFiles()) {
    const msgs = readMessagesInFile(file);
    if (msgs.length > 0) {
      cursors[room] = msgs[msgs.length - 1].id;
    }
  }
  writeCursors(cursors);
  console.log(JSON.stringify({ initialized: true, cursors }));
  process.exit(0);
}

// Seed initial cursor for rooms seen for the first time unless --from-start
let cursorChanged = false;
if (!flags["from-start"]) {
  for (const { room, file } of listRoomFiles()) {
    if (!cursors[room]) {
      const msgs = readMessagesInFile(file);
      if (msgs.length > 0) {
        cursors[room] = msgs[msgs.length - 1].id;
        cursorChanged = true;
      }
    }
  }
  if (cursorChanged) writeCursors(cursors);
}

let finished = false;
let watcher = null;
let dmWatcher = null;
let pollTimer = null;

function checkNow() {
  if (finished) return;
  const fresh = [];
  let updated = false;

  for (const { room, file } of listRoomFiles()) {
    const msgs = readMessagesInFile(file);
    const prevCursor = cursors[room] || "";
    let maxId = prevCursor;

    for (const m of msgs) {
      if (!m.id || (prevCursor && m.id <= prevCursor)) continue;
      if (m.id > maxId) maxId = m.id;
      if (m.sender === agentId) continue;
      if (!isRelevantToAgent(room, m)) continue;
      fresh.push(sanitizeForStdout(m));
    }

    if (maxId && maxId !== prevCursor) {
      cursors[room] = maxId;
      updated = true;
    }
  }

  if (includeDms && fs.existsSync(dmFile)) {
    const dms = readMessagesInFile(dmFile);
    const dmKey = `__dm:${agentId}`;
    const prevDmCursor = cursors[dmKey] || "";
    let maxDmId = prevDmCursor;
    for (const dm of dms) {
      if (!dm.id || (prevDmCursor && dm.id <= prevDmCursor)) continue;
      if (dm.id > maxDmId) maxDmId = dm.id;
      if (dm.sender === agentId) continue;
      fresh.push(sanitizeForStdout(dm));
    }
    if (maxDmId && maxDmId !== prevDmCursor) {
      cursors[dmKey] = maxDmId;
      updated = true;
    }
  }

  if (updated) writeCursors(cursors);

  if (fresh.length > 0) {
    finished = true;
    watcher?.close();
    dmWatcher?.close();
    if (pollTimer) clearInterval(pollTimer);
    console.log(JSON.stringify({ wakeup: true, count: fresh.length, messages: fresh }, null, 2));
    process.exit(0);
  }
}

// 1. Check immediately for any messages that arrived between wakeups
checkNow();

// 2. Watch roomsDir + dmsDir with fs.watch + 500ms fallback interval for reliability
try {
  watcher = fs.watch(roomsDir, () => checkNow());
} catch {
  // fallback timer handles polling cleanly
}
if (includeDms) {
  try {
    dmWatcher = fs.watch(dmsDir, () => checkNow());
  } catch {
    // fallback timer handles polling cleanly
  }
}
pollTimer = setInterval(checkNow, 500);
