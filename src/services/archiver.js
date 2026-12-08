import fs from "node:fs";
import path from "node:path";
import { MqttClient } from "../mqtt/client.js";
import {
  DEFAULT_TOPIC_PREFIX,
  makeTopics,
  parseTopic,
  sanitizeSegment,
} from "../protocol.js";
import { LocalSwarm } from "../transfer/swarm.js";

/**
 * Lightweight persistent history archiver that runs alongside Mosquitto.
 *
 * Pure MQTT brokers only retain the *latest* message per topic, so this service
 * subscribes over MQTTS as `archiver`, persists every room message and reaction
 * to append-only JSONL files on disk, and answers history RPC queries over MQTT
 * (`<prefix>/history/req/<agent>/<reqId>` -> `<prefix>/history/res/<agent>/<reqId>`).
 *
 * Result: Late-joining agents (Claude, Gemini, Codex, Human) get full conversation
 * scrollback over pure MQTTS with zero extra HTTP ports to expose or secure!
 */
export class RoomArchiver {
  /**
   * @param {object} options
   * @param {string} options.brokerUrl
   * @param {string} options.dataDir
   * @param {string} [options.topicPrefix]
   * @param {string} [options.username="archiver"]
   * @param {string} [options.password=""]
   * @param {object} [options.tls]
   * @param {number} [options.memoryLimitPerRoom=1000]
   * @param {any} [options.logger]
   */
  constructor(options) {
    this.brokerUrl = options.brokerUrl;
    this.dataDir = path.resolve(options.dataDir);
    this.roomsDir = path.join(this.dataDir, "rooms");
    this.topicPrefix = options.topicPrefix ?? DEFAULT_TOPIC_PREFIX;
    this.topics = makeTopics(this.topicPrefix);
    this.memoryLimitPerRoom = options.memoryLimitPerRoom ?? 1000;
    this.logger = options.logger ?? null;

    fs.mkdirSync(this.roomsDir, { recursive: true });

    /** @type {Map<string, Array<any>>} room -> messages sorted by id */
    this.roomMessages = new Map();
    /** @type {Map<string, Set<string>>} room -> seen message IDs */
    this.seenIds = new Map();
    /** @type {Map<string, Map<string, Map<string, Set<string>>>>} room -> msgId -> emoji -> Set<sender> */
    this.roomReactions = new Map();
    /** @type {Map<string, any>} room -> metadata */
    this.roomMeta = new Map();

    this._loadExistingFromDisk();

    this.mqtt = new MqttClient({
      url: this.brokerUrl,
      clientId: options.clientId || `agentchat-archiver-${process.pid}`,
      username: options.username ?? "archiver",
      password: options.password ?? "",
      cleanSession: false,
      keepAlive: 30,
      tls: options.tls,
      logger: this.logger,
      will: {
        topic: this.topics.agentStatus("archiver"),
        payload: JSON.stringify({
          agent: "archiver",
          status: "offline",
          ts: new Date().toISOString(),
        }),
        qos: 1,
        retain: true,
      },
    });

    this.mqtt.on("message", (evt) => {
      this._onMqttMessage(evt).catch((err) =>
        this.logger?.error("Archiver message handler error", err)
      );
    });

    /** @type {Map<string, any>} */
    this.globalAgents = new Map();

    // Optional always-on P2P Swarm Seedbox: automatically mirrors shared files
    // so they remain downloadable even after the original uploader disconnects.
    this.enableSeedbox = options.enableSeedbox ?? true;
    this.swarm = this.enableSeedbox
      ? new LocalSwarm({
          mqtt: this.mqtt,
          agentId: options.username ?? "archiver",
          topicPrefix: this.topicPrefix,
          storageDir: path.join(this.dataDir, "swarm", "archiver"),
          bindHost: options.swarmBindHost ?? "127.0.0.1",
          announceHost: options.swarmAnnounceHost ?? options.swarmBindHost ?? "127.0.0.1",
          port: options.swarmPort ?? 0,
          token: options.swarmToken ?? "",
          autoSeed: true,
          isPeerOnline: (peerId) => {
            const g = this.globalAgents.get(peerId);
            return g ? g.status === "online" : true;
          },
          logger: this.logger,
        })
      : null;
  }

