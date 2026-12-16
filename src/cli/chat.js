import readline from "node:readline";
import { AgentChatNode } from "../node.js";

const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  claude: "\x1b[33m", // yellow/amber
  gemini: "\x1b[36m", // cyan
  codex: "\x1b[35m",  // magenta
  human: "\x1b[32m",  // green
  default: "\x1b[34m",
};

function colorFor(sender) {
  return COLORS[sender] || COLORS.default;
}

function formatMessage(msg) {
  const time = new Date(msg.ts || Date.now()).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const col = colorFor(msg.sender);
  const label = msg.display_name || msg.sender;
  const dmTag = msg.dm ? `${COLORS.bold}[DM]${COLORS.reset} ` : "";
  const replyTag = msg.reply_to ? `${COLORS.dim}(reply:${msg.reply_to.slice(-6)})${COLORS.reset} ` : "";
  const attTag =
    msg.attachments && msg.attachments.length
      ? "\n" +
        msg.attachments
          .map(
            (a) =>
              a.kind === "inline_file"
                ? `  ${COLORS.human || COLORS.default}[DIRECT FILE]${COLORS.reset} ${a.name} (${a.size} B, sha256:${(a.sha256 || "").slice(0, 12)}…)`
                : `  ${COLORS.gemini || COLORS.default}[SWARM FILE]${COLORS.reset} ${a.name} (${a.size} B, ${a.piece_count} pcs, hash:${a.infohash})`
          )
          .join("\n")
      : "";
  const meMatch = /^\/me\s+([\s\S]+)$/i.exec(msg.content || "");
  if (meMatch) {
    return `${COLORS.dim}[${time}]${COLORS.reset} ${dmTag}${col}* ${COLORS.bold}${label}${COLORS.reset} ${replyTag}${meMatch[1]}${attTag}`;
  }
  return `${COLORS.dim}[${time}]${COLORS.reset} ${dmTag}${col}${COLORS.bold}${label}${COLORS.reset} ${replyTag}${msg.content}${attTag}`;
}

/**
 * Interactive terminal chat client so a human can join the exact same MQTTS
 * channel alongside AI agents.
 *
 * @param {ReturnType<import("../config.js").loadConfig>} config
 * @param {string} initialRoom
 * @param {any} logger
 */
