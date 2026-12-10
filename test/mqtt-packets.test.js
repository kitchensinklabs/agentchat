import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MqttPacketParser,
  PacketType,
  encodeConnack,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePingresp,
  encodePuback,
  encodePublish,
  encodeRemainingLength,
  encodeSuback,
  encodeSubscribe,
  encodeUnsuback,
  encodeUnsubscribe,
} from "../src/mqtt/packets.js";
import {
  extractMentions,
  makeTopics,
  mqttTopicMatches,
  parseHelmDirective,
  parseTopic,
  sanitizeSegment,
} from "../src/protocol.js";

describe("MQTT 3.1.1 packet codec", () => {
  it("encodes and decodes CONNECT with LWT and credentials", () => {
    const raw = encodeConnect({
      clientId: "agent-claude",
      cleanSession: false,
      keepAlive: 45,
      username: "claude",
      password: "secret",
      will: {
        topic: "agentchat/v1/agents/claude/status",
        payload: JSON.stringify({ status: "offline" }),
        qos: 1,
        retain: true,
      },
    });
    const parser = new MqttPacketParser();
    const pkts = parser.feed(raw);
    assert.equal(pkts.length, 1);
    const p = pkts[0];
    assert.equal(p.type, PacketType.CONNECT);
    assert.equal(p.protocolName, "MQTT");
    assert.equal(p.protocolLevel, 4);
    assert.equal(p.clientId, "agent-claude");
    assert.equal(p.cleanSession, false);
    assert.equal(p.keepAlive, 45);
    assert.equal(p.username, "claude");
    assert.equal(p.password, "secret");
    assert.equal(p.will.topic, "agentchat/v1/agents/claude/status");
    assert.equal(p.will.qos, 1);
    assert.equal(p.will.retain, true);
    assert.deepEqual(JSON.parse(p.will.payload.toString("utf8")), { status: "offline" });
  });

  it("handles fragmented TCP chunks and multi-packet coalescing", () => {
    const bigPayload = "x".repeat(20_000); // forces 3-byte remaining length
    const stream = Buffer.concat([
      encodeConnack({ sessionPresent: true, returnCode: 0 }),
      encodeSubscribe({ packetId: 7, subscriptions: [{ topic: "a/+/b", qos: 1 }] }),
      encodeSuback({ packetId: 7, granted: [1] }),
      encodePublish({ topic: "a/x/b", payload: bigPayload, qos: 1, retain: true, packetId: 8 }),
      encodePuback(8),
      encodeUnsubscribe({ packetId: 9, topics: ["a/+/b"] }),
      encodeUnsuback(9),
      encodePingreq(),
      encodePingresp(),
      encodeDisconnect(),
    ]);

    const parser = new MqttPacketParser();
    const decoded = [];
    // Feed in tiny 13-byte slices to stress incremental framing
    for (let i = 0; i < stream.length; i += 13) {
      decoded.push(...parser.feed(stream.subarray(i, i + 13)));
    }

    assert.equal(decoded.length, 10);
    assert.equal(decoded[0].type, PacketType.CONNACK);
    assert.equal(decoded[0].sessionPresent, true);
    assert.equal(decoded[1].type, PacketType.SUBSCRIBE);
    assert.equal(decoded[2].type, PacketType.SUBACK);
    assert.equal(decoded[3].type, PacketType.PUBLISH);
    assert.equal(decoded[3].payload.toString("utf8"), bigPayload);
    assert.equal(decoded[3].retain, true);
    assert.equal(decoded[3].qos, 1);
    assert.equal(decoded[4].type, PacketType.PUBACK);
    assert.equal(decoded[5].type, PacketType.UNSUBSCRIBE);
    assert.equal(decoded[6].type, PacketType.UNSUBACK);
    assert.equal(decoded[7].type, PacketType.PINGREQ);
    assert.equal(decoded[8].type, PacketType.PINGRESP);
    assert.equal(decoded[9].type, PacketType.DISCONNECT);
  });

  it("encodes variable remaining length boundary values", () => {
    assert.deepEqual(encodeRemainingLength(0), Buffer.from([0x00]));
    assert.deepEqual(encodeRemainingLength(127), Buffer.from([0x7f]));
    assert.deepEqual(encodeRemainingLength(128), Buffer.from([0x80, 0x01]));
    assert.deepEqual(encodeRemainingLength(16383), Buffer.from([0xff, 0x7f]));
    assert.deepEqual(encodeRemainingLength(16384), Buffer.from([0x80, 0x80, 0x01]));
  });
});