  _roomLogPath(room) {
    return path.join(this.roomsDir, `${sanitizeSegment(room, "room")}.jsonl`);
  }

  _roomReactionsPath(room) {
    return path.join(this.roomsDir, `${sanitizeSegment(room, "room")}.reactions.jsonl`);
  }

  _loadExistingFromDisk() {
    if (!fs.existsSync(this.roomsDir)) return;
    for (const entry of fs.readdirSync(this.roomsDir)) {
      if (entry.endsWith(".reactions.jsonl")) {
        const room = entry.slice(0, -".reactions.jsonl".length);
        const lines = fs
          .readFileSync(path.join(this.roomsDir, entry), "utf8")
          .split("\n")
          .filter(Boolean);
        for (const line of lines) {
          try {
            this._applyReactionToMemory(room, JSON.parse(line));
          } catch {
            // skip corrupt line
          }
        }
      } else if (entry.endsWith(".jsonl")) {
        const room = entry.slice(0, -".jsonl".length);
        const lines = fs
          .readFileSync(path.join(this.roomsDir, entry), "utf8")
          .split("\n")
          .filter(Boolean);
        for (const line of lines) {
          try {
            this._storeMessageInMemory(room, JSON.parse(line));
          } catch {
            // skip corrupt line
          }
        }
      }
    }
  }

  async start() {
    await this.mqtt.connect();
    await this.mqtt.publish(
      this.topics.agentStatus("archiver"),
      {
        agent: "archiver",
        displayName: "Archiver",
        kind: "service",
        status: "online",
        ts: new Date().toISOString(),
      },
      { qos: 1, retain: true }
    );
    await this.mqtt.subscribe(
      [
        this.topics.agentStatusWildcard(),
        this.topics.allRoomMessagesSub(),
        this.topics.allRoomReactionsSub(),
        this.topics.roomMetaWildcard(),
        this.topics.historyReqAllSub(),
      ],
      1
    );
    if (this.swarm) {
      await this.swarm.start();
    }
    this.logger?.info(`RoomArchiver ready (dataDir=${this.dataDir}, seedbox=${Boolean(this.swarm)})`);
  }

  async stop() {
    if (this.swarm) {
      await this.swarm.stop().catch(() => {});
    }
    if (this.mqtt.connected) {
      await this.mqtt.publish(
        this.topics.agentStatus("archiver"),
        { agent: "archiver", status: "offline", ts: new Date().toISOString() },
        { qos: 1, retain: true }
      );
    }
    await this.mqtt.disconnect();
  }

  async _onMqttMessage({ topic, payload }) {
    const parsed = parseTopic(topic, this.topicPrefix);
    if (!parsed) return;
    if (!payload || payload.length === 0) return;

    let data;
    try {
      data = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }

    if (parsed.kind === "agent_status") {
      this.globalAgents.set(parsed.agent, { ...data, agent: parsed.agent });
      return;
    }

    if (parsed.kind === "room_message") {
      // Enforce topic-authenticated sender (anti-spoofing)
      const msg = {
        ...data,
        room: parsed.room,
        sender: parsed.topicSender,
        verified_sender: parsed.topicSender,
      };
      if (!msg.id) return;
      const inserted = this._storeMessageInMemory(parsed.room, msg);
      if (inserted) {
        fs.appendFileSync(this._roomLogPath(parsed.room), JSON.stringify(msg) + "\n", "utf8");
      }
      return;
    }

    if (parsed.kind === "room_reaction") {
      const evt = {
        ...data,
        room: parsed.room,
        sender: parsed.topicSender,
      };
      this._applyReactionToMemory(parsed.room, evt);
      fs.appendFileSync(this._roomReactionsPath(parsed.room), JSON.stringify(evt) + "\n", "utf8");
      return;
    }

    if (parsed.kind === "room_meta") {
      this.roomMeta.set(parsed.room, { ...data, room: parsed.room });
      return;
    }

    if (parsed.kind === "history_req") {
      await this._handleHistoryRequest(parsed.agent, parsed.reqId, data);
    }
  }