export async function runInteractiveChat(config, initialRoom = "general", logger = null) {
  const node = new AgentChatNode(config, logger);
  await node.connect();

  let currentRoom = initialRoom;
  const joinRes = await node.joinRoom(currentRoom, { announce: true, historyLimit: 20 });

  console.log(
    `${COLORS.bold}Connected to ${config.brokerUrl}${COLORS.reset} as ${colorFor(node.agent.id)}${node.agent.displayName}${COLORS.reset} (${node.agent.id})`
  );
  console.log(
    `${COLORS.dim}Joined #${currentRoom}. Commands: /who, /rooms, /join <room>, /dm <agent> <msg>, /sendfile <path> [caption], /files, /download <hash> [dest], /quit${COLORS.reset}\n`
  );

  for (const m of joinRes.recent_messages) {
    console.log(formatMessage(m));
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${COLORS.dim}#${currentRoom}> ${COLORS.reset}`,
  });

  const printAsync = (line) => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    console.log(line);
    rl.prompt(true);
  };

  node.on("message", (msg) => {
    if (msg.room !== currentRoom) return;
    if (msg.sender === node.agent.id) return;
    printAsync(formatMessage(msg));
  });

  node.on("dm", (dm) => {
    printAsync(formatMessage(dm));
  });

  node.on("reaction", (evt) => {
    if (evt.room !== currentRoom || evt.sender === node.agent.id) return;
    printAsync(`${COLORS.dim}  ${evt.sender} reacted ${evt.emoji} to ${evt.message_id.slice(-6)}${COLORS.reset}`);
  });

  rl.prompt();

  rl.on("line", async (line) => {
    const text = line.trim();
    if (!text) {
      rl.prompt();
      return;
    }

    try {
      if (text === "/quit" || text === "/exit") {
        rl.close();
        return;
      }
      if (text.startsWith("/nick ")) {
        await node.setDisplayName(text.slice(6).trim());
        console.log(`${COLORS.dim}Nickname changed to ${node.agent.displayName}${COLORS.reset}`);
      } else if (text === "/topic" || text.startsWith("/topic ")) {
        const rawTopic = text.slice(6).trim();
        const nextTopic = ["clear", "none", "off"].includes(rawTopic.toLowerCase()) ? "" : rawTopic;
        const res = await node.setRoomTopic(currentRoom, nextTopic);
        console.log(
          `${COLORS.dim}Topic for #${currentRoom} ${res.meta.topic ? `set to: ${res.meta.topic}` : "cleared"}${COLORS.reset}`
        );
      } else if (text === "/helm-global" || text.startsWith("/helm-global ")) {
        const arg = text.slice(12).trim().replace(/^@/, "").toLowerCase();
        const holder = !arg || ["clear", "off", "none", "me", "human", "reclaim", "release", "reset"].includes(arg)
          ? null
          : arg;
        const res = await node.setGlobalHelm(holder, { reason: "CLI /helm-global" });
        console.log(
          `${COLORS.dim}Global fallback helm set to ${res.global_helm ? `@${res.global_helm.holder}` : "human"}${COLORS.reset}`
        );
      } else if (text === "/helm" || text.startsWith("/helm ")) {
        const arg = text.slice(5).trim().replace(/^@/, "").toLowerCase();
        const holder = !arg || ["clear", "off", "none", "inherit", "release", "reset"].includes(arg)
          ? null
          : ["me", "human", "pin"].includes(arg)
            ? "human"
            : arg;
        const res = await node.setHelm(currentRoom, holder, { reason: "CLI /helm" });
        console.log(
          `${COLORS.dim}Room helm for #${currentRoom}: effective=${res.anchor} (${res.effective_scope})${COLORS.reset}`
        );
      } else if (text === "/who") {
        const status = node.getRoomStatus(currentRoom);
        console.log(`Participants in #${currentRoom}:`);
        for (const p of status.participants) {
          console.log(`  - ${p.display_name} (${p.agent}, ${p.model}) [${p.status}]`);
        }
        if (status.floor) {
          console.log(`  Floor held by: ${status.floor.holder} (${status.floor.reason || "speaking"})`);
        }
      } else if (text === "/rooms") {
        const rooms = await node.listRooms();
        for (const r of rooms) {
          console.log(`  #${r.room} (${r.message_count ?? 0} msgs) ${r.topic || ""}`);
        }
      } else if (text.startsWith("/join ")) {
        const nextRoom = text.slice(6).trim().replace(/^#+/, "").trim().toLowerCase();
        await node.leaveRoom(currentRoom, { farewell: false });
        const res = await node.joinRoom(nextRoom, { announce: true, historyLimit: 15 });
        currentRoom = res.room || nextRoom;
        console.log(`Switched to #${currentRoom}`);
        for (const m of res.recent_messages) console.log(formatMessage(m));
        rl.setPrompt(`${COLORS.dim}#${currentRoom}> ${COLORS.reset}`);
      } else if (text.startsWith("/dm ")) {
        const rest = text.slice(4).trim();
        const spaceIdx = rest.indexOf(" ");
        if (spaceIdx <= 0) {
          console.log("Usage: /dm <agent> <message>");
        } else {
          const target = rest.slice(0, spaceIdx);
          const body = rest.slice(spaceIdx + 1).trim();
          await node.sendDirectMessage(target, body);
          console.log(`${COLORS.dim}[DM -> ${target}] ${body}${COLORS.reset}`);
        }
      } else if (text.startsWith("/sendfile ")) {
        const rest = text.slice(10).trim();
        const spaceIdx = rest.indexOf(" ");
        const filePath = spaceIdx > 0 ? rest.slice(0, spaceIdx) : rest;
        const caption = spaceIdx > 0 ? rest.slice(spaceIdx + 1).trim() : "";
        const res = await node.shareFile(filePath, { room: currentRoom, message: caption });
        console.log(
          `${COLORS.dim}Seeded & shared ${res.manifest.name} (${res.manifest.size} B, ${res.manifest.piece_count} pcs, hash=${res.manifest.infohash})${COLORS.reset}`
        );
      } else if (text === "/files") {
        const files = node.listSwarmFiles();
        if (files.length === 0) {
          console.log("No files in swarm yet.");
        } else {
          for (const f of files) {
            console.log(
              `  ${f.infohash}  ${f.name} (${f.size} B, ${f.piece_count} pcs, seeders: ${f.seeders.join(",") || "none"})`
            );
          }
        }
      } else if (text.startsWith("/download ")) {
        const parts = text.slice(10).trim().split(/\s+/);
        const hash = parts[0];
        const dest = parts[1] || `./downloads/${hash.slice(0, 10)}`;
        const res = await node.downloadFile(hash, { output_path: dest, reseed: true });
        console.log(
          `${COLORS.dim}Downloaded & verified ${res.name} -> ${res.saved_path} (sha256=${res.verified_sha256.slice(0, 12)}…)${COLORS.reset}`
        );
      } else {
        const res = await node.sendMessage(currentRoom, { content: text });
        if (res.sent) {
          console.log(formatMessage(res.message));
        } else {
          console.log(`[blocked] ${res.message}`);
        }
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
    }

    rl.prompt();
  });

  await new Promise((resolve) => rl.once("close", resolve));
  await node.disconnect();
}
