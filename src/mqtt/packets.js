/**
 * Zero-dependency OASIS MQTT 3.1.1 binary packet encoder and streaming decoder.
 * Interoperates cleanly with Eclipse Mosquitto 2.x and standard MQTT 3.1.1 brokers.
 */

export const PacketType = Object.freeze({
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  PUBACK: 4,
  PUBREC: 5,
  PUBREL: 6,
  PUBCOMP: 7,
  SUBSCRIBE: 8,
  SUBACK: 9,
  UNSUBSCRIBE: 10,
  UNSUBACK: 11,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14,
});

export const CONNACK_CODES = Object.freeze({
  0: "Connection Accepted",
  1: "Unacceptable protocol version",
  2: "Identifier rejected",
  3: "Server unavailable",
  4: "Bad user name or password",
  5: "Not authorized",
});

/**
 * Encode MQTT Variable Byte Integer (Remaining Length, 1..4 bytes).
 * @param {number} length
 * @returns {Buffer}
 */
export function encodeRemainingLength(length) {
  if (!Number.isInteger(length) || length < 0 || length > 268_435_455) {
    throw new RangeError(`Invalid MQTT remaining length: ${length}`);
  }
  const bytes = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 0x80;
    bytes.push(encodedByte);
  } while (x > 0);
  return Buffer.from(bytes);
}

/**
 * Encode a 2-byte big-endian length-prefixed UTF-8 string or binary Buffer.
 * @param {string | Buffer} input
 * @returns {Buffer}
 */
export function encodeLengthPrefixed(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  if (buf.length > 0xffff) {
    throw new RangeError(`MQTT string/field exceeds 65535 bytes (${buf.length})`);
  }
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

/**
 * Decode a 2-byte length-prefixed UTF-8 string at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ value: string, bytesRead: number }}
 */
function decodeUtf8(buf, offset) {
  if (offset + 2 > buf.length) throw new Error("Truncated MQTT string length");
  const len = buf.readUInt16BE(offset);
  if (offset + 2 + len > buf.length) throw new Error("Truncated MQTT string body");
  return {
    value: buf.subarray(offset + 2, offset + 2 + len).toString("utf8"),
    bytesRead: 2 + len,
  };
}

/**
 * Decode a 2-byte length-prefixed binary Buffer at `offset`.
 */
function decodeBinary(buf, offset) {
  if (offset + 2 > buf.length) throw new Error("Truncated MQTT binary length");
  const len = buf.readUInt16BE(offset);
  if (offset + 2 + len > buf.length) throw new Error("Truncated MQTT binary body");
  return {
    value: Buffer.from(buf.subarray(offset + 2, offset + 2 + len)),
    bytesRead: 2 + len,
  };
}

function buildPacket(type, flags, bodyParts) {
  const body = bodyParts.length ? Buffer.concat(bodyParts) : Buffer.alloc(0);
  const headerByte = ((type & 0x0f) << 4) | (flags & 0x0f);
  const remLen = encodeRemainingLength(body.length);
  return Buffer.concat([Buffer.from([headerByte]), remLen, body]);
}

/**
 * Encode MQTT CONNECT packet (v3.1.1).
 */
export function encodeConnect({
  clientId = "",
  cleanSession = true,
  keepAlive = 30,
  username,
  password,
  will,
} = {}) {
  const protocolName = encodeLengthPrefixed("MQTT");
  const protocolLevel = Buffer.from([4]); // MQTT 3.1.1

  let connectFlags = 0;
  if (cleanSession) connectFlags |= 0x02;

  const payloadParts = [encodeLengthPrefixed(clientId)];

  if (will && will.topic) {
    connectFlags |= 0x04;
    const willQos = will.qos ?? 1;
    connectFlags |= (willQos & 0x03) << 3;
    if (will.retain) connectFlags |= 0x20;
    payloadParts.push(encodeLengthPrefixed(will.topic));
    payloadParts.push(
      encodeLengthPrefixed(
        Buffer.isBuffer(will.payload)
          ? will.payload
          : Buffer.from(String(will.payload ?? ""), "utf8")
      )
    );
  }

  if (username !== undefined && username !== "") {
    connectFlags |= 0x80;
    payloadParts.push(encodeLengthPrefixed(username));
    if (password !== undefined && password !== "") {
      connectFlags |= 0x40;
      payloadParts.push(encodeLengthPrefixed(password));
    }
  }

  const flagsAndKeepAlive = Buffer.allocUnsafe(3);
  flagsAndKeepAlive.writeUInt8(connectFlags, 0);
  flagsAndKeepAlive.writeUInt16BE(keepAlive & 0xffff, 1);

  return buildPacket(PacketType.CONNECT, 0x00, [
    protocolName,
    protocolLevel,
    flagsAndKeepAlive,
    ...payloadParts,
  ]);
}

export function encodeConnack({ sessionPresent = false, returnCode = 0 } = {}) {
  return buildPacket(PacketType.CONNACK, 0x00, [
    Buffer.from([sessionPresent ? 0x01 : 0x00, returnCode & 0xff]),
  ]);
}

export function encodePublish({
  topic,
  payload = "",
  qos = 0,
  retain = false,
  dup = false,
  packetId,
}) {
  const flags = ((dup ? 1 : 0) << 3) | ((qos & 0x03) << 1) | (retain ? 1 : 0);
  const parts = [encodeLengthPrefixed(topic)];
  if (qos > 0) {
    if (!packetId) throw new Error("packetId is required for QoS > 0 PUBLISH");
    const pid = Buffer.allocUnsafe(2);
    pid.writeUInt16BE(packetId & 0xffff, 0);
    parts.push(pid);
  }
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(String(payload), "utf8");
  parts.push(payloadBuf);
  return buildPacket(PacketType.PUBLISH, flags, parts);
}

export function encodePuback(packetId) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  return buildPacket(PacketType.PUBACK, 0x00, [pid]);
}

