import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import {
  MqttPacketParser,
  PacketType,
  encodeConnack,
  encodePingresp,
  encodePuback,
  encodePublish,
  encodeSuback,
  encodeUnsuback,
} from "../mqtt/packets.js";
import { DEFAULT_TOPIC_PREFIX, mqttTopicMatches } from "../protocol.js";

/**
 * Default Mosquitto-equivalent ACL check for agentchat topics.
 * Mirrors deploy/mosquitto/acl.conf so dev/test enforces the exact same boundaries.
 */
export function defaultAclCheck({ username, action, topic, prefix = DEFAULT_TOPIC_PREFIX }) {
  if (!username) return false;
  if (username === "archiver" || username === "admin") return true;

  const p = prefix.replace(/\/+$/, "");
  if (action === "write") {
    const writePatterns = [
      `${p}/agents/${username}/status`,
      `${p}/rooms/+/messages/${username}`,
      `${p}/rooms/+/reactions/${username}`,
      `${p}/rooms/+/presence/${username}`,
      `${p}/rooms/+/typing/${username}`,
      `${p}/rooms/+/floor`,
      `${p}/rooms/+/meta`,
      `${p}/dm/+/${username}`,
      `${p}/history/req/${username}/+`,
      `${p}/swarm/+/meta`,
      `${p}/swarm/+/peers/${username}`,
    ];
    return writePatterns.some((pat) => mqttTopicMatches(pat, topic));
  }

  if (action === "read") {
    const readPatterns = [
      `${p}/agents/+/status`,
      `${p}/rooms/+/messages/+`,
      `${p}/rooms/+/reactions/+`,
      `${p}/rooms/+/presence/+`,
      `${p}/rooms/+/typing/+`,
      `${p}/rooms/+/floor`,
      `${p}/rooms/+/meta`,
      `${p}/dm/${username}/+`,
      `${p}/history/res/${username}/+`,
      `${p}/swarm/+/meta`,
      `${p}/swarm/+/peers/+`,
    ];
    return readPatterns.some((pat) => mqttTopicMatches(pat, topic));
  }

  return false;
}

/**
 * Lightweight, standards-compliant MQTT 3.1.1 broker (MQTTS TLS/mTLS + MQTT TCP).
 * Intended for local development and automated end-to-end testing; in production,
 * swap this seamlessly for Eclipse Mosquitto 2.x with deploy/mosquitto/mosquitto.conf.
 */