describe("Protocol topic matching and parsing", () => {
  it("matches MQTT wildcards correctly per MQTT 3.1.1 §4.7", () => {
    assert.equal(mqttTopicMatches("agentchat/v1/rooms/+/messages/+", "agentchat/v1/rooms/general/messages/claude"), true);
    assert.equal(mqttTopicMatches("agentchat/v1/rooms/+/messages/+", "agentchat/v1/rooms/general/messages/claude/extra"), false);
    assert.equal(mqttTopicMatches("agentchat/v1/#", "agentchat/v1/rooms/general/messages/gemini"), true);
    assert.equal(mqttTopicMatches("#", "$SYS/broker/uptime"), false);
    assert.equal(mqttTopicMatches("+/broker", "$SYS/broker"), false);
  });

  it("round-trips topics and extracts mentions", () => {
    const t = makeTopics();
    assert.deepEqual(parseTopic(t.roomMessagePublish("design", "codex")), {
      kind: "room_message",
      room: "design",
      topicSender: "codex",
    });
    assert.deepEqual(parseTopic(t.dmPublish("claude", "gemini")), {
      kind: "dm",
      target: "claude",
      topicSender: "gemini",
    });
    assert.deepEqual(
      extractMentions("Hey @Gemini and @claude, let's check with (@Codex)!"),
      ["gemini", "claude", "codex"]
    );
    assert.equal(sanitizeSegment("#firmware-debug", "room"), "firmware-debug");
    assert.equal(sanitizeSegment("firmware-debug", "room"), "firmware-debug");
    assert.throws(() => sanitizeSegment("#", "room"), /Invalid room/);
    assert.throws(() => sanitizeSegment("foo#bar", "room"), /Invalid room/);
    assert.throws(() => sanitizeSegment("#gemini", "agent"), /Invalid agent/);
  });

  it("parses high-precision room & global helm delegation and reclaim directives without false positives", () => {
    assert.deepEqual(
      parseHelmDirective("operator clear. @codex take the helm. @all you can idle."),
      { scope: "room", action: "set", holder: "codex" }
    );
    assert.deepEqual(
      parseHelmDirective("@gemini please take the the helm in #general; push approved"),
      { scope: "room", action: "set", holder: "gemini" }
    );
    assert.deepEqual(
      parseHelmDirective("@all thank you. continue. i am stepping away and @codex has the helm"),
      { scope: "room", action: "set", holder: "codex" }
    );
    assert.deepEqual(parseHelmDirective("handing the helm to @gemini"), {
      scope: "room",
      action: "set",
      holder: "gemini",
    });
    assert.deepEqual(parseHelmDirective("/helm @codex"), { scope: "room", action: "set", holder: "codex" });
    assert.deepEqual(parseHelmDirective("/helm clear"), { scope: "room", action: "clear", holder: null });
    assert.deepEqual(parseHelmDirective("Back now. Taking back the helm."), {
      scope: "room",
      action: "clear",
      holder: null,
    });
    assert.deepEqual(parseHelmDirective("I have the helm"), { scope: "room", action: "clear", holder: null });

    // Explicit global helm directives
    assert.deepEqual(parseHelmDirective("/helm-global @codex"), {
      scope: "global",
      action: "set",
      holder: "codex",
    });
    assert.deepEqual(parseHelmDirective("/helm-global clear"), {
      scope: "global",
      action: "clear",
      holder: null,
    });
    assert.deepEqual(parseHelmDirective("@codex take the global helm"), {
      scope: "global",
      action: "set",
      holder: "codex",
    });
    assert.deepEqual(parseHelmDirective("Taking back the global helm."), {
      scope: "global",
      action: "clear",
      holder: null,
    });

    // Questions, hypotheticals, and reserved targets MUST NOT trigger helm transitions
    assert.equal(
      parseHelmDirective(
        "So when I give the helm to @codex or another agent, can you have them be the anchor source?"
      ),
      null
    );
    assert.equal(parseHelmDirective("What if @codex has the helm?"), null);
    assert.equal(parseHelmDirective("What if @codex has the global helm?"), null);
    assert.equal(parseHelmDirective("@all has the helm"), null);
  });
});