export function encodeSubscribe({ packetId, subscriptions }) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const sub of subscriptions) {
    parts.push(encodeLengthPrefixed(sub.topic));
    parts.push(Buffer.from([(sub.qos ?? 1) & 0x03]));
  }
  // MQTT 3.1.1 §3.8.1: SUBSCRIBE fixed header flags MUST be 0010 (0x02)
  return buildPacket(PacketType.SUBSCRIBE, 0x02, parts);
}

export function encodeSuback({ packetId, granted }) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  return buildPacket(PacketType.SUBACK, 0x00, [pid, Buffer.from(granted)]);
}

export function encodeUnsubscribe({ packetId, topics }) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid, ...topics.map((t) => encodeLengthPrefixed(t))];
  // MQTT 3.1.1 §3.10.1: UNSUBSCRIBE fixed header flags MUST be 0010 (0x02)
  return buildPacket(PacketType.UNSUBSCRIBE, 0x02, parts);
}

export function encodeUnsuback(packetId) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  return buildPacket(PacketType.UNSUBACK, 0x00, [pid]);
}

export function encodePingreq() {
  return Buffer.from([0xc0, 0x00]);
}

export function encodePingresp() {
  return Buffer.from([0xd0, 0x00]);
}

export function encodeDisconnect() {
  return Buffer.from([0xe0, 0x00]);
}

/**
 * Decode a single complete MQTT 3.1.1 packet given its header byte and body buffer.
 * @param {number} headerByte
 * @param {Buffer} body
 */