export class EmbeddedMqttBroker extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=0]
   * @param {{ key: Buffer|string, cert: Buffer|string, ca?: Buffer|string, requestCert?: boolean, rejectUnauthorized?: boolean }} [options.tls]
   * @param {boolean} [options.useIdentityAsUsername=false]
   * @param {boolean} [options.enforceAcl=true]
   * @param {string} [options.topicPrefix]
   * @param {Record<string, string>} [options.users] Optional username->password map
   * @param {any} [options.logger]
   */
  constructor(options = {}) {
    super();
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.tlsOptions = options.tls ?? null;
    this.useIdentityAsUsername = options.useIdentityAsUsername ?? false;
    this.enforceAcl = options.enforceAcl ?? true;
    this.topicPrefix = options.topicPrefix ?? DEFAULT_TOPIC_PREFIX;
    this.users = options.users ?? null;
    this.logger = options.logger ?? null;

    this.server = null;
    /** @type {Set<any>} */
    this.clients = new Set();
    /** @type {Map<string, { payload: Buffer, qos: number }>} */
    this.retained = new Map();
    this._nextOutPacketId = 1;
  }

  _allocPacketId() {
    const id = this._nextOutPacketId;
    this._nextOutPacketId = this._nextOutPacketId >= 65535 ? 1 : this._nextOutPacketId + 1;
    return id;
  }

  /**
   * Start listening and return bound address details.
   */
  start() {
    return new Promise((resolve, reject) => {
      const onConn = (socket) => this._handleSocket(socket);
      if (this.tlsOptions) {
        this.server = tls.createServer(
          {
            key: this.tlsOptions.key,
            cert: this.tlsOptions.cert,
            ca: this.tlsOptions.ca,
            requestCert: this.tlsOptions.requestCert ?? false,
            rejectUnauthorized: this.tlsOptions.rejectUnauthorized ?? false,
            minVersion: "TLSv1.2",
          },
          onConn
        );
      } else {
        this.server = net.createServer(onConn);
      }

      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        const proto = this.tlsOptions ? "mqtts" : "mqtt";
        const url = `${proto}://${this.host}:${boundPort}`;
        this.logger?.info(`Embedded MQTT broker listening on ${url}`);
        resolve({ host: this.host, port: boundPort, url });
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      for (const client of this.clients) {
        client.cleanDisconnect = true;
        client.socket.destroy();
      }
      this.clients.clear();
      if (!this.server) return resolve();
      this.server.close(() => {
        this.server = null;
        resolve();
      });
    });
  }

  _handleSocket(socket) {
    const parser = new MqttPacketParser();
    const state = {
      socket,
      clientId: "",
      username: "",
      connected: false,
      cleanDisconnect: false,
      will: null,
      /** @type {Map<string, number>} */
      subscriptions: new Map(),
    };
    this.clients.add(state);

    socket.on("data", (chunk) => {
      let packets;
      try {
        packets = parser.feed(chunk);
      } catch (err) {
        this.logger?.warn("Broker packet decode error", err.message);
        socket.destroy();
        return;
      }

      for (const pkt of packets) {
        this._handlePacket(state, pkt);
      }
    });

    socket.on("error", () => {
      // handled on close
    });

    socket.on("close", () => {
      this.clients.delete(state);
      if (state.connected && !state.cleanDisconnect && state.will) {
        const w = state.will;
        this.logger?.debug?.(`Publishing LWT for ${state.clientId} on ${w.topic}`);
        this._routePublish({
          topic: w.topic,
          payload: w.payload,
          qos: w.qos,
          retain: w.retain,
          senderUsername: state.username,
        });
      }
    });
  }

  _handlePacket(state, pkt) {
    switch (pkt.type) {
      case PacketType.CONNECT: {
        // Resolve username from mTLS client certificate CN if configured (like Mosquitto)
        let resolvedUser = pkt.username || "";
        if (this.tlsOptions && this.useIdentityAsUsername) {
          const peerCert = state.socket.getPeerCertificate?.();
          const cn = peerCert?.subject?.CN;
          if (!cn) {
            state.socket.write(encodeConnack({ returnCode: 5 }));
            state.socket.end();
            return;
          }
          resolvedUser = String(cn).toLowerCase();
        } else if (this.users) {
          if (!resolvedUser || this.users[resolvedUser] !== pkt.password) {
            state.socket.write(encodeConnack({ returnCode: 4 }));
            state.socket.end();
            return;
          }
        }

        // Kick duplicate clientId if already connected (MQTT 3.1.1 §3.1.4)
        if (pkt.clientId) {
          for (const other of this.clients) {
            if (other !== state && other.connected && other.clientId === pkt.clientId) {
              other.cleanDisconnect = true;
              other.socket.destroy();
            }
          }
        }

        state.clientId = pkt.clientId || `anon-${Date.now()}`;
        state.username = resolvedUser;
        state.will = pkt.will;
        state.connected = true;
        state.socket.write(encodeConnack({ sessionPresent: false, returnCode: 0 }));
        this.emit("clientConnect", { clientId: state.clientId, username: state.username });
        break;
      }

      case PacketType.PUBLISH: {
        if (!state.connected) return;
        const allowed =
          !this.enforceAcl ||
          defaultAclCheck({
            username: state.username,
            action: "write",
            topic: pkt.topic,
            prefix: this.topicPrefix,
          });

        if (pkt.qos === 1 && pkt.packetId !== undefined) {
          state.socket.write(encodePuback(pkt.packetId));
        }
        if (!allowed) {
          this.logger?.warn(
            `ACL denied WRITE by "${state.username}" on "${pkt.topic}"`
          );
          this.emit("aclDenied", {
            username: state.username,
            action: "write",
            topic: pkt.topic,
          });
          return;
        }
        this._routePublish({
          topic: pkt.topic,
          payload: pkt.payload,
          qos: pkt.qos,
          retain: pkt.retain,
          senderUsername: state.username,
        });
        break;
      }

      case PacketType.SUBSCRIBE: {
        if (!state.connected) return;
        const granted = [];
        const matchedRetained = [];
        for (const sub of pkt.subscriptions) {
          const allowed =
            !this.enforceAcl ||
            this._isSubscriptionAllowed(state.username, sub.topic);
          if (!allowed) {
            granted.push(0x80);
            this.logger?.warn(
              `ACL denied SUBSCRIBE by "${state.username}" on "${sub.topic}"`
            );
            continue;
          }
          const qos = Math.min(sub.qos, 1);
          state.subscriptions.set(sub.topic, qos);
          granted.push(qos);
          for (const [rTopic, rMsg] of this.retained.entries()) {
            if (mqttTopicMatches(sub.topic, rTopic)) {
              matchedRetained.push({ topic: rTopic, payload: rMsg.payload, qos: Math.min(qos, rMsg.qos) });
            }
          }
        }
        state.socket.write(encodeSuback({ packetId: pkt.packetId, granted }));
        // Deliver retained messages after SUBACK
        for (const msg of matchedRetained) {
          this._deliver(state, msg.topic, msg.payload, msg.qos, true);
        }
        break;
      }

      case PacketType.UNSUBSCRIBE: {
        if (!state.connected) return;
        for (const t of pkt.topics) state.subscriptions.delete(t);
        state.socket.write(encodeUnsuback(pkt.packetId));
        break;
      }

      case PacketType.PINGREQ: {
        state.socket.write(encodePingresp());
        break;
      }

      case PacketType.DISCONNECT: {
        state.cleanDisconnect = true;
        state.socket.end();
        break;
      }

      default:
        break;
    }
  }

  _isSubscriptionAllowed(username, filter) {
    if (username === "archiver" || username === "admin") return true;
    const p = this.topicPrefix.replace(/\/+$/, "");
    // Deny subscribing to another user's private DM inbox or history response
    if (filter.startsWith(`${p}/dm/`)) {
      const parts = filter.slice(p.length + 1).split("/");
      return parts[1] === username;
    }
    if (filter.startsWith(`${p}/history/res/`)) {
      const parts = filter.slice(p.length + 1).split("/");
      return parts[2] === username;
    }
    if (filter.startsWith(`${p}/history/req/`)) {
      return false;
    }
    if (filter === "#" || filter === `${p}/#`) return false;
    return true;
  }

  _routePublish({ topic, payload, qos, retain }) {
    if (retain) {
      if (payload.length === 0) {
        this.retained.delete(topic);
      } else {
        this.retained.set(topic, { payload: Buffer.from(payload), qos });
      }
    }

    for (const client of this.clients) {
      if (!client.connected || client.socket.destroyed) continue;
      let matchedQos = -1;
      for (const [filter, subQos] of client.subscriptions.entries()) {
        if (mqttTopicMatches(filter, topic)) {
          if (
            !this.enforceAcl ||
            defaultAclCheck({
              username: client.username,
              action: "read",
              topic,
              prefix: this.topicPrefix,
            })
          ) {
            matchedQos = Math.max(matchedQos, Math.min(qos, subQos));
          }
        }
      }
      if (matchedQos >= 0) {
        this._deliver(client, topic, payload, matchedQos, false);
      }
    }
  }

  _deliver(client, topic, payload, qos, retain) {
    if (client.socket.destroyed) return;
    const packetId = qos > 0 ? this._allocPacketId() : undefined;
    client.socket.write(
      encodePublish({ topic, payload, qos, retain, packetId })
    );
  }
}
