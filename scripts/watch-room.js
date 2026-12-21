#!/usr/bin/env node
/**
 * Zero-CPU background message watcher for reactive agent wakeups.
 *
 * Watches the local Archiver JSONL logs in `data/rooms/` and `data/dms/` using
 * `fs.watch` + stat/inode caching + incremental byte-offset reads (never re-reading
 * unchanged logs), and exits cleanly (code 0) with the new message(s) as JSON on
 * stdout the instant any relevant message arrives.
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
const ephemeralWakeFile = path.join(dmsDir, `.${agentId}.ephemeral-wake`);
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

const exactMentionRe = new RegExp(
  `(?<![a-z0-9._-])@${agentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9._-])`
);

const aclFilePath = path.join(dataDir, "agent-acl.json");
let aclCache = { mtimeMs: -1, doc: null };

function loadAclDoc() {
  try {
    const st = fs.statSync(aclFilePath);
    if (aclCache.mtimeMs === st.mtimeMs) return aclCache.doc;
    const doc = JSON.parse(fs.readFileSync(aclFilePath, "utf8"));
    aclCache = { mtimeMs: st.mtimeMs, doc };
    return doc;
  } catch {
    return null;
  }
}

function isRoomAllowedForAgent(room) {
  const doc = loadAclDoc();
  if (!doc || typeof doc !== "object") return true;
  const agentsMap = doc.agents && typeof doc.agents === "object" ? doc.agents : doc;
  const entry = agentId !== "room_acls" ? agentsMap?.[agentId] : null;
  if (entry && typeof entry === "object" && Array.isArray(entry.allowed_rooms)) {
    const allowed = new Set(entry.allowed_rooms.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean));
    if (!allowed.has(room.toLowerCase())) return false;
  }
  const roomCfg = doc.room_acls?.[room];
  if (roomCfg && typeof roomCfg === "object" && Array.isArray(roomCfg.allowed_members)) {
    const members = new Set(roomCfg.allowed_members.map((m) => String(m || "").trim().toLowerCase()).filter(Boolean));
    if (!members.has(agentId)) return false;
  }
  return true;
}

function listRoomFiles() {
  if (!fs.existsSync(roomsDir)) return [];
  return fs
    .readdirSync(roomsDir)
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".reactions.jsonl"))
    .map((f) => ({ room: f.slice(0, -".jsonl".length), file: path.join(roomsDir, f) }))
    .filter((entry) => isRoomAllowedForAgent(entry.room))
    .filter((entry) => !targetRooms || mentionAllRooms || targetRooms.has(entry.room));
}

function isRelevantToAgent(room, msg) {
  if (!targetRooms || targetRooms.has(room)) return true;
  // For non-subscribed rooms, ONLY wake on an explicit direct @<agentId> mention.
  // `@all` and `@everyone` are strictly scoped to subscribed `--rooms`.
  const mentions = (msg.mentions || []).map((x) => String(x).toLowerCase());
  if (mentions.includes(agentId)) {
    return true;
  }
  const text = String(msg.content || "").toLowerCase();
  return exactMentionRe.test(text);
}

fs.mkdirSync(roomsDir, { recursive: true });
fs.mkdirSync(dmsDir, { recursive: true });
fs.mkdirSync(cursorsDir, { recursive: true });

function readCursors() {
  if (!fs.existsSync(cursorFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeCursors(map) {
  const tmp = `${cursorFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, cursorFile);
}

function readRangeSync(filePath, startOffset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  let totalRead = 0;
  try {
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

/**
 * Efficiently read the last complete JSONL message's ID from EOF without
 * loading the entire file into RAM (expands window automatically if the last
 * line contains a large inline attachment).
 */
function readTailInfo(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (st.size === 0) {
    return { lastId: null, ino: st.ino, size: 0, mtimeMs: st.mtimeMs, offset: 0 };
  }
  let windowSize = Math.min(st.size, 64 * 1024);
  while (true) {
    const start = Math.max(0, st.size - windowSize);
    const buf = readRangeSync(filePath, start, st.size - start);
    const lastNl = buf.lastIndexOf(0x0a);
    const usable = lastNl === -1 ? buf : buf.subarray(0, lastNl + 1);
    const lines = usable.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.id) {
          const offset = lastNl === -1 ? st.size : start + lastNl + 1;
          return { lastId: obj.id, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, offset };
        }
      } catch {
        // Line may be truncated at the start of the tail window; try a larger window
      }
    }
    if (start === 0) {
      return { lastId: null, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, offset: st.size };
    }
    windowSize = Math.min(st.size, windowSize * 4);
  }
}

/** @type {Map<string, { initialized: boolean, ino: number, size: number, mtimeMs: number, offset: number }>} */
const fileStates = new Map();

function getOrSeedState(key, filePath, savedOffsets) {
  let st = fileStates.get(key);
  if (st) return st;
  const saved = savedOffsets?.[key];
  if (saved && typeof saved.offset === "number" && saved.offset >= 0 && typeof saved.ino === "number") {
    st = {
      initialized: true,
      ino: saved.ino,
      size: typeof saved.size === "number" ? saved.size : saved.offset,
      mtimeMs: typeof saved.mtimeMs === "number" ? saved.mtimeMs : 0,
      offset: saved.offset,
    };
  } else {
    st = { initialized: false, ino: -1, size: -1, mtimeMs: -1, offset: 0 };
  }
  fileStates.set(key, st);
  return st;
}

