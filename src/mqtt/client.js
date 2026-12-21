import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import {
  CONNACK_CODES,
  MqttPacketParser,
  PacketType,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePuback,
  encodePublish,
  encodeSubscribe,
  encodeUnsubscribe,
} from "./packets.js";

/**
 * Zero-dependency MQTT 3.1.1 client supporting MQTTS (TLS / mTLS) and MQTT (TCP).
 * Designed for direct interoperability with Eclipse Mosquitto 2.x.
 */
export class MqttClient extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.url - e.g. "mqtts://broker.example.com:8883" or "mqtt://127.0.0.1:1883"
   * @param {string} options.clientId
   * @param {boolean} [options.cleanSession=true]
   * @param {number} [options.keepAlive=30]
   * @param {string} [options.username]
   * @param {string} [options.password]
   * @param {{ topic: string, payload: string|Buffer, qos?: number, retain?: boolean }} [options.will]
   * @param {{ ca?: Buffer|string, cert?: Buffer|string, key?: Buffer|string, rejectUnauthorized?: boolean, servername?: string }} [options.tls]
   * @param {boolean} [options.autoReconnect=true]
   * @param {number} [options.ackTimeoutMs=10000]
   * @param {any} [options.logger]
   */
  constructor(options) {
    super();
    this.url = new URL(options.url);
    if (!["mqtt:", "mqtts:"].includes(this.url.protocol)) {
      throw new Error(`Unsupported MQTT protocol "${this.url.protocol}". Use mqtts:// or mqtt://`);
    }
    this.isTls = this.url.protocol === "mqtts:";
    this.host = this.url.hostname;
    this.port = Number(this.url.port) || (this.isTls ? 8883 : 1883);
    this.clientId = options.clientId;
    this.cleanSession = options.cleanSession ?? true;
    this.keepAlive = options.keepAlive ?? 30;
    this.username = options.username ?? (this.url.username ? decodeURIComponent(this.url.username) : undefined);
    this.password = options.password ?? (this.url.password ? decodeURIComponent(this.url.password) : undefined);
    this.will = options.will ?? null;
    this.tlsOptions = options.tls ?? {};
    this.autoReconnect = options.autoReconnect ?? true;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 10_000;
    this.logger = options.logger ?? null;

    this.socket = null;
    this.parser = new MqttPacketParser();
    this.connected = false;
    this.closed = false;
    this._nextPacketId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this._pendingAcks = new Map();
    /** @type {Map<string, number>} Active subscriptions for auto-resubscribe on reconnect */
    this._subscriptions = new Map();
    this._pingTimer = null;
    this._pingPending = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._tlsInfo = null;
  }

  get tlsInfo() {
    return this._tlsInfo;
  }

  _allocPacketId() {
    const id = this._nextPacketId;
    this._nextPacketId = this._nextPacketId >= 65535 ? 1 : this._nextPacketId + 1;
    return id;
  }

  /**
   * Connect to the MQTT/MQTTS broker and resolve on CONNACK.
   * @returns {Promise<{ sessionPresent: boolean, tls: any }>}
   */
  connect() {
    this.closed = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const onConnect = () => {
        this.parser = new MqttPacketParser();
        if (this.isTls && this.socket) {
          const cipher = this.socket.getCipher?.();
          const peer = this.socket.getPeerCertificate?.();
          this._tlsInfo = {
            encrypted: true,
            authorized: this.socket.authorized,
            protocol: this.socket.getProtocol?.(),
            cipher: cipher?.name,
            peerCN: peer?.subject?.CN,
          };
        } else {
          this._tlsInfo = { encrypted: false };
        }

        const connectBuf = encodeConnect({
          clientId: this.clientId,
          cleanSession: this.cleanSession,
          keepAlive: this.keepAlive,
          username: this.username,
          password: this.password,
          will: this.will,
        });
        this.socket.write(connectBuf);
      };

      let socket;
      if (this.isTls) {
        const opts = {
          host: this.host,
          port: this.port,
          rejectUnauthorized: this.tlsOptions.rejectUnauthorized ?? true,
          servername:
            this.tlsOptions.servername ??
            (net.isIP(this.host) ? undefined : this.host),
        };
        if (this.tlsOptions.ca) opts.ca = this.tlsOptions.ca;
        if (this.tlsOptions.cert) opts.cert = this.tlsOptions.cert;
        if (this.tlsOptions.key) opts.key = this.tlsOptions.key;
        socket = tls.connect(opts, onConnect);
      } else {
        socket = net.connect({ host: this.host, port: this.port }, onConnect);
      }

      this.socket = socket;

      const connectTimeout = setTimeout(() => {
        const err = new Error(`MQTT connect timed out after ${this.ackTimeoutMs}ms (${this.host}:${this.port})`);
        socket.destroy(err);
        fail(err);
      }, this.ackTimeoutMs);

      socket.on("data", (chunk) => {
        let packets;
        try {
          packets = this.parser.feed(chunk);
        } catch (err) {
          this.logger?.error("MQTT packet parse error", err);
          socket.destroy(err);
          return;
        }

        for (const pkt of packets) {
          if (pkt.type === PacketType.CONNACK && !settled) {
            clearTimeout(connectTimeout);
            if (pkt.returnCode !== 0) {
              const reason = CONNACK_CODES[pkt.returnCode] || `code ${pkt.returnCode}`;
              const err = new Error(`MQTT CONNACK refused: ${reason}`);
              socket.destroy();
              fail(err);
              return;
            }
            settled = true;
            this.connected = true;
            this._reconnectAttempt = 0;
            this._startKeepAlive();
            this._resubscribeAll().catch((err) =>
              this.logger?.warn("Failed to resubscribe after reconnect", err)
            );
            this.emit("connect", { sessionPresent: pkt.sessionPresent, tls: this._tlsInfo });
            resolve({ sessionPresent: pkt.sessionPresent, tls: this._tlsInfo });
            continue;
          }
          this._handlePacket(pkt);
        }
      });

      socket.on("error", (err) => {
        clearTimeout(connectTimeout);
        this.logger?.debug?.("MQTT socket error", err.message);
        if (!settled) {
          fail(err);
        } else if (this.listenerCount("error") > 0) {
          this.emit("error", err);
        }
      });

      socket.on("close", () => {
        clearTimeout(connectTimeout);
        const wasConnected = this.connected;
        this.connected = false;
        this._stopKeepAlive();
        this._rejectPendingAcks(new Error("MQTT connection closed"));
        if (!settled) {
          fail(new Error("MQTT socket closed before CONNACK"));
        } else if (wasConnected) {
          this.emit("close");
        }
        if (!this.closed && this.autoReconnect && settled) {
          this._scheduleReconnect();
        }
      });
    });
  }

  _handlePacket(pkt) {
    switch (pkt.type) {
      case PacketType.PUBLISH: {
        if (pkt.qos === 1 && pkt.packetId !== undefined) {
          this._rawWrite(encodePuback(pkt.packetId));
        }
        this.emit("message", {
          topic: pkt.topic,
          payload: pkt.payload,
          qos: pkt.qos,
          retain: pkt.retain,
          dup: pkt.dup,
        });
        break;
      }
      case PacketType.PUBACK:
      case PacketType.UNSUBACK: {
        const pending = this._pendingAcks.get(pkt.packetId);
        if (pending) {
          clearTimeout(pending.timer);
          this._pendingAcks.delete(pkt.packetId);
          pending.resolve(pkt);
        }
        break;
      }
      case PacketType.SUBACK: {
        const pending = this._pendingAcks.get(pkt.packetId);
        if (pending) {
          clearTimeout(pending.timer);
          this._pendingAcks.delete(pkt.packetId);
          pending.resolve(pkt);
        }
        break;
      }
      case PacketType.PINGRESP: {
        this._pingPending = false;
        break;
      }
      default:
        break;
    }
  }

  _rawWrite(buf) {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("MQTT socket is not connected");
    }
    this.socket.write(buf);
  }

  _waitForAck(packetId, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingAcks.delete(packetId);
        reject(new Error(`MQTT ${label} timed out for packetId=${packetId}`));
      }, this.ackTimeoutMs);
      this._pendingAcks.set(packetId, { resolve, reject, timer });
    });
  }

  _rejectPendingAcks(err) {
    for (const [id, pending] of this._pendingAcks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this._pendingAcks.delete(id);
    }
  }

  _startKeepAlive() {
    this._stopKeepAlive();
    if (!this.keepAlive || this.keepAlive <= 0) return;
    const intervalMs = Math.max(2000, Math.floor(this.keepAlive * 1000 * 0.75));
    this._pingPending = false;
    this._pingTimer = setInterval(() => {
      if (!this.connected || !this.socket || this.socket.destroyed) return;
      if (this._pingPending) {
        this.logger?.warn("MQTT keepalive PINGRESP missed; resetting socket");
        this.socket.destroy(new Error("MQTT keepalive timeout"));
        return;
      }
      this._pingPending = true;
      try {
        this._rawWrite(encodePingreq());
      } catch {
        this._stopKeepAlive();
      }
    }, intervalMs);
    this._pingTimer.unref?.();
  }

  _stopKeepAlive() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    this._pingPending = false;
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this.closed) return;
    const delay = Math.min(30_000, 500 * Math.pow(2, this._reconnectAttempt++));
    this.logger?.info(`Reconnecting to MQTT broker in ${delay}ms...`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this.closed) return;
      this.connect().catch((err) => {
        this.logger?.warn("MQTT reconnect failed", err.message);
        if (!this.closed) this._scheduleReconnect();
      });
    }, delay);
    this._reconnectTimer.unref?.();
  }

  async _resubscribeAll() {
    if (this._subscriptions.size === 0) return;
    const subs = [...this._subscriptions.entries()].map(([topic, qos]) => ({ topic, qos }));
    const packetId = this._allocPacketId();
    const ack = this._waitForAck(packetId, "SUBACK");
    this._rawWrite(encodeSubscribe({ packetId, subscriptions: subs }));
    await ack;
  }

  /**
   * Publish a message to a topic.
   * @param {string} topic
   * @param {string | Buffer | object} payload
   * @param {{ qos?: 0 | 1, retain?: boolean }} [opts]
   */
  async publish(topic, payload, opts = {}) {
    if (!this.connected) {
      throw new Error("Cannot publish: MQTT client is not connected");
    }
    const qos = opts.qos ?? 1;
    const retain = opts.retain ?? false;
    const raw =
      Buffer.isBuffer(payload)
        ? payload
        : typeof payload === "string"
          ? Buffer.from(payload, "utf8")
          : Buffer.from(JSON.stringify(payload), "utf8");

    if (qos === 0) {
      this._rawWrite(encodePublish({ topic, payload: raw, qos: 0, retain }));
      return;
    }
    const packetId = this._allocPacketId();
    const ack = this._waitForAck(packetId, "PUBACK");
    this._rawWrite(encodePublish({ topic, payload: raw, qos: 1, retain, packetId }));
    await ack;
  }

  /**
   * Subscribe to one or more topic filters.
   * @param {string | string[]} topics
   * @param {0 | 1} [qos=1]
   */
  async subscribe(topics, qos = 1) {
    const list = Array.isArray(topics) ? topics : [topics];
    for (const t of list) this._subscriptions.set(t, qos);
    if (!this.connected) return;
    const packetId = this._allocPacketId();
    const ack = this._waitForAck(packetId, "SUBACK");
    this._rawWrite(
      encodeSubscribe({
        packetId,
        subscriptions: list.map((topic) => ({ topic, qos })),
      })
    );
    const res = await ack;
    const failed = res.granted.some((code) => code === 0x80);
    if (failed) {
      throw new Error(`MQTT broker rejected subscription (ACL denied): ${list.join(", ")}`);
    }
    return res.granted;
  }

  /**
   * Unsubscribe from one or more topic filters.
   * @param {string | string[]} topics
   */
  async unsubscribe(topics) {
    const list = Array.isArray(topics) ? topics : [topics];
    for (const t of list) this._subscriptions.delete(t);
    if (!this.connected) return;
    const packetId = this._allocPacketId();
    const ack = this._waitForAck(packetId, "UNSUBACK");
    this._rawWrite(encodeUnsubscribe({ packetId, topics: list }));
    await ack;
  }

  /**
   * Gracefully disconnect from the broker (suppresses LWT per MQTT spec).
   */
  async disconnect() {
    this.closed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._stopKeepAlive();
    if (this.socket && !this.socket.destroyed) {
      try {
        if (this.connected) this.socket.write(encodeDisconnect());
      } catch {
        // ignore write errors during teardown
      }
      this.socket.end();
      this.socket.destroy();
    }
    this.connected = false;
    this._rejectPendingAcks(new Error("MQTT client disconnected"));
  }
}