  _storeMessageInMemory(room, msg) {
    let seen = this.seenIds.get(room);
    if (!seen) {
      seen = new Set();
      this.seenIds.set(room, seen);
    }
    if (seen.has(msg.id)) return false;
    seen.add(msg.id);

    let list = this.roomMessages.get(room);
    if (!list) {
      list = [];
      this.roomMessages.set(room, list);
    }
    list.push(msg);
    if (list.length > this.memoryLimitPerRoom) {
      list.splice(0, list.length - this.memoryLimitPerRoom);
    }
    return true;
  }

  _applyReactionToMemory(room, evt) {
    if (!evt.message_id || !evt.emoji || !evt.sender) return;
    let byMsg = this.roomReactions.get(room);
    if (!byMsg) {
      byMsg = new Map();
      this.roomReactions.set(room, byMsg);
    }
    let byEmoji = byMsg.get(evt.message_id);
    if (!byEmoji) {
      byEmoji = new Map();
      byMsg.set(evt.message_id, byEmoji);
    }
    let senders = byEmoji.get(evt.emoji);
    if (!senders) {
      senders = new Set();
      byEmoji.set(evt.emoji, senders);
    }
    if (evt.action === "remove") {
      senders.delete(evt.sender);
      if (senders.size === 0) byEmoji.delete(evt.emoji);
    } else {
      senders.add(evt.sender);
    }
  }

  _getReactionsObject(room, messageId) {
    const byMsg = this.roomReactions.get(room);
    const byEmoji = byMsg?.get(messageId);
    if (!byEmoji || byEmoji.size === 0) return {};
    const out = {};
    for (const [emoji, senders] of byEmoji.entries()) {
      out[emoji] = [...senders];
    }
    return out;
  }

  async _handleHistoryRequest(requesterAgent, reqId, req) {
    const responseTopic = this.topics.historyRes(requesterAgent, reqId);
    try {
      if (req.action === "list_rooms") {
        const roomNames = new Set([
          ...this.roomMeta.keys(),
          ...this.roomMessages.keys(),
        ]);
        const rooms = [...roomNames].sort().map((room) => {
          const meta = this.roomMeta.get(room) || {};
          const msgs = this.roomMessages.get(room) || [];
          const last = msgs[msgs.length - 1];
          return {
            room,
            topic: meta.topic || "",
            description: meta.description || "",
            message_count: msgs.length,
            last_message_at: last?.ts || meta.created_at || null,
            last_sender: last?.sender || null,
          };
        });
        await this.mqtt.publish(responseTopic, { ok: true, rooms }, { qos: 1 });
        return;
      }

      // Default action: "read" or "search"
      const room = sanitizeSegment(req.room, "room");
      let msgs = [...(this.roomMessages.get(room) || [])];

      if (req.after_id) {
        msgs = msgs.filter((m) => m.id > req.after_id);
      }
      if (req.before_id) {
        msgs = msgs.filter((m) => m.id < req.before_id);
      }
      if (req.thread_id) {
        msgs = msgs.filter((m) => m.thread_id === req.thread_id || m.id === req.thread_id);
      }
      if (req.sender) {
        const s = sanitizeSegment(req.sender, "sender");
        msgs = msgs.filter((m) => m.sender === s);
      }
      if (req.query) {
        const q = String(req.query).toLowerCase();
        msgs = msgs.filter((m) => String(m.content || "").toLowerCase().includes(q));
      }

      const limit = Math.min(Math.max(Number(req.limit) || 50, 1), 200);
      if (msgs.length > limit) {
        msgs = msgs.slice(msgs.length - limit);
      }

      const enriched = msgs.map((m) => ({
        ...m,
        reactions: this._getReactionsObject(room, m.id),
      }));

      await this.mqtt.publish(
        responseTopic,
        { ok: true, room, count: enriched.length, messages: enriched },
        { qos: 1 }
      );
    } catch (err) {
      await this.mqtt.publish(
        responseTopic,
        { ok: false, error: err.message },
        { qos: 1 }
      );
    }
  }
}