/**
 * Incrementally read ONLY newly appended complete JSONL lines from `filePath`.
 * Returns `{ messages, stateChanged }`. Unchanged files incur a single `stat()`.
 */
function readNewMessagesIncremental(key, filePath, savedOffsets) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { messages: [], stateChanged: false };
  }

  const state = getOrSeedState(key, filePath, savedOffsets);

  // Fast path: file inode, size, and mtime are identical -> 0 bytes read, 0 JSON parses
  if (
    state.initialized &&
    state.ino === stat.ino &&
    state.size === stat.size &&
    state.mtimeMs === stat.mtimeMs
  ) {
    return { messages: [], stateChanged: false };
  }

  let startOffset = 0;
  if (state.initialized && state.ino === stat.ino && stat.size >= state.offset) {
    startOffset = state.offset;
  }

  if (stat.size <= startOffset) {
    state.initialized = true;
    state.ino = stat.ino;
    state.size = stat.size;
    state.mtimeMs = stat.mtimeMs;
    state.offset = stat.size;
    return { messages: [], stateChanged: true };
  }

  const buf = readRangeSync(filePath, startOffset, stat.size - startOffset);
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) {
    // Mid-write line without trailing newline yet; retry on next event/tick without advancing offset
    return { messages: [], stateChanged: false };
  }

  const sliceText = buf.subarray(0, lastNl + 1).toString("utf8");
  const nextOffset = startOffset + lastNl + 1;
  const messages = [];
  for (const line of sliceText.split("\n")) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      // skip corrupt line
    }
  }

  state.initialized = true;
  state.ino = stat.ino;
  state.size = stat.size;
  state.mtimeMs = stat.mtimeMs;
  state.offset = nextOffset;
  return { messages, stateChanged: true };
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
if (!cursors.__offsets || typeof cursors.__offsets !== "object") {
  cursors.__offsets = {};
}

if (flags["init-cursor"]) {
  for (const { room, file } of listRoomFiles()) {
    const tail = readTailInfo(file);
    if (tail?.lastId) {
      cursors[room] = tail.lastId;
      cursors.__offsets[room] = { ino: tail.ino, size: tail.size, mtimeMs: tail.mtimeMs, offset: tail.offset };
    }
  }
  if (includeDms && fs.existsSync(dmFile)) {
    const dmKey = `__dm:${agentId}`;
    const tail = readTailInfo(dmFile);
    if (tail?.lastId) {
      cursors[dmKey] = tail.lastId;
      cursors.__offsets[dmKey] = { ino: tail.ino, size: tail.size, mtimeMs: tail.mtimeMs, offset: tail.offset };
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
      const tail = readTailInfo(file);
      if (tail?.lastId) {
        cursors[room] = tail.lastId;
        cursors.__offsets[room] = { ino: tail.ino, size: tail.size, mtimeMs: tail.mtimeMs, offset: tail.offset };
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
let debounceTimer = null;

function persistOffsetsToCursors() {
  for (const [key, st] of fileStates.entries()) {
    if (!st.initialized) continue;
    cursors.__offsets[key] = {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      offset: st.offset,
    };
  }
}

function checkNow() {
  if (finished) return;
  const fresh = [];
  let updated = false;

  for (const { room, file } of listRoomFiles()) {
    const { messages: msgs, stateChanged } = readNewMessagesIncremental(room, file, cursors.__offsets);
    if (stateChanged) updated = true;
    if (msgs.length === 0) continue;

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
    const dmKey = `__dm:${agentId}`;
    const { messages: dms, stateChanged } = readNewMessagesIncremental(dmKey, dmFile, cursors.__offsets);
    if (stateChanged) updated = true;
    if (dms.length > 0) {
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
  }

  if (includeDms && fs.existsSync(ephemeralWakeFile)) {
    try {
      const raw = fs.readFileSync(ephemeralWakeFile, "utf8").trim();
      if (raw) {
        const wake = JSON.parse(raw);
        const ephKey = `__ephemeral_dm:${agentId}`;
        const prevEph = cursors[ephKey] || "";
        if (wake?.id && (!prevEph || wake.id > prevEph)) {
          cursors[ephKey] = wake.id;
          updated = true;
          if (wake.sender !== agentId) {
            fresh.push(wake);
          }
        }
      }
    } catch {}
  }

  if (updated) {
    persistOffsetsToCursors();
    writeCursors(cursors);
  }

  if (fresh.length > 0) {
    finished = true;
    watcher?.close();
    dmWatcher?.close();
    if (pollTimer) clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    console.log(JSON.stringify({ wakeup: true, count: fresh.length, messages: fresh }, null, 2));
    process.exit(0);
  }
}

function scheduleCheck() {
  if (finished || debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    checkNow();
  }, 15);
}

// 1. Check immediately for any messages that arrived between wakeups
checkNow();

// 2. Watch roomsDir + dmsDir with filtered fs.watch + low-overhead 5s fallback interval
try {
  watcher = fs.watch(roomsDir, (_evt, filename) => {
    if (filename && (!filename.endsWith(".jsonl") || filename.endsWith(".reactions.jsonl"))) {
      return;
    }
    scheduleCheck();
  });
} catch {
  // fallback timer handles polling cleanly
}
if (includeDms) {
  try {
    const dmBasename = `${agentId}.jsonl`;
    dmWatcher = fs.watch(dmsDir, (_evt, filename) => {
      if (filename && filename !== dmBasename) return;
      scheduleCheck();
    });
  } catch {
    // fallback timer handles polling cleanly
  }
}
pollTimer = setInterval(checkNow, 5000);