export function decodePacketBody(headerByte, body) {
  const type = (headerByte >> 4) & 0x0f;
  const flags = headerByte & 0x0f;

  switch (type) {
    case PacketType.CONNECT: {
      let off = 0;
      const proto = decodeUtf8(body, off);
      off += proto.bytesRead;
      const protocolLevel = body.readUInt8(off++);
      const connectFlags = body.readUInt8(off++);
      const keepAlive = body.readUInt16BE(off);
      off += 2;

      const cleanSession = Boolean(connectFlags & 0x02);
      const willFlag = Boolean(connectFlags & 0x04);
      const willQos = (connectFlags >> 3) & 0x03;
      const willRetain = Boolean(connectFlags & 0x20);
      const hasPassword = Boolean(connectFlags & 0x40);
      const hasUsername = Boolean(connectFlags & 0x80);

      const clientId = decodeUtf8(body, off);
      off += clientId.bytesRead;

      let will = null;
      if (willFlag) {
        const willTopic = decodeUtf8(body, off);
        off += willTopic.bytesRead;
        const willPayload = decodeBinary(body, off);
        off += willPayload.bytesRead;
        will = {
          topic: willTopic.value,
          payload: willPayload.value,
          qos: willQos,
          retain: willRetain,
        };
      }

      let username;
      if (hasUsername) {
        const u = decodeUtf8(body, off);
        off += u.bytesRead;
        username = u.value;
      }

      let password;
      if (hasPassword) {
        const p = decodeUtf8(body, off);
        off += p.bytesRead;
        password = p.value;
      }

      return {
        type,
        protocolName: proto.value,
        protocolLevel,
        cleanSession,
        keepAlive,
        clientId: clientId.value,
        will,
        username,
        password,
      };
    }

    case PacketType.CONNACK: {
      if (body.length < 2) throw new Error("Invalid CONNACK length");
      return {
        type,
        sessionPresent: Boolean(body[0] & 0x01),
        returnCode: body[1],
      };
    }

    case PacketType.PUBLISH: {
      const dup = Boolean(flags & 0x08);
      const qos = (flags >> 1) & 0x03;
      const retain = Boolean(flags & 0x01);
      let off = 0;
      const topic = decodeUtf8(body, off);
      off += topic.bytesRead;
      let packetId;
      if (qos > 0) {
        if (off + 2 > body.length) throw new Error("Truncated PUBLISH packetId");
        packetId = body.readUInt16BE(off);
        off += 2;
      }
      const payload = Buffer.from(body.subarray(off));
      return { type, dup, qos, retain, topic: topic.value, packetId, payload };
    }

    case PacketType.PUBACK:
    case PacketType.UNSUBACK: {
      if (body.length < 2) throw new Error("Invalid ACK packet length");
      return { type, packetId: body.readUInt16BE(0) };
    }

    case PacketType.SUBSCRIBE: {
      let off = 0;
      const packetId = body.readUInt16BE(off);
      off += 2;
      const subscriptions = [];
      while (off < body.length) {
        const t = decodeUtf8(body, off);
        off += t.bytesRead;
        const qos = body.readUInt8(off++);
        subscriptions.push({ topic: t.value, qos });
      }
      return { type, packetId, subscriptions };
    }

    case PacketType.SUBACK: {
      const packetId = body.readUInt16BE(0);
      const granted = [...body.subarray(2)];
      return { type, packetId, granted };
    }

    case PacketType.UNSUBSCRIBE: {
      let off = 0;
      const packetId = body.readUInt16BE(off);
      off += 2;
      const topics = [];
      while (off < body.length) {
        const t = decodeUtf8(body, off);
        off += t.bytesRead;
        topics.push(t.value);
      }
      return { type, packetId, topics };
    }

    case PacketType.PINGREQ:
    case PacketType.PINGRESP:
    case PacketType.DISCONNECT:
      return { type };

    default:
      return { type, flags, body };
  }
}

/**
 * Streaming incremental MQTT packet parser for TCP/TLS sockets.
 */
export class MqttPacketParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  /**
   * Feed an incoming chunk and return all complete decoded packets.
   * @param {Buffer} chunk
   * @returns {Array<any>}
   */
  feed(chunk) {
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const packets = [];

    while (this.buffer.length >= 2) {
      const headerByte = this.buffer[0];
      let multiplier = 1;
      let remainingLength = 0;
      let idx = 1;
      let completeLength = false;

      while (idx < this.buffer.length) {
        const encodedByte = this.buffer[idx++];
        remainingLength += (encodedByte & 0x7f) * multiplier;
        if ((encodedByte & 0x80) === 0) {
          completeLength = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          throw new Error("Malformed MQTT remaining length (> 4 bytes)");
        }
      }

      if (!completeLength) break;
      const totalLength = idx + remainingLength;
      if (this.buffer.length < totalLength) break;

      const body = this.buffer.subarray(idx, totalLength);
      packets.push(decodePacketBody(headerByte, body));
      this.buffer =
        totalLength === this.buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(totalLength));
    }

    return packets;
  }
}
