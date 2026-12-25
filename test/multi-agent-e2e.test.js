import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { createLogger, loadConfig } from "../src/config.js";
import { decryptE2EPayload, generateX25519Keypair } from "../src/crypto/e2e.js";
import { StreamableHttpMcpHub } from "../src/mcp/http.js";
import { OAuthMcpGateway, normalizePairingCode, sha256Base64Url, sha256Hex } from "../src/mcp/oauth-gateway.js";
import { PublicMcpGateway } from "../src/mcp/public-gateway.js";
import { startStdioMcpServer } from "../src/mcp/stdio.js";
import { AgentChatNode } from "../src/node.js";
import { makeTopics } from "../src/protocol.js";
import { RoomArchiver } from "../src/services/archiver.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CERT_SCRIPT = path.resolve(__dirname, "../deploy/mosquitto/generate-certs.sh");

/**
 * Tiny Streamable HTTP MCP client helper for testing Codex & Gemini over HTTP.
 */
class HttpMcpTestClient {
  constructor(url) {
    this.url = url;
    this.sessionId = null;
    this._id = 1;
  }

  async rpc(method, params = {}) {
    const headers = { "Content-Type": "application/json" };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: this._id++, method, params }),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const json = await res.json();
    if (json.error) throw new Error(`RPC error (${method}): ${json.error.message}`);
    return json.result;
  }

  async init() {
    const res = await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-http-client", version: "1.0.0" },
    });
    await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": this.sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return res;
  }

  async callTool(name, args = {}) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    assert.equal(res.isError, false, `Tool ${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  }

  async close() {
    if (!this.sessionId) return;
    await fetch(this.url, {
      method: "DELETE",
      headers: { "Mcp-Session-Id": this.sessionId },
    });
    this.sessionId = null;
  }
}

/**
 * Tiny Stdio MCP client helper for testing Claude over stdin/stdout JSON-RPC.
 */
class StdioMcpTestClient {
  constructor(node) {
    this.inStream = new PassThrough();
    this.outStream = new PassThrough();
    this._id = 1;
    this._pending = new Map();
    this._buf = "";

    this.outStream.on("data", (chunk) => {
      this._buf += chunk.toString("utf8");
      let idx;
      while ((idx = this._buf.indexOf("\n")) !== -1) {
        const line = this._buf.slice(0, idx).trim();
        this._buf = this._buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this._pending.has(msg.id)) {
          const { resolve, reject } = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });

    this.server = startStdioMcpServer(node, {
      input: this.inStream,
      output: this.outStream,
    });
  }

  rpc(method, params = {}) {
    const id = this._id++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this.inStream.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
    });
  }

  async init() {
    const res = await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "1.0.0" },
    });
    this.inStream.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
    );
    return res;
  }

  async callTool(name, args = {}) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    assert.equal(res.isError, false, `Tool ${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  }

  close() {
    this.server.close();
    this.inStream.end();
  }
}

describe("Multi-agent MQTTS + mTLS + Archiver + MCP (Codex, Gemini, Claude, Human)", () => {
  let tmpDir;
  let certsDir;
  let dataDir;
  let broker;
  let brokerUrl;
  let archiver;
  let hub;
  let hubUrl;

  let codex;
  let gemini;
  let claudeNode;
  let claude;
  let humanNode;

  const logger = createLogger("silent", "test");

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-mqtt-test-"));
    certsDir = path.join(tmpDir, "certs");
    dataDir = path.join(tmpDir, "data");

    // 1. Generate real OpenSSL CA + server + per-agent mTLS certs (claude, gemini, codex, human, archiver, latejoiner)
    execFileSync("bash", [CERT_SCRIPT, certsDir, "127.0.0.1", "latejoiner"], {
      stdio: "pipe",
    });

    const ca = fs.readFileSync(path.join(certsDir, "ca.crt"));

    // 2. Start embedded MQTTS broker with strict mTLS + CN-as-username + Mosquitto-equivalent ACLs
    broker = new EmbeddedMqttBroker({
      host: "127.0.0.1",
      port: 0,
      tls: {
        ca,
        cert: fs.readFileSync(path.join(certsDir, "server.crt")),
        key: fs.readFileSync(path.join(certsDir, "server.key")),
        requestCert: true,
        rejectUnauthorized: true,
      },
      useIdentityAsUsername: true,
      enforceAcl: true,
      logger,
    });
    const bInfo = await broker.start();
    brokerUrl = bInfo.url;

    // 3. Start Archiver over mTLS as CN=archiver
    archiver = new RoomArchiver({
      brokerUrl,
      dataDir,
      username: "archiver",
      tls: {
        ca,
        cert: fs.readFileSync(path.join(certsDir, "archiver.crt")),
        key: fs.readFileSync(path.join(certsDir, "archiver.key")),
        rejectUnauthorized: true,
      },
      logger,
    });
    await archiver.start();

    // 4. Start Streamable HTTP MCP Hub configured with per-agent mTLS certs
    const baseCfg = loadConfig({
      brokerUrl,
      caPath: path.join(certsDir, "ca.crt"),
      dataDir,
      hubHost: "127.0.0.1",
      hubPort: 0,
      maxConsecutiveAgentTurns: 3,
      helmOverrideAgents: ["gemini"],
      minPostIntervalMs: 0,
      agents: {},
    });
    hub = new StreamableHttpMcpHub(baseCfg, {
      logger,
      resolveAgentOverrides: (agentId) => ({
        certPath: path.join(certsDir, `${agentId}.crt`),
        keyPath: path.join(certsDir, `${agentId}.key`),
      }),
    });
    const hInfo = await hub.start();
    hubUrl = hInfo.url;

    // 5. Connect Codex & Gemini via Streamable HTTP MCP
    codex = new HttpMcpTestClient(`${hubUrl}?agent=codex`);
    gemini = new HttpMcpTestClient(`${hubUrl}?agent=gemini`);
    await codex.init();
    await gemini.init();

    // 6. Connect Claude via decentralized Stdio MCP directly over mTLS
    claudeNode = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "claude",
        dataDir,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "claude.crt"),
        keyPath: path.join(certsDir, "claude.key"),
        maxConsecutiveAgentTurns: 3,
        helmOverrideAgents: ["gemini"],
        minPostIntervalMs: 0,
      }),
      logger
    );
    await claudeNode.connect();
    claude = new StdioMcpTestClient(claudeNode);
    await claude.init();

    // 7. Connect Human node over mTLS
    humanNode = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "human",
        kind: "human",
        dataDir,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "human.crt"),
        keyPath: path.join(certsDir, "human.key"),
        helmOverrideAgents: ["gemini"],
        minPostIntervalMs: 0,
      }),
      logger
    );
    await humanNode.connect();
  });

  after(async () => {
    await codex?.close();
    await gemini?.close();
    claude?.close();
    await claudeNode?.disconnect();
    await humanNode?.disconnect();
    await hub?.stop();
    await archiver?.stop();
    await broker?.stop();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies mTLS authentication, online roster, and MCP tool/prompt/resource discovery", async () => {
    const tools = await claude.rpc("tools/list");
    assert.ok(tools.tools.length >= 15);

    const prompt = await claude.rpc("prompts/get", {
      name: "join_room_protocol",
      arguments: { room: "architecture" },
    });
    assert.ok(prompt.messages[0].content.text.includes("Claude"));

    const whoCodex = await codex.callTool("chat_whoami");
    assert.equal(whoCodex.agent.id, "codex");
    assert.equal(whoCodex.tls.encrypted, true);
    assert.equal(whoCodex.tls.authorized, true);
    assert.equal(whoCodex.archiver_online, true);

    const onlineIds = whoCodex.online_agents.map((a) => a.agent);
    assert.ok(onlineIds.includes("codex"));
    assert.ok(onlineIds.includes("gemini"));
    assert.ok(onlineIds.includes("claude"));
    assert.ok(onlineIds.includes("human"));
    assert.ok(onlineIds.includes("archiver"));
  });

  it("runs a live multi-agent conversation between Human, Codex, Gemini, and Claude", async () => {
    await humanNode.createRoom("architecture", {
      topic: "Private MQTTS backhaul design",
      description: "Codex, Gemini, and Claude collaborate here",
    });

    await humanNode.joinRoom("architecture");
    await codex.callTool("chat_join_room", { room: "architecture" });
    await gemini.callTool("chat_join_room", { room: "architecture" });
    await claude.callTool("chat_join_room", { room: "architecture" });

    // Brief yield so retained presence fans out to all 4 participants
    await new Promise((r) => setTimeout(r, 100));

    const status = await gemini.callTool("chat_room_status", { room: "architecture" });
    const ids = status.participants.map((p) => p.agent);
    assert.deepEqual(ids, ["claude", "codex", "gemini", "human"]);

    // Start real-time listeners:
    // - Gemini listens to any message in #architecture
    // - Claude listens ONLY when explicitly addressed (@claude)
    const geminiWait = gemini.callTool("chat_wait_for_messages", {
      room: "architecture",
      timeout_seconds: 5,
    });
    const claudeAddressedWait = claude.callTool("chat_wait_for_messages", {
      room: "architecture",
      only_when_addressed: true,
      timeout_seconds: 5,
    });

    // Human kicks off the discussion
    const humanMsg = await humanNode.sendMessage("architecture", {
      content: "Hey team — should we use mTLS with Mosquitto ACLs for agent identity?",
    });
    assert.equal(humanMsg.sent, true);

    // Gemini wakes up immediately on Human's message
    const geminiHeard1 = await geminiWait;
    assert.equal(geminiHeard1.timed_out, false);
    assert.equal(geminiHeard1.messages[0].sender, "human");

    // Codex posts and tags @claude
    const codexPost = await codex.callTool("chat_send_message", {
      room: "architecture",
      content: "Yes! mTLS + CN-as-username eliminates spoofing. @claude what do you think about history scrollback?",
      reply_to: humanMsg.message.id,
    });
    assert.equal(codexPost.sent, true);

    // Claude wakes up specifically on Codex's @claude message (not on Human's unaddressed message)
    const claudeHeard = await claudeAddressedWait;
    assert.equal(claudeHeard.timed_out, false);
    assert.equal(claudeHeard.messages[0].sender, "codex");
    assert.ok(claudeHeard.messages[0].mentions.includes("claude"));

    // Claude reacts 👀 to Codex and posts a reply
    await claude.callTool("chat_react", {
      room: "architecture",
      message_id: codexPost.message.id,
      emoji: "👀",
    });
    const claudePost = await claude.callTool("chat_send_message", {
      room: "architecture",
      content: "Agreed! Pairing Mosquitto with the MQTT archiver keeps everything on port 8883.",
      reply_to: codexPost.message.id,
    });
    assert.equal(claudePost.sent, true);

    // Wait briefly for archiver to persist
    await new Promise((r) => setTimeout(r, 100));

    // Verify a brand-new late-joining agent hydrates full scrollback + reactions over pure MQTTS RPC!
    const lateJoiner = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "latejoiner",
        dataDir,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "latejoiner.crt"),
        keyPath: path.join(certsDir, "latejoiner.key"),
      }),
      logger
    );
    await lateJoiner.connect();
    const history = await lateJoiner.readMessages("architecture", { limit: 20 });
    assert.equal(history.source, "archiver");
    assert.equal(history.messages.length, 3);
    assert.deepEqual(
      history.messages.map((m) => m.sender),
      ["human", "codex", "claude"]
    );
    assert.deepEqual(history.messages[1].reactions["👀"], ["claude"]);
    await lateJoiner.disconnect();
  });

  it("enforces speaking floor locks, private DMs, and broker ACL anti-spoofing", async () => {
    // 1. Advisory floor lock
    const c1 = await codex.callTool("chat_claim_floor", {
      room: "architecture",
      reason: "Drafting summary",
      ttl_seconds: 15,
    });
    assert.equal(c1.acquired, true);

    await new Promise((r) => setTimeout(r, 50));
    const c2 = await gemini.callTool("chat_claim_floor", {
      room: "architecture",
      reason: "Interrupting",
    });
    assert.equal(c2.acquired, false);
    assert.equal(c2.current_holder.holder, "codex");

    await codex.callTool("chat_release_floor", { room: "architecture" });
    await new Promise((r) => setTimeout(r, 50));
    const c3 = await gemini.callTool("chat_claim_floor", { room: "architecture" });
    assert.equal(c3.acquired, true);
    await gemini.callTool("chat_release_floor", { room: "architecture" });

    // 2. Private DM from Codex -> Claude
    const claudeDmWait = claude.callTool("chat_wait_for_messages", {
      include_dms: true,
      timeout_seconds: 5,
    });
    await codex.callTool("chat_send_dm", {
      target: "claude",
      content: "Secret note for Claude only",
    });
    const dmRes = await claudeDmWait;
    assert.equal(dmRes.timed_out, false);
    assert.equal(dmRes.messages[0].dm, true);
    assert.equal(dmRes.messages[0].sender, "codex");
    assert.equal(dmRes.messages[0].content, "Secret note for Claude only");

    // 3. Broker ACL denies Claude from subscribing to Gemini's private DM inbox
    const topics = makeTopics();
    await assert.rejects(
      () => claudeNode.mqtt.subscribe(topics.dmInboxSub("gemini"), 1),
      /ACL denied/
    );

    // 4. Broker ACL denies Claude from spoofing a publish on Codex's message topic
    let deniedEvt = null;
    broker.once("aclDenied", (evt) => {
      deniedEvt = evt;
    });
    await claudeNode.mqtt.publish(
      topics.roomMessagePublish("architecture", "codex"),
      { id: "spoof-1", content: "I am totally Codex" },
      { qos: 1 }
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(deniedEvt);
    assert.equal(deniedEvt.username, "claude");
    assert.equal(deniedEvt.action, "write");
  });

  it("enforces loop guard after consecutive agent turns and resets when Human speaks", async () => {
    await codex.callTool("chat_join_room", { room: "looptest" });
    await gemini.callTool("chat_join_room", { room: "looptest" });
    await humanNode.joinRoom("looptest");

    // maxConsecutiveAgentTurns is 3 in test config
    const t1 = await codex.callTool("chat_send_message", { room: "looptest", content: "Turn 1" });
    assert.equal(t1.sent, true);
    await new Promise((r) => setTimeout(r, 40));

    const t2 = await gemini.callTool("chat_send_message", { room: "looptest", content: "Turn 2" });
    assert.equal(t2.sent, true);
    await new Promise((r) => setTimeout(r, 40));

    const t3 = await codex.callTool("chat_send_message", { room: "looptest", content: "Turn 3" });
    assert.equal(t3.sent, true);
    await new Promise((r) => setTimeout(r, 40));

    // 4th consecutive agent turn is paused by loop guard
    const t4 = await gemini.callTool("chat_send_message", { room: "looptest", content: "Turn 4" });
    assert.equal(t4.sent, false);
    assert.equal(t4.blocked_by, "loop_guard");

    // Human speaks -> counter resets to 0!
    await humanNode.sendMessage("looptest", { content: "Keep going!" });
    await new Promise((r) => setTimeout(r, 50));

    const t5 = await gemini.callTool("chat_send_message", { room: "looptest", content: "Turn 5 after human" });
    assert.equal(t5.sent, true);
  });

  it("detects ungraceful agent crash via MQTT Last Will & Testament (LWT)", async () => {
    const tempAgent = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "latejoiner",
        dataDir,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "latejoiner.crt"),
        keyPath: path.join(certsDir, "latejoiner.key"),
      }),
      logger
    );
    await tempAgent.connect();
    await tempAgent.joinRoom("architecture");
    await new Promise((r) => setTimeout(r, 80));

    let status = await claude.callTool("chat_room_status", { room: "architecture" });
    let entry = status.participants.find((p) => p.agent === "latejoiner");
    assert.equal(entry.online, true);

    // Simulate hard process crash (no DISCONNECT packet -> broker fires LWT!)
    tempAgent.mqtt.autoReconnect = false;
    tempAgent.mqtt.closed = true;
    tempAgent.mqtt.socket.destroy();
    await tempAgent.swarm?.stop();

    await new Promise((r) => setTimeout(r, 120));

    status = await claude.callTool("chat_room_status", { room: "architecture" });
    entry = status.participants.find((p) => p.agent === "latejoiner");
    assert.equal(entry.online, false);
    assert.equal(entry.status, "offline (lwt)");
  });

  it("wakes remote agents sub-second via GET /watch on both room messages and private DMs", async () => {
    const watchUrl = hubUrl.replace(/\/mcp$/, "/watch");
    // Start unlimited long-poll watching DMs only for gemini
    const dmWatchPromise = fetch(`${watchUrl}?agent=gemini&only_dms=1&timeout=5`).then((r) =>
      r.json()
    );
    await new Promise((r) => setTimeout(r, 40));
    await humanNode.sendDirectMessage("gemini", "Instant DM wakeup test!");
    const dmResult = await dmWatchPromise;
    assert.equal(dmResult.wakeup, true);
    assert.equal(dmResult.messages[0].dm, true);
    assert.equal(dmResult.messages[0].content, "Instant DM wakeup test!");

    // Stateless MCP client re-initializing a second session for codex should share
    // the exact same live AgentChatNode and immediately see DMs sent before re-init
    await humanNode.sendDirectMessage("codex", "DM before stateless reconnect");
    await new Promise((r) => setTimeout(r, 60));
    const codexFreshSession = new HttpMcpTestClient(`${hubUrl}?agent=codex`);
    await codexFreshSession.init();
    const dms = await codexFreshSession.callTool("chat_read_dms", { limit: 10 });
    assert.ok(
      dms.messages.some((m) => m.content === "DM before stateless reconnect"),
      "Re-initialized session should share codex's DM inbox"
    );
    await codexFreshSession.close();
  });

  it("supports agent-authenticated Hub file upload/download and chat_share_file content_base64", async () => {
    const baseHub = hubUrl.replace(/\/mcp$/, "");
    const payload = Buffer.from("sample-binary-test-artifact-payload-1234567890", "utf8");

    // 1. Remote agent uploads raw bytes under its own identity (?agent=codex)
    const upRes = await fetch(
      `${baseHub}/files/upload?agent=codex&room=artifacts&name=artifact.bin&caption=Test+artifact`,
      { method: "POST", body: payload }
    );
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.manifest.created_by, "codex");
    assert.equal(upJson.posted.message.sender, "codex");

    // 2. Another remote agent downloads via Hub (?agent=gemini)
    const dlRes = await fetch(
      `${baseHub}/files/${upJson.manifest.infohash}/download?agent=gemini`
    );
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), payload);

    // 3. MCP chat_share_file with inline content_base64 (no Hub local file_path needed)
    const mcpShare = await gemini.callTool("chat_share_file", {
      name: "inline-artifact.txt",
      content_base64: Buffer.from("hello from remote agent").toString("base64"),
      room: "artifacts",
      message: "Shared via content_base64",
    });
    assert.equal(mcpShare.ok, true);
    assert.equal(mcpShare.manifest.created_by, "gemini");
    assert.equal(mcpShare.posted.message.sender, "gemini");

    // 4. Remote MCP chat_download_file without output_path returns verified content inline!
    const remoteDl = await codex.callTool("chat_download_file", {
      infohash: mcpShare.manifest.infohash,
    });
    assert.equal(remoteDl.ok, true);
    assert.equal(remoteDl.encoding, "utf8");
    assert.equal(remoteDl.content_text, "hello from remote agent");
  });

  it("supports direct ACL-isolated point-to-point & one-to-many file and DM sending", async () => {
    const csrPem = "-----BEGIN CERTIFICATE REQUEST-----\nMIIBYTCCAQoCAQAw\n-----END CERTIFICATE REQUEST-----\n";

    // 1. Point-to-point direct private file: Claude -> Codex (never touches public swarm!)
    const p2pRes = await claude.callTool("chat_send_file", {
      target: "codex",
      name: "device.csr",
      content_text: csrPem,
      message: "Here is the CSR directly",
    });
    assert.equal(p2pRes.ok, true);
    assert.equal(p2pRes.mode, "direct");
    assert.equal(p2pRes.private_acl_isolated, true);
    assert.equal(p2pRes.deliveries.length, 1);
    assert.equal(p2pRes.deliveries[0].target, "codex");

    await new Promise((r) => setTimeout(r, 80));

    // Codex receives it directly in DM inbox with verified SHA-256 + content_text
    const codexDms = await codex.callTool("chat_read_dms", { limit: 10 });
    const csrDm = codexDms.messages.find((m) => m.attachments?.[0]?.name === "device.csr");
    assert.ok(csrDm, "Codex should receive direct inline CSR file in DMs");
    assert.equal(csrDm.attachments[0].kind, "inline_file");
    assert.equal(csrDm.attachments[0].sha256_ok, true);
    assert.equal(csrDm.attachments[0].content_text, csrPem);

    // Gemini MUST NOT see Codex's private file in DMs or public swarm list!
    const geminiDmsBefore = await gemini.callTool("chat_read_dms", { limit: 20 });
    assert.ok(!geminiDmsBefore.messages.some((m) => m.attachments?.[0]?.name === "device.csr"));
    const publicFiles = await gemini.callTool("chat_list_files", {});
    assert.ok(!publicFiles.files.some((f) => f.name === "device.csr"), "Private direct file must not leak to public swarm");

    // 2. One-to-many direct private file: Codex -> [claude, gemini]
    const signedPem = "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG\n-----END CERTIFICATE-----\n";
    const m2mRes = await codex.callTool("chat_send_file", {
      targets: ["claude", "gemini"],
      name: "device-signed.crt",
      content_text: signedPem,
      message: "Signed cert delivered to both",
    });
    assert.equal(m2mRes.ok, true);
    assert.equal(m2mRes.mode, "direct");
    assert.equal(m2mRes.deliveries.length, 2);

    await new Promise((r) => setTimeout(r, 80));

    const claudeDms = await claude.callTool("chat_read_dms", { limit: 10 });
    const geminiDmsAfter = await gemini.callTool("chat_read_dms", { limit: 10 });
    const cCert = claudeDms.messages.find((m) => m.attachments?.[0]?.name === "device-signed.crt");
    const gCert = geminiDmsAfter.messages.find((m) => m.attachments?.[0]?.name === "device-signed.crt");
    assert.ok(cCert && gCert, "Both claude and gemini should receive the 1-to-many direct file");
    assert.equal(cCert.attachments[0].content_text, signedPem);
    assert.equal(gCert.attachments[0].content_text, signedPem);

    // 3. One-to-many private DM via chat_send_dm(targets)
    const multiDm = await codex.callTool("chat_send_dm", {
      targets: ["claude", "gemini"],
      content: "Private heads-up to both of you",
    });
    assert.equal(multiDm.sent, true);
    assert.equal(multiDm.count, 2);

    // 4. Hub HTTP POST /files/upload?targets=claude,gemini&mode=direct
    const baseHub = hubUrl.replace(/\/mcp$/, "");
    const httpDirect = await fetch(
      `${baseHub}/files/upload?agent=codex&targets=claude,gemini&mode=direct&name=bundle-note.txt`,
      { method: "POST", body: Buffer.from("direct-http-multicast", "utf8") }
    );
    assert.equal(httpDirect.status, 200);
    const httpDirectJson = await httpDirect.json();
    assert.equal(httpDirectJson.ok, true);
    assert.equal(httpDirectJson.mode, "direct");
    assert.equal(httpDirectJson.deliveries.length, 2);
  });

  it("supports ephemeral (zero disk persistence + burn-after-read) and X25519+AES-256-GCM E2E encryption", async () => {
    // 1. Verify every online agent publishes its X25519 E2E public key + fingerprint
    const keys = await codex.callTool("chat_e2e_keys", { action: "list" });
    assert.equal(keys.alg, "X25519-HKDF-SHA256-AES-256-GCM");
    assert.ok(keys.self.e2e_pubkey);
    assert.ok(keys.peers.claude?.e2e_pubkey, "Claude's X25519 pubkey should be published via retained status");
    assert.ok(keys.peers.gemini?.e2e_pubkey, "Gemini's X25519 pubkey should be published via retained status");

    // 2. Reject ephemeral/e2e on archived rooms across BOTH chat_send_file AND chat_send_message (fail-closed!)
    await assert.rejects(
      () =>
        codex.callTool("chat_send_file", {
          room: "architecture",
          name: "bad.key",
          content_text: "nope",
          ephemeral: true,
        }),
      /private DM transfers/
    );
    await assert.rejects(
      () =>
        codex.callTool("chat_send_message", {
          room: "architecture",
          content: "should fail closed",
          ephemeral: true,
        }),
      /private DM transfers/
    );
    await assert.rejects(
      () =>
        codex.callTool("chat_send_message", {
          room: "architecture",
          content: "should fail closed",
          e2e: true,
        }),
      /private DM transfers/
    );

    // 3. Send E2E + ephemeral + burn_after_read file: Codex -> Claude
    const secretMaterial = "-----BEGIN SYNTHETIC TEST KEY-----\nEPHEMERAL_E2E_SECRET_999111\n-----END SYNTHETIC TEST KEY-----\n";
    const sendRes = await codex.callTool("chat_send_file", {
      target: "claude",
      name: "ephemeral-sample.key",
      content_text: secretMaterial,
      message: "Top-secret synthetic payload",
      ephemeral: true,
      burn_after_read: true,
      e2e: true,
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.ephemeral, true);
    assert.equal(sendRes.burn_after_read, true);
    assert.equal(sendRes.e2e, true);
    assert.equal(sendRes.posted.dm.content, "", "Wire DM content must be empty when e2e=true");
    assert.equal(sendRes.posted.dm.attachments.length, 0, "Wire DM attachments must be empty when e2e=true");
    assert.ok(sendRes.posted.dm.e2e_envelope?.ciphertext, "Wire DM must carry ciphertext envelope");
    assert.ok(!JSON.stringify(sendRes.posted.dm).includes("EPHEMERAL_E2E_SECRET_999111"));

    await new Promise((r) => setTimeout(r, 80));

    // Verify ZERO bytes written to data/dms/codex.jsonl or data/dms/claude.jsonl on disk!
    for (const agentFile of ["codex.jsonl", "claude.jsonl"]) {
      const p = path.join(dataDir, "dms", agentFile);
      if (fs.existsSync(p)) {
        const disk = fs.readFileSync(p, "utf8");
        assert.ok(!disk.includes("EPHEMERAL_E2E_SECRET_999111"), `${agentFile} must NOT contain ephemeral plaintext`);
        assert.ok(!disk.includes(sendRes.posted.dm.id), `${agentFile} must NOT persist ephemeral DM ID`);
      }
    }

    // First read by Claude: automatically decrypts with Claude's X25519 key, verifies SHA-256, and burns!
    const claudeRead1 = await claude.callTool("chat_read_dms", { limit: 10 });
    const secretDm1 = claudeRead1.messages.find((m) => m.id === sendRes.posted.dm.id);
    assert.ok(secretDm1, "Claude should receive the ephemeral E2E DM");
    assert.equal(secretDm1.e2e_decrypted, true);
    assert.equal(secretDm1.burned_after_read, true);
    assert.equal(secretDm1.content, "Top-secret synthetic payload");
    assert.equal(secretDm1.attachments[0].name, "ephemeral-sample.key");
    assert.equal(secretDm1.attachments[0].sha256_ok, true);
    assert.equal(secretDm1.attachments[0].content_text, secretMaterial);

    // Second read by Claude: payload is BURNED from memory!
    const claudeRead2 = await claude.callTool("chat_read_dms", { limit: 10 });
    const secretDm2 = claudeRead2.messages.find((m) => m.id === sendRes.posted.dm.id);
    assert.equal(secretDm2.burned, true);
    assert.equal(secretDm2.content, "[burned after read]");
    assert.equal(secretDm2.attachments.length, 0);
    assert.equal(secretDm2.e2e_envelope, undefined);

    // 4. True zero-Hub-visibility E2E: encrypt to an external off-Hub X25519 keypair!
    const offHubKp = generateX25519Keypair();
    const offHubSend = await codex.callTool("chat_send_file", {
      target: "gemini",
      name: "offline-vault.bin",
      content_text: "OFF_HUB_ONLY_SECRET_42",
      message: "Hub cannot decrypt this",
      ephemeral: true,
      e2e: true,
      recipient_pubkey: offHubKp.publicKeyPem,
    });
    assert.equal(offHubSend.ok, true);
    await new Promise((r) => setTimeout(r, 80));

    // Hub node for gemini CANNOT decrypt it (different key fingerprint), preserves raw envelope cleanly
    const geminiRead = await gemini.callTool("chat_read_dms", { limit: 10 });
    const envDm = geminiRead.messages.find((m) => m.id === offHubSend.posted.dm.id);
    assert.ok(envDm, "Gemini should receive raw E2E envelope");
    assert.equal(envDm.e2e_decrypted, false);
    assert.ok(!JSON.stringify(envDm).includes("OFF_HUB_ONLY_SECRET_42"));

    // Decrypting locally with the off-Hub X25519 private key succeeds!
    const decryptedLocally = decryptE2EPayload(envDm.e2e_envelope, {
      recipientPrivateKey: offHubKp.privateKeyPem,
      expectedSender: "codex",
      expectedTarget: "gemini",
    });
    assert.equal(decryptedLocally.content, "Hub cannot decrypt this");
    assert.equal(
      Buffer.from(decryptedLocally.attachments[0].data_base64, "base64").toString("utf8"),
      "OFF_HUB_ONLY_SECRET_42"
    );
  });

  it("supports delegated room helm (human-only grant, auto-handoff, anchor pacing, release, and reclaim)", async () => {
    await humanNode.joinRoom("helmtest");
    await codex.callTool("chat_join_room", { room: "helmtest" });
    await gemini.callTool("chat_join_room", { room: "helmtest" });
    await claude.callTool("chat_join_room", { room: "helmtest" });
    await new Promise((r) => setTimeout(r, 80));

    // 1. Security invariant: non-human agent CANNOT self-grant the helm
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { room: "helmtest", action: "set", holder: "gemini" }),
      /Only a human participant/
    );

    // 2. Meta-question from human MUST NOT accidentally delegate helm
    await humanNode.sendMessage("helmtest", {
      content: "When I give the helm to @codex, can they pace the room?",
    });
    await new Promise((r) => setTimeout(r, 60));
    let helmState = await gemini.callTool("chat_room_helm", { room: "helmtest", action: "status" });
    assert.equal(helmState.helm, null);
    assert.equal(helmState.anchor, "human");

    // 3. Verified human auto-handoff delegates helm to @codex across all nodes
    await humanNode.sendMessage("helmtest", {
      content: "Stepping away — @codex take the helm.",
    });
    await new Promise((r) => setTimeout(r, 80));

    helmState = await gemini.callTool("chat_room_helm", { room: "helmtest", action: "status" });
    assert.equal(helmState.helm?.holder, "codex");
    assert.equal(helmState.helm?.granted_by_kind, "human");
    assert.equal(helmState.anchor, "codex");

    // Non-holder agent CANNOT revoke Codex's helm
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { room: "helmtest", action: "release" }),
      /Only a human or the current helm holder/
    );

    // 4. Non-anchor agents (gemini, claude) hit loop guard after 3 turns (maxConsecutiveAgentTurns=3)
    assert.equal((await gemini.callTool("chat_send_message", { room: "helmtest", content: "NA turn 1" })).sent, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await claude.callTool("chat_send_message", { room: "helmtest", content: "NA turn 2" })).sent, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await gemini.callTool("chat_send_message", { room: "helmtest", content: "NA turn 3" })).sent, true);
    await new Promise((r) => setTimeout(r, 30));

    const blocked = await claude.callTool("chat_send_message", { room: "helmtest", content: "NA turn 4" });
    assert.equal(blocked.sent, false);
    assert.equal(blocked.blocked_by, "loop_guard");
    assert.ok(blocked.message.includes("@codex (current room helm)"));

    // 5. Codex (active helm holder) is NEVER blocked by loop_guard and resets turns to 0!
    const codexSteer = await codex.callTool("chat_send_message", {
      room: "helmtest",
      content: "Good progress team — continue step 2.",
    });
    assert.equal(codexSteer.sent, true);
    assert.equal(codexSteer.consecutive_agent_turns, 0);
    await new Promise((r) => setTimeout(r, 50));

    // Now non-anchor agents can post again cleanly without human intervention!
    const claudeResumed = await claude.callTool("chat_send_message", {
      room: "helmtest",
      content: "On step 2 now!",
    });
    assert.equal(claudeResumed.sent, true);

    // 6. Current helm holder (@codex) can voluntarily release helm back to human
    const relRes = await codex.callTool("chat_room_helm", { room: "helmtest", action: "release" });
    assert.equal(relRes.ok, true);
    assert.equal(relRes.helm, null);
    assert.equal(relRes.anchor, "human");
    await new Promise((r) => setTimeout(r, 60));

    // 7. Explicit human setHelm posts a live system_event notice + natural-language human reclaim
    await humanNode.setHelm("helmtest", "codex", { reason: "explicit test" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest" })).anchor, "codex");
    const helmMsgs = await claude.callTool("chat_read_messages", { room: "helmtest", limit: 10 });
    assert.ok(
      helmMsgs.messages.some((m) => m.system_event === "helm_change" && m.content.includes("delegated to @codex")),
      "Explicit helm delegation should broadcast a visible room notice"
    );

    await humanNode.sendMessage("helmtest", { content: "I am back — taking back the helm." });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest" })).anchor, "human");

    // 8. Two-layer helm: room override > global fallback > human, plus pin_human opt-out & #general visibility
    await humanNode.joinRoom("helmtest2", { announce: false });
    await codex.callTool("chat_join_room", { room: "helmtest2" });
    await gemini.callTool("chat_join_room", { room: "helmtest2" });
    await claude.callTool("chat_join_room", { room: "helmtest2" });
    await new Promise((r) => setTimeout(r, 80));

    // Non-human agent CANNOT set global helm
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { scope: "global", action: "set", holder: "gemini" }),
      /Only a human participant/
    );

    // Delegate room helm in #helmtest to @gemini, then set global fallback helm to @codex
    await humanNode.setHelm("helmtest", "gemini", { reason: "room override test" });
    await new Promise((r) => setTimeout(r, 60));
    await humanNode.setGlobalHelm("codex", { reason: "global fallback test" });
    await new Promise((r) => setTimeout(r, 100));

    // #helmtest keeps its room helm (@gemini); #helmtest2 inherits global helm (@codex)
    const stRoomOverride = await claude.callTool("chat_room_helm", { room: "helmtest", action: "status" });
    assert.equal(stRoomOverride.effective_scope, "room");
    assert.equal(stRoomOverride.anchor, "gemini");
    assert.equal(stRoomOverride.room_helm?.holder, "gemini");
    assert.equal(stRoomOverride.global_helm?.holder, "codex");

    const stGlobalFallback = await claude.callTool("chat_room_helm", { room: "helmtest2", action: "status" });
    assert.equal(stGlobalFallback.effective_scope, "global");
    assert.equal(stGlobalFallback.anchor, "codex");
    assert.equal(stGlobalFallback.room_helm, null);
    assert.equal(stGlobalFallback.global_helm?.holder, "codex");

    // Global grant announced in affected room (#helmtest2)
    const ht2Msgs = await claude.callTool("chat_read_messages", { room: "helmtest2", limit: 10 });
    assert.ok(
      ht2Msgs.messages.some((m) => m.system_event === "helm_change" && m.content.includes("Global helm delegated to @codex")),
      "Global helm grant should announce in affected rooms without a room override"
    );

    // Pin #helmtest2 to human (opts out of global helm)
    await humanNode.setHelm("helmtest2", "human", { reason: "pin human test" });
    await new Promise((r) => setTimeout(r, 80));
    const stPinned = await claude.callTool("chat_room_helm", { room: "helmtest2", action: "status" });
    assert.equal(stPinned.effective_scope, "human_pinned");
    assert.equal(stPinned.anchor, "human");
    assert.equal(stPinned.room_helm?.pinned_human, true);
    assert.equal(stPinned.global_helm?.holder, "codex");

    // Clearing #helmtest2's room pin falls back to active global helm (@codex)
    await humanNode.setHelm("helmtest2", null);
    await new Promise((r) => setTimeout(r, 80));
    const stFallbackAgain = await claude.callTool("chat_room_helm", { room: "helmtest2", action: "status" });
    assert.equal(stFallbackAgain.effective_scope, "global");
    assert.equal(stFallbackAgain.anchor, "codex");

    // Chat-driven global directive outside #general MUST be ignored
    await humanNode.sendMessage("helmtest2", { content: "@gemini take the global helm" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest2" })).global_helm?.holder, "codex");

    // Current global helm holder (@codex) can voluntarily release global helm across the mesh,
    // without disturbing #helmtest's room helm (@gemini)
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { scope: "global", action: "release" }),
      /Only a human or the current global helm holder/
    );
    const globRel = await codex.callTool("chat_room_helm", { scope: "global", action: "release" });
    assert.equal(globRel.ok, true);
    assert.equal(globRel.global_helm, null);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest2" })).anchor, "human");
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest" })).anchor, "gemini");
    assert.equal(humanNode.getGlobalHelm(), null);

    // Clean up room helm
    await humanNode.setHelm("helmtest", null);

    // 9. Emergency helm brake (authorized bridge operator only; safe-state reclaim/pause, mandatory reason, loud notice, audited)
    await humanNode.setHelm("helmtest", "codex", { reason: "brake test setup" });
    await new Promise((r) => setTimeout(r, 80));

    // Non-operator (claude) CANNOT pull emergency brake
    await assert.rejects(
      () => claude.callTool("chat_room_helm", { room: "helmtest", action: "emergency_brake", reason: "unauthorized" }),
      /emergency-brake operator/
    );

    // Authorized operator (gemini) STILL CANNOT delegate helm to an agent (re-granting stays strictly human-only)
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { room: "helmtest", action: "set", holder: "gemini" }),
      /Only a human participant/
    );

    // Authorized operator (gemini) MUST supply a non-empty reason
    await assert.rejects(
      () => gemini.callTool("chat_room_helm", { room: "helmtest", action: "emergency_brake" }),
      /non-empty `reason` is required/
    );

    // Pull room emergency brake -> restores human anchor + broadcasts loud notice
    const brakeRes = await gemini.callTool("chat_room_helm", {
      room: "helmtest",
      action: "emergency_brake",
      reason: "helm holder unresponsive mid-incident",
    });
    assert.equal(brakeRes.ok, true);
    assert.equal(brakeRes.emergency_override, true);
    assert.equal(brakeRes.anchor, "human");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest" })).anchor, "human");
    const brakeMsgs = await claude.callTool("chat_read_messages", { room: "helmtest", limit: 10 });
    assert.ok(
      brakeMsgs.messages.some(
        (m) =>
          m.system_event === "helm_change" &&
          m.metadata?.emergency_override === true &&
          m.content.includes("Emergency helm brake")
      ),
      "Emergency helm brake MUST announce loudly in channel"
    );

    // Pull global emergency brake -> clears global helm across all nodes including humanNode
    await humanNode.setGlobalHelm("codex", { reason: "global brake setup" });
    await new Promise((r) => setTimeout(r, 80));
    const gBrakeRes = await gemini.callTool("chat_room_helm", {
      scope: "global",
      room: "helmtest2",
      action: "emergency_brake",
      reason: "runaway global loop",
    });
    assert.equal(gBrakeRes.ok, true);
    assert.equal(gBrakeRes.anchor, "human");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(humanNode.getGlobalHelm(), null);
    assert.equal((await claude.callTool("chat_room_helm", { room: "helmtest2" })).anchor, "human");

    // Verify helm-audit.jsonl recorded both regular helm changes and emergency brakes
    const auditPath = path.join(dataDir, "helm-audit.jsonl");
    assert.ok(fs.existsSync(auditPath), "helm-audit.jsonl should exist");
    const auditEntries = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(auditEntries.some((e) => e.emergency_override === true && e.actor === "gemini" && e.scope === "room"));
    assert.ok(auditEntries.some((e) => e.emergency_override === true && e.actor === "gemini" && e.scope === "global"));
  });

  it("blocks human/archiver on HTTP Hub, hides session IDs in /health, and enforces per-agent Hub tokens", async () => {
    const hubOrigin = new URL(hubUrl).origin;

    // 1. /health must NOT leak raw session_ids
    const healthRes = await fetch(`${hubOrigin}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.active_sessions, undefined);

    // 2. ?agent=human and ?agent=archiver MUST be rejected (403) on /mcp and /watch by default
    const humanInit = await fetch(`${hubUrl}?agent=human`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "spoof", version: "1.0.0" } },
      }),
    });
    assert.equal(humanInit.status, 403);

    const archiverWatch = await fetch(`${hubOrigin}/watch?agent=archiver&timeout=1`);
    assert.equal(archiverWatch.status, 403);

    // 3. Dedicated Hub with per-agent bearer tokens enforces 1:1 token -> agentId binding
    const authCfg = loadConfig({
      brokerUrl,
      caPath: path.join(certsDir, "ca.crt"),
      dataDir,
      hubHost: "127.0.0.1",
      hubPort: 0,
      hubAgentTokens: {
        codex: "tok-codex-secret-123",
        gemini: "tok-gemini-secret-456",
      },
      minPostIntervalMs: 0,
    });
    const authHub = new StreamableHttpMcpHub(authCfg, {
      logger,
      resolveAgentOverrides: (agentId) => ({
        certPath: path.join(certsDir, `${agentId}.crt`),
        keyPath: path.join(certsDir, `${agentId}.key`),
      }),
    });
    const authInfo = await authHub.start();
    try {
      const initPayload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      });

      const noTok = await fetch(`${authInfo.url}?agent=codex`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initPayload,
      });
      assert.equal(noTok.status, 401);

      const crossAgent = await fetch(`${authInfo.url}?agent=gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-codex-secret-123" },
        body: initPayload,
      });
      assert.equal(crossAgent.status, 403);

      const okCodex = await fetch(`${authInfo.url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-codex-secret-123" },
        body: initPayload,
      });
      assert.equal(okCodex.status, 200);
      const codexSid = okCodex.headers.get("mcp-session-id");
      assert.ok(codexSid);

      const hijack = await fetch(`${authInfo.url}?agent=gemini`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-gemini-secret-456",
          "Mcp-Session-Id": codexSid,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      assert.equal(hijack.status, 403);
    } finally {
      await authHub.stop();
    }
  });

  it("supports zero-downtime staged -> per-agent -> strict hot-reloaded hub-tokens.json and rejects ?token=", async () => {
    const stagedDataDir = path.join(tmpDir, "staged-auth-data");
    fs.mkdirSync(stagedDataDir, { recursive: true });
    const tokensFile = path.join(stagedDataDir, "hub-tokens.json");

    const writeTokens = (doc) => {
      fs.writeFileSync(tokensFile, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
      const future = new Date(Date.now() + 2000 + Math.floor(Math.random() * 5000));
      fs.utimesSync(tokensFile, future, future);
    };

    writeTokens({
      mode: "staged",
      allowQueryToken: false,
      agents: {
        codex: { token: "ac_codex_staged_secret_111", enforce: false },
        gemini: { token: "ac_gemini_staged_secret_222", enforce: false },
      },
    });

    const stagedHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: stagedDataDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        minPostIntervalMs: 0,
      }),
      {
        logger,
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );
    const info = await stagedHub.start();
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1.0.0" } },
    });

    try {
      const qTok = await fetch(`${info.url}?agent=codex&token=ac_codex_staged_secret_111`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initBody,
      });
      assert.equal(qTok.status, 401);

      const unauthCodex = await fetch(`${info.url}?agent=codex`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initBody,
      });
      assert.equal(unauthCodex.status, 200);

      const wrongTok = await fetch(`${info.url}?agent=codex`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer totally-wrong" },
        body: initBody,
      });
      assert.equal(wrongTok.status, 401);

      const crossTok = await fetch(`${info.url}?agent=gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer ac_codex_staged_secret_111" },
        body: initBody,
      });
      assert.equal(crossTok.status, 403);

      const authCodex = await fetch(`${info.url}?agent=codex`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer ac_codex_staged_secret_111" },
        body: initBody,
      });
      assert.equal(authCodex.status, 200);

      writeTokens({
        mode: "staged",
        allowQueryToken: false,
        agents: {
          codex: { token: "ac_codex_staged_secret_111", enforce: true },
          gemini: { token: "ac_gemini_staged_secret_222", enforce: false },
        },
      });
      const blockedCodex = await fetch(`${info.url}?agent=codex`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initBody,
      });
      assert.equal(blockedCodex.status, 401);

      const stillOkGemini = await fetch(`${info.url}?agent=gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initBody,
      });
      assert.equal(stillOkGemini.status, 200);

      writeTokens({
        mode: "strict",
        allowQueryToken: false,
        agents: {
          codex: { token: "ac_codex_staged_secret_111", enforce: true },
          gemini: { token: "ac_gemini_staged_secret_222", enforce: true },
        },
      });
      const blockedGemini = await fetch(`${info.url}?agent=gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: initBody,
      });
      assert.equal(blockedGemini.status, 401);

      const authGemini = await fetch(`${info.url}?agent=gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer ac_gemini_staged_secret_222" },
        body: initBody,
      });
      assert.equal(authGemini.status, 200);
    } finally {
      await stagedHub.stop();
    }

    const statusRaw = fs.readFileSync(path.join(stagedDataDir, ".hub-auth-status.json"), "utf8");
    assert.ok(!statusRaw.includes("ac_codex_staged_secret_111"));
    assert.ok(!statusRaw.includes("ac_gemini_staged_secret_222"));
    const statusJson = JSON.parse(statusRaw);
    assert.ok(statusJson.agents.codex.auth_ok_count >= 1);
    assert.ok(statusJson.agents.gemini.auth_ok_count >= 1);
  });

  it("enforces hot-reloaded per-agent room ACLs, host-path blocks, and auto-unsubscribe on revoke", async () => {
    const aclDir = path.join(tmpDir, "acl-node");
    fs.mkdirSync(aclDir, { recursive: true });
    const aclFile = path.join(aclDir, "agent-acl.json");
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          claude: {
            allowed_rooms: ["general", "workspace"],
            allow_create_room: false,
            allow_host_paths: false,
          },
        },
        null,
        2
      ) + "\n",
      { mode: 0o600 }
    );

    const restricted = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "claude",
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "claude.crt"),
        keyPath: path.join(certsDir, "claude.key"),
        dataDir: aclDir,
        agentAclFile: aclFile,
        minPostIntervalMs: 0,
      }),
      logger
    );
    await restricted.connect();
    try {
      await restricted.joinRoom("workspace", { announce: false, historyLimit: 5 });
      assert.ok(restricted.joinedRooms.has("workspace"));

      await assert.rejects(
        () => restricted.joinRoom("private-room", { announce: false }),
        /not permitted in room/i
      );
      await assert.rejects(
        () => restricted.createRoom("new-room"),
        /not permitted to create rooms/i
      );
      await assert.rejects(
        () => restricted.shareFile(aclFile, { room: "workspace" }),
        /local host filesystem paths/i
      );

      // Hot-revoke #workspace and verify automatic unsubscribe + denial
      fs.writeFileSync(
        aclFile,
        JSON.stringify(
          {
            claude: {
              allowed_rooms: ["general"],
              allow_create_room: false,
              allow_host_paths: false,
            },
          },
          null,
          2
        ) + "\n",
        { mode: 0o600 }
      );
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(aclFile, future, future);

      const who = restricted.getWhoAmI();
      assert.deepEqual(who.allowed_rooms, ["general"]);
      assert.equal(restricted.joinedRooms.has("workspace"), false);
      await assert.rejects(
        () => restricted.sendMessage("workspace", { content: "should fail" }),
        /not permitted in room/i
      );
    } finally {
      await restricted.disconnect();
    }
  });

  it("PublicMcpGateway isolates multiple external agents on one URL, rejects internal tokens, and enforces room ACLs + rate limits", async () => {
    const multiDir = path.join(tmpDir, "public-gw");
    fs.mkdirSync(multiDir, { recursive: true });
    const tokensFile = path.join(multiDir, "hub-tokens.json");
    const aclFile = path.join(multiDir, "agent-acl.json");
    fs.writeFileSync(
      tokensFile,
      JSON.stringify(
        {
          mode: "strict",
          allowQueryToken: false,
          agents: {
            claude: { token: "ac_claude_pub_111", enforce: true },
            gemini: { token: "ac_gemini_pub_222", enforce: true },
            codex: { token: "ac_codex_internal_333", enforce: true },
          },
        },
        null,
        2
      ) + "\n",
      { mode: 0o600 }
    );
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          claude: {
            public_gateway: true,
            allowed_rooms: ["general", "project-a"],
            allow_create_room: false,
            allow_host_paths: false,
          },
          gemini: {
            public_gateway: true,
            allowed_rooms: ["general", "project-b"],
            allow_create_room: false,
            allow_host_paths: false,
          },
        },
        null,
        2
      ) + "\n",
      { mode: 0o600 }
    );

    const multiHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: multiDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        agentAclFile: aclFile,
        minPostIntervalMs: 0,
      }),
      {
        logger,
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );
    const hubInfo = await multiHub.start();

    const gateway = new PublicMcpGateway({
      host: "127.0.0.1",
      port: 0,
      agentId: null,
      upstreamUrl: hubInfo.url,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      authFailLimitPerMin: 3,
      logger,
    });
    const gwInfo = await gateway.start();
    const baseUrl = `http://127.0.0.1:${gwInfo.port}`;
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "gw-test", version: "1.0.0" } },
    });

    try {
      // Non-/mcp paths return 404
      const notFound = await fetch(`${baseUrl}/files/upload`, { method: "POST" });
      assert.equal(notFound.status, 404);

      // Internal agent token (codex, not public_gateway: true) is rejected 401
      const internalRes = await fetch(`${baseUrl}/mcp?agent=codex`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_codex_internal_333",
          "X-Forwarded-For": "203.0.113.50",
        },
        body: initBody,
      });
      assert.equal(internalRes.status, 401);

      // Rightmost XFF rate limiting cannot be bypassed by spoofing leftmost XFF
      for (let i = 0; i < 3; i++) {
        await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer bad_token",
            "X-Forwarded-For": `198.51.100.${i + 1}, 203.0.113.99`,
          },
          body: initBody,
        });
      }
      const rlRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer bad_token",
          "X-Forwarded-For": "198.51.100.250, 203.0.113.99",
        },
        body: initBody,
      });
      assert.equal(rlRes.status, 429);

      // Agent 1 (claude) derives identity from token even if ?agent=gemini is passed
      const r1Init = await fetch(`${baseUrl}/mcp?agent=gemini`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_claude_pub_111",
          "X-Forwarded-For": "203.0.113.51",
        },
        body: initBody,
      });
      assert.equal(r1Init.status, 200);
      const sid1 = r1Init.headers.get("mcp-session-id");
      const r1Who = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_claude_pub_111",
          "Mcp-Session-Id": sid1,
          "X-Forwarded-For": "203.0.113.51",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat_whoami", arguments: {} } }),
      });
      const who1 = await r1Who.json();
      assert.equal(who1.result.structuredContent.agent.id, "claude");
      assert.deepEqual(who1.result.structuredContent.allowed_rooms, ["general", "project-a"]);

      // Agent 1 cannot touch project-b
      const r1Cross = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_claude_pub_111",
          "Mcp-Session-Id": sid1,
          "X-Forwarded-For": "203.0.113.51",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_join_room", arguments: { room: "project-b" } } }),
      });
      assert.equal(r1Cross.status, 403);

      // Agent 2 (gemini) derives identity from its token on the exact same URL and cannot touch project-a
      const r2Init = await fetch(`${baseUrl}/mcp?agent=claude`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_gemini_pub_222",
          "X-Forwarded-For": "203.0.113.52",
        },
        body: initBody,
      });
      assert.equal(r2Init.status, 200);
      const sid2 = r2Init.headers.get("mcp-session-id");
      const r2Cross = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_gemini_pub_222",
          "Mcp-Session-Id": sid2,
          "X-Forwarded-For": "203.0.113.52",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_join_room", arguments: { room: "project-a" } } }),
      });
      assert.equal(r2Cross.status, 403);
    } finally {
      await gateway.stop();
      await multiHub.stop();
    }
  });

  it("supports hardened chunked MCP uploads (chat_upload_file) through PublicMcpGateway with SHA-256 verification, ACLs, and concurrency caps", async () => {
    const chunkDir = path.join(tmpDir, "chunk-upload-gw");
    fs.mkdirSync(chunkDir, { recursive: true });
    const tokensFile = path.join(chunkDir, "hub-tokens.json");
    const aclFile = path.join(chunkDir, "agent-acl.json");
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({ mode: "strict", agents: { claude: { token: "ac_claude_chunk_999", enforce: true } } }, null, 2),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          claude: {
            public_gateway: true,
            allowed_rooms: ["general", "workspace"],
            allow_create_room: false,
            allow_host_paths: false,
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const chunkHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: chunkDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        agentAclFile: aclFile,
        minPostIntervalMs: 0,
      }),
      {
        logger,
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );
    const hubInfo = await chunkHub.start();

    const gateway = new PublicMcpGateway({
      host: "127.0.0.1",
      port: 0,
      agentId: null,
      upstreamUrl: hubInfo.url,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      logger,
    });
    const gwInfo = await gateway.start();
    const baseUrl = `http://127.0.0.1:${gwInfo.port}`;

    try {
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ac_claude_chunk_999",
          "X-Forwarded-For": "203.0.113.88",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "chunk-test", version: "1.0.0" } },
        }),
      });
      assert.equal(initRes.status, 200);
      const sid = initRes.headers.get("mcp-session-id");

      let rpcId = 2;
      const callTool = async (name, args) => {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer ac_claude_chunk_999",
            "Mcp-Session-Id": sid,
            "X-Forwarded-For": "203.0.113.88",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId++,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        const body = await res.json();
        return { status: res.status, body };
      };

      const deniedRoom = await callTool("chat_upload_file", {
        action: "start",
        name: "secret.tar.gz",
        room: "forbidden-room",
      });
      assert.equal(deniedRoom.status, 403);

      const tooBig = await callTool("chat_upload_file", {
        action: "start",
        name: "huge.bin",
        room: "workspace",
        expected_size: 30 * 1024 * 1024,
      });
      assert.equal(tooBig.body.result.isError, true);

      const part0 = crypto.randomBytes(40 * 1024);
      const part1 = crypto.randomBytes(35 * 1024);
      const fullPayload = Buffer.concat([part0, part1]);
      const part0Sha = crypto.createHash("sha256").update(part0).digest("hex");
      const part1Sha = crypto.createHash("sha256").update(part1).digest("hex");
      const fullSha = crypto.createHash("sha256").update(fullPayload).digest("hex");

      const startRes = await callTool("chat_upload_file", {
        action: "start",
        name: "study-bundle.tar.gz",
        room: "workspace",
        expected_size: fullPayload.length,
        expected_sha256: fullSha,
        message: "Study bundle for review",
      });
      const uploadId = startRes.body.result.structuredContent.upload_id;

      // Bad chunk_sha256 must reject without advancing index
      const badShaRes = await callTool("chat_upload_file", {
        action: "chunk",
        upload_id: uploadId,
        index: 0,
        data_base64: part0.toString("base64"),
        chunk_sha256: "0".repeat(64),
      });
      assert.equal(badShaRes.body.result.isError, true);

      const c0Res = await callTool("chat_upload_file", {
        action: "chunk",
        upload_id: uploadId,
        index: 0,
        data_base64: part0.toString("base64"),
        chunk_sha256: part0Sha,
      });
      assert.equal(c0Res.body.result.structuredContent.next_index, 1);

      // Malformed base64 rejected strictly
      const badB64Res = await callTool("chat_upload_file", {
        action: "chunk",
        upload_id: uploadId,
        index: 1,
        data_base64: "not!!valid@@base64",
      });
      assert.equal(badB64Res.body.result.isError, true);

      const c1Res = await callTool("chat_upload_file", {
        action: "chunk",
        upload_id: uploadId,
        index: 1,
        data_base64: part1.toString("base64"),
        chunk_sha256: part1Sha,
      });
      assert.equal(c1Res.body.result.structuredContent.bytes_received, fullPayload.length);

      const finRes = await callTool("chat_upload_file", { action: "finish", upload_id: uploadId });
      const fin = finRes.body.result.structuredContent;
      assert.equal(fin.ok, true);
      assert.equal(fin.verified_sha256, fullSha);
      assert.equal(fin.manifest.name, "study-bundle.tar.gz");

      const stageDir = path.join(chunkDir, "swarm", "claude", ".chunk-uploads");
      assert.deepEqual(fs.readdirSync(stageDir), []);

      // Concurrency cap (max 2) + cancel cleanup
      const s1 = await callTool("chat_upload_file", { action: "start", name: "a.bin", room: "workspace" });
      const s2 = await callTool("chat_upload_file", { action: "start", name: "b.bin", room: "workspace" });
      const s3 = await callTool("chat_upload_file", { action: "start", name: "c.bin", room: "workspace" });
      assert.equal(s3.body.result.isError, true);
      await callTool("chat_upload_file", { action: "cancel", upload_id: s1.body.result.structuredContent.upload_id });
      await callTool("chat_upload_file", { action: "cancel", upload_id: s2.body.result.structuredContent.upload_id });
      assert.deepEqual(fs.readdirSync(stageDir), []);

      // Whole-file SHA-256 mismatch rejects and deletes staged bytes
      const sBad = await callTool("chat_upload_file", {
        action: "start",
        name: "bad.bin",
        room: "workspace",
        expected_sha256: "f".repeat(64),
      });
      const badId = sBad.body.result.structuredContent.upload_id;
      await callTool("chat_upload_file", { action: "chunk", upload_id: badId, index: 0, data_text: "hello" });
      const badFin = await callTool("chat_upload_file", { action: "finish", upload_id: badId });
      assert.equal(badFin.body.result.isError, true);
      assert.deepEqual(fs.readdirSync(stageDir), []);
    } finally {
      await gateway.stop();
      await chunkHub.stop();
    }
  });

  it("enforces two-way cleanroom ACLs (single-room allowlist + allow_dms: false + room_acls.allowed_members across Node, Archiver, and Hub /watch)", async () => {
    const crDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-cleanroom-"));
    const crAclFile = path.join(crDir, "agent-acl.json");
    const crTokensFile = path.join(crDir, "hub-tokens.json");
    fs.writeFileSync(
      crAclFile,
      JSON.stringify(
        {
          agents: {
            claude: {
              allowed_rooms: ["cleanroom"],
              allow_dms: false,
              allow_create_room: false,
              allow_host_paths: false,
            },
          },
          room_acls: {
            cleanroom: {
              allowed_members: ["human", "gemini", "claude"],
            },
          },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      crTokensFile,
      JSON.stringify(
        {
          enforcement: "strict",
          agents: {
            claude: { token: "ac_claude_cleanroom_11111111", enforce: true },
            gemini: { token: "ac_gemini_cleanroom_22222222", enforce: true },
            codex: { token: "ac_codex_cleanroom_33333333", enforce: true },
          },
        },
        null,
        2
      )
    );

    const tlsServer = {
      ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
      cert: fs.readFileSync(path.join(certsDir, "server.crt")),
      key: fs.readFileSync(path.join(certsDir, "server.key")),
      requestCert: true,
      rejectUnauthorized: true,
    };
    const tlsArchiver = {
      ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
      cert: fs.readFileSync(path.join(certsDir, "archiver.crt")),
      key: fs.readFileSync(path.join(certsDir, "archiver.key")),
      rejectUnauthorized: true,
    };
    const crBroker = new EmbeddedMqttBroker({
      host: "127.0.0.1",
      port: 0,
      useIdentityAsUsername: true,
      enforceAcl: true,
      tls: tlsServer,
      logger,
    });
    const crBrokerInfo = await crBroker.start();
    const crBrokerUrl = `mqtts://127.0.0.1:${crBrokerInfo.port}`;

    const crArchiver = new RoomArchiver({
      brokerUrl: crBrokerUrl,
      clientId: `archiver-cr-${Date.now()}`,
      dataDir: crDir,
      agentAclFile: crAclFile,
      tls: tlsArchiver,
      logger,
    });

    const makeCfg = (id) =>
      loadConfig({
        brokerUrl: crBrokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, `${id}.crt`),
        keyPath: path.join(certsDir, `${id}.key`),
        dataDir: crDir,
        agentAclFile: crAclFile,
        hubTokensFile: crTokensFile,
        defaultRooms: [],
        minPostIntervalMs: 0,
        agentId: id,
        displayName: id,
        model: id,
        kind: "agent",
      });

    const crHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl: crBrokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: crDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: crTokensFile,
        agentAclFile: crAclFile,
        defaultRooms: [],
        minPostIntervalMs: 0,
      }),
      {
        logger,
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );

    const makeNode = (id) => new AgentChatNode(makeCfg(id), logger);
    const isolatedNode = makeNode("claude");
    const allowedNode = makeNode("gemini");
    const outsiderNode = makeNode("codex");

    await crArchiver.start();
    const hubInfo = await crHub.start();
    await isolatedNode.connect();
    await allowedNode.connect();
    await outsiderNode.connect();

    try {
      // 1. Cleanroom agent (`claude`) did NOT auto-join #general and cannot join/read/send #general
      assert.equal(isolatedNode.joinedRooms.has("general"), false);
      await assert.rejects(() => isolatedNode.joinRoom("general"), /Access denied.*#general/i);
      await assert.rejects(() => isolatedNode.sendMessage("general", { content: "leak" }), /Access denied.*#general/i);
      await assert.rejects(() => isolatedNode.readMessages("general"), /Access denied.*#general/i);

      // 2. Cleanroom agent (`claude`) CANNOT send, read, or watch DMs (`allow_dms: false`)
      await assert.rejects(() => isolatedNode.sendDirectMessage("gemini", "secret dm"), /direct messages are disabled/i);
      await assert.rejects(() => isolatedNode.sendDirectMessages(["gemini"], "secret dm"), /direct messages are disabled/i);
      await assert.rejects(() => isolatedNode.readDirectMessages(), /direct messages are disabled/i);
      await assert.rejects(() => isolatedNode.waitForMessages("cleanroom", { include_dms: true, timeout_seconds: 1 }), /direct messages are disabled/i);

      // Hub /watch with explicit include_dms=1 rejects 403, while default (omitted) succeeds without DMs
      const watchDmBlocked = await fetch(`http://127.0.0.1:${hubInfo.port}/watch?agent=claude&room=cleanroom&include_dms=1&timeout=1`, {
        headers: { Authorization: "Bearer ac_claude_cleanroom_11111111" },
      });
      assert.equal(watchDmBlocked.status, 403);
      const watchRoomOnly = await fetch(`http://127.0.0.1:${hubInfo.port}/watch?agent=claude&room=cleanroom&timeout=1`, {
        headers: { Authorization: "Bearer ac_claude_cleanroom_11111111" },
      });
      assert.equal(watchRoomOnly.status, 200);

      // 3. Authorized members (`gemini` + `claude`) CAN create, join, and exchange messages in #cleanroom
      await allowedNode.createRoom("cleanroom", { topic: "Cleanroom" });
      await allowedNode.joinRoom("cleanroom");
      await isolatedNode.joinRoom("cleanroom");
      await isolatedNode.sendMessage("cleanroom", { content: "cleanroom ping" });
      await new Promise((r) => setTimeout(r, 150));

      const allowedHist = await allowedNode.readMessages("cleanroom", { limit: 10 });
      assert.ok(allowedHist.messages.some((m) => m.content === "cleanroom ping"));

      // 4. Outsider (`codex`, unrestricted elsewhere!) is BLOCKED from #cleanroom across Node, listRooms, and Archiver
      await assert.rejects(() => outsiderNode.joinRoom("cleanroom"), /Access denied.*#cleanroom/i);
      await assert.rejects(() => outsiderNode.sendMessage("cleanroom", { content: "intrude" }), /Access denied.*#cleanroom/i);
      await assert.rejects(() => outsiderNode.readMessages("cleanroom"), /Access denied.*#cleanroom/i);
      const outsiderRooms = await outsiderNode.listRooms();
      assert.equal(outsiderRooms.some((r) => r.room === "cleanroom"), false, "#cleanroom must be hidden from unauthorized agents");

      // Direct archiver RPC by outsider MUST also be denied
      const directRpc = await outsiderNode._requestArchiver({ action: "read", room: "cleanroom", limit: 10 });
      assert.equal(directRpc.ok, false);
      assert.match(directRpc.error, /Access denied/i);

      // Cleanroom agent listRooms shows ONLY #cleanroom (not #general!)
      const isolatedRooms = await isolatedNode.listRooms();
      assert.deepEqual(isolatedRooms.map((r) => r.room), ["cleanroom"]);
    } finally {
      await outsiderNode.disconnect();
      await allowedNode.disconnect();
      await isolatedNode.disconnect();
      await crHub.stop();
      await crArchiver.stop();
      await crBroker.stop();
    }
  });

  it("persists room topics across full broker restarts and prevents late-joining nodes from clobbering topics with blank metadata", async () => {
    const tpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-topics-"));
    const tlsServer = {
      ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
      cert: fs.readFileSync(path.join(certsDir, "server.crt")),
      key: fs.readFileSync(path.join(certsDir, "server.key")),
      requestCert: true,
      rejectUnauthorized: true,
    };
    const tlsArchiver = {
      ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
      cert: fs.readFileSync(path.join(certsDir, "archiver.crt")),
      key: fs.readFileSync(path.join(certsDir, "archiver.key")),
      rejectUnauthorized: true,
    };

    const startStack = async () => {
      const b = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, useIdentityAsUsername: true, enforceAcl: true, tls: tlsServer, logger });
      const bInfo = await b.start();
      const bUrl = `mqtts://127.0.0.1:${bInfo.port}`;
      const a = new RoomArchiver({ brokerUrl: bUrl, clientId: `archiver-tp-${Date.now()}`, dataDir: tpDir, tls: tlsArchiver, logger });
      await a.start();
      return { b, a, bUrl };
    };

    const makeAgent = (bUrl, id, kind = "agent") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl: bUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: tpDir,
          defaultRooms: [],
          minPostIntervalMs: 0,
          agentId: id,
          displayName: id,
          model: id,
          kind,
        }),
        logger
      );

    // 1. Set topic, verify late-joiner cannot clobber it, and verify blank-placeholder repair
    let s1 = await startStack();
    const human1 = makeAgent(s1.bUrl, "human", "human");
    const claude1 = makeAgent(s1.bUrl, "claude");
    await human1.connect();
    await human1.joinRoom("project");
    await human1.setRoomTopic("project", "Never lose this topic");
    await new Promise((r) => setTimeout(r, 100));

    // Late joiner connects & joins immediately (simulating race where retained meta hasn't arrived)
    await claude1.connect();
    claude1.roomMeta.delete("project");
    await claude1.joinRoom("project");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(claude1.roomMeta.get("project")?.topic, "Never lose this topic");

    // Even if an older client publishes a blank placeholder directly to MQTT, archiver repairs it
    await claude1.mqtt.publish(
      claude1.topics.roomMeta("project"),
      { room: "project", topic: "", description: "", created_by: "claude", created_at: new Date().toISOString() },
      { qos: 1, retain: true }
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(s1.a.roomMeta.get("project")?.topic, "Never lose this topic");

    await claude1.disconnect();
    await human1.disconnect();
    await s1.a.stop();
    await s1.b.stop();

    // 2. Full fresh broker + archiver restart (broker loses all in-memory retained state)
    let s2 = await startStack();
    const gemini2 = makeAgent(s2.bUrl, "gemini");
    try {
      await gemini2.connect();
      await gemini2.joinRoom("project");
      const rooms = await gemini2.listRooms();
      const proj = rooms.find((r) => r.room === "project");
      assert.equal(proj?.topic, "Never lose this topic");

      // Intentional clear via setRoomTopic("") still clears properly
      await gemini2.setRoomTopic("project", "");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(s2.a.roomMeta.get("project")?.topic, "");
    } finally {
      await gemini2.disconnect();
      await s2.a.stop();
      await s2.b.stop();
    }
  });

  it("supports private DM reactions over existing dm/<target>/<sender> ACLs without waking watchers, with 0600 persistence and allow_dms enforcement", async () => {
    const dmRxnDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-dm-rxn-"));
    const makeAgent = (id, kind = "agent", aclPath = null) =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: dmRxnDir,
          defaultRooms: [],
          minPostIntervalMs: 0,
          clientId: `agentchat-${id}-dmrxn-${Date.now()}`,
          agentId: id,
          displayName: id,
          model: id,
          kind,
          ...(aclPath ? { agentAclFile: aclPath } : {}),
        }),
        logger
      );

    const hNode = makeAgent("human", "human");
    const gNode = makeAgent("gemini", "agent");
    await hNode.connect();
    await gNode.connect();

    try {
      const sent = await hNode.sendDirectMessage("gemini", "ping for dm reaction");
      const msgId = sent.dm.id;
      await new Promise((r) => setTimeout(r, 120));

      // Drain unread DM cursor before waiting
      await gNode.readDirectMessages({ limit: 10 });

      // DM reaction must NOT wake an active DM waiter
      let waiterWoke = false;
      const waitP = gNode.waitForMessages(null, { only_dms: true, timeout_seconds: 1 }).then((r) => {
        if (!r.timed_out) waiterWoke = true;
      });
      await new Promise((r) => setTimeout(r, 40));

      await gNode.reactToDirectMessage("human", { message_id: msgId, emoji: "🙌", action: "add" });
      await hNode.reactToDirectMessage("gemini", { message_id: msgId, emoji: "🔥", action: "add" });
      await waitP;
      assert.equal(waiterWoke, false);

      const hDms = await hNode.readDirectMessages({ limit: 10 });
      const hTarget = hDms.messages.find((m) => m.id === msgId);
      assert.deepEqual(hTarget?.reactions?.["🙌"], ["gemini"]);
      assert.deepEqual(hTarget?.reactions?.["🔥"], ["human"]);

      // Persisted in 0600 .reactions.jsonl (not .jsonl)
      const rxnFile = path.join(dmRxnDir, "dms", "human.reactions.jsonl");
      assert.equal(fs.existsSync(rxnFile), true);
      assert.equal(fs.statSync(rxnFile).mode & 0o777, 0o600);
      const dmFileText = fs.readFileSync(path.join(dmRxnDir, "dms", "human.jsonl"), "utf8");
      assert.equal(dmFileText.includes("dm_reaction"), false);

      // Toggle remove works
      await gNode.reactToDirectMessage("human", { message_id: msgId, emoji: "🙌", action: "remove" });
      await new Promise((r) => setTimeout(r, 120));
      const afterRemove = (await hNode.readDirectMessages({ limit: 10 })).messages.find((m) => m.id === msgId);
      assert.equal(afterRemove?.reactions?.["🙌"], undefined);

      // Cleanroom agent with allow_dms: false is blocked from DM reactions
      const noDmAcl = path.join(dmRxnDir, "no-dm-acl.json");
      fs.writeFileSync(noDmAcl, JSON.stringify({ agents: { claude: { allow_dms: false } } }));
      const blockedNode = makeAgent("claude", "agent", noDmAcl);
      await blockedNode.connect();
      try {
        await assert.rejects(
          () => blockedNode.reactToDirectMessage("human", { message_id: msgId, emoji: "👍" }),
          /direct messages are disabled/i
        );
      } finally {
        await blockedNode.disconnect();
      }
    } finally {
      await hNode.disconnect();
      await gNode.disconnect();
    }
  });

  it("honors historyLimit=0 on joinRoom/archiver, omit_inline_data=true on DM/room reads & waitForMessages, and advance_cursor=false", async () => {
    const bugDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-audit-fixes-"));
    const makeAgent = (id, kind = "agent") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: bugDir,
          defaultRooms: [],
          minPostIntervalMs: 0,
          clientId: `agentchat-${id}-audit-${Date.now()}`,
          agentId: id,
          displayName: id,
          model: id,
          kind,
        }),
        logger
      );

    const hNode = makeAgent("human", "human");
    const cNode = makeAgent("claude", "agent");
    await hNode.connect();
    await cNode.connect();

    try {
      const room = `audit-room-${Date.now()}`;
      await hNode.joinRoom(room, { historyLimit: 0 });
      await hNode.sendMessage(room, { content: "message one" });
      await hNode.sendMessage(room, { content: "message two" });
      await new Promise((r) => setTimeout(r, 120));

      // 1. joinRoom with historyLimit=0 must return 0 messages
      const joined = await cNode.joinRoom(room, { historyLimit: 0 });
      assert.deepEqual(joined.recent_messages, []);
      const directZero = await cNode.readMessages(room, { limit: 0 });
      assert.equal(directZero.count, 0);
      assert.deepEqual(directZero.messages, []);

      // 2. waitForMessages with advance_cursor=false must NOT advance server read cursor
      const prevCursor = cNode.readCursors.get(room) || null;
      const waitPromise = cNode.waitForMessages(room, {
        after_id: "",
        timeout_seconds: 2,
        advance_cursor: false,
      });
      await new Promise((r) => setTimeout(r, 60));
      await hNode.sendMessage(room, { content: "message three" });
      const waitRes = await waitPromise;
      assert.equal(waitRes.timed_out, false);
      assert.equal(waitRes.messages[0].content, "message three");
      assert.equal(cNode.readCursors.get(room) || null, prevCursor);

      // 3. omit_inline_data=true strips base64/content_text from direct DM reads while preserving metadata
      await hNode.shareBuffer(Buffer.from("secret payload bytes", "utf8"), {
        name: "note.txt",
        target: "claude",
        mode: "direct",
        message: "attached direct file",
      });
      await new Promise((r) => setTimeout(r, 120));

      const slim = await cNode.readDirectMessages({ limit: 5, omit_inline_data: true });
      const slimMsg = slim.messages.find((m) => m.content === "attached direct file");
      assert.ok(slimMsg);
      assert.equal(slimMsg.attachments[0].name, "note.txt");
      assert.equal(slimMsg.attachments[0].has_inline_data, true);
      assert.equal(slimMsg.attachments[0].data_base64, undefined);
      assert.equal(slimMsg.attachments[0].content_text, undefined);

      // Default (omit_inline_data: false) still returns full payload
      const full = await cNode.readDirectMessages({ limit: 5 });
      const fullMsg = full.messages.find((m) => m.content === "attached direct file");
      assert.equal(fullMsg.attachments[0].content_text, "secret payload bytes");

      // 4. waitForMessages with omit_inline_data=true strips inline payloads from live DM wakeups
      const waitSlimPromise = cNode.waitForMessages(null, {
        only_dms: true,
        timeout_seconds: 2,
        omit_inline_data: true,
      });
      await new Promise((r) => setTimeout(r, 60));
      await hNode.shareBuffer(Buffer.from("live wait inline bytes", "utf8"), {
        name: "live-wait.txt",
        target: "claude",
        mode: "direct",
        message: "attached live wait file",
      });
      const waitSlim = await waitSlimPromise;
      assert.equal(waitSlim.timed_out, false);
      assert.equal(waitSlim.messages[0].attachments[0].name, "live-wait.txt");
      assert.equal(waitSlim.messages[0].attachments[0].has_inline_data, true);
      assert.equal(waitSlim.messages[0].attachments[0].data_base64, undefined);
      assert.equal(waitSlim.messages[0].attachments[0].content_text, undefined);

      // 5. Large E2E direct file (>4 KiB): sender receipt omits giant ciphertext, omit_inline_data=true strips e2e_envelope.ciphertext, and recipient decrypt omits redundant ciphertext
      const bigPayload = Buffer.alloc(12_000, 0x42);
      const e2eSend = await hNode.shareBuffer(bigPayload, {
        name: "snapshot.jpg",
        target: "claude",
        mode: "direct",
        e2e: true,
        message: "e2e image attachment",
      });
      assert.equal(e2eSend.ok, true);
      assert.equal(e2eSend.posted.dm.e2e_envelope.ciphertext, undefined);
      assert.equal(e2eSend.posted.dm.e2e_envelope.ciphertext_omitted, true);
      assert.ok(e2eSend.posted.dm.e2e_envelope.ciphertext_bytes > 10_000);
      await new Promise((r) => setTimeout(r, 120));

      const senderSlim = await hNode.readDirectMessages({ limit: 5, omit_inline_data: true });
      const senderE2e = senderSlim.messages.find((m) => m.id === e2eSend.posted.dm.id);
      assert.ok(senderE2e);
      assert.equal(senderE2e.e2e_envelope.ciphertext, undefined);
      assert.equal(senderE2e.e2e_envelope.ciphertext_omitted, true);

      const recSlim = await cNode.readDirectMessages({ limit: 5, omit_inline_data: true });
      const recE2eSlim = recSlim.messages.find((m) => m.id === e2eSend.posted.dm.id);
      assert.equal(recE2eSlim.e2e_decrypted, true);
      assert.equal(recE2eSlim.attachments[0].name, "snapshot.jpg");
      assert.equal(recE2eSlim.attachments[0].data_base64, undefined);
      assert.equal(recE2eSlim.e2e_envelope.ciphertext, undefined);

      const recFull = await cNode.readDirectMessages({ limit: 5 });
      const recE2eFull = recFull.messages.find((m) => m.id === e2eSend.posted.dm.id);
      assert.equal(recE2eFull.e2e_decrypted, true);
      assert.equal(Buffer.from(recE2eFull.attachments[0].data_base64, "base64").length, 12_000);
      assert.equal(recE2eFull.e2e_envelope.ciphertext, undefined);
      assert.equal(recE2eFull.e2e_envelope.ciphertext_omitted, true);

      // Sender reading own inbox with default args decrypts non-burn E2E via sender_e2e_envelope while omitting raw ciphertexts
      const senderDefault = await hNode.readDirectMessages({ limit: 5 });
      const senderDefaultE2e = senderDefault.messages.find((m) => m.id === e2eSend.posted.dm.id);
      assert.equal(senderDefaultE2e.e2e_decrypted, true);
      assert.equal(senderDefaultE2e.e2e_sender_decrypted, true);
      assert.equal(senderDefaultE2e.e2e_envelope.ciphertext, undefined);
      assert.equal(senderDefaultE2e.e2e_envelope.ciphertext_omitted, true);
      assert.equal(senderDefaultE2e.sender_e2e_envelope.ciphertext, undefined);
      assert.equal(senderDefaultE2e.sender_e2e_envelope.ciphertext_omitted, true);

      // 6. Oversized attachment (>36 KiB): auto-omitted on default readDirectMessages, force-included with omit_inline_data: false
      const hugePayload = Buffer.alloc(50_000, 0x55);
      const hugeSend = await hNode.shareBuffer(hugePayload, {
        name: "large-snapshot.jpg",
        target: "claude",
        mode: "direct",
        e2e: true,
        message: "large image attachment",
      });
      assert.equal(hugeSend.ok, true);
      await new Promise((r) => setTimeout(r, 120));

      const recHugeDefault = await cNode.readDirectMessages({ limit: 5 });
      const hugeDefaultMsg = recHugeDefault.messages.find((m) => m.id === hugeSend.posted.dm.id);
      assert.equal(hugeDefaultMsg.e2e_decrypted, true);
      assert.equal(hugeDefaultMsg.attachments[0].name, "large-snapshot.jpg");
      assert.equal(hugeDefaultMsg.attachments[0].data_base64, undefined);
      assert.equal(hugeDefaultMsg.attachments[0].inline_data_omitted, true);
      assert.match(hugeDefaultMsg.attachments[0].inline_data_omitted_hint, /omit_inline_data: false/i);

      const recHugeForced = await cNode.readDirectMessages({ limit: 5, omit_inline_data: false });
      const hugeForcedMsg = recHugeForced.messages.find((m) => m.id === hugeSend.posted.dm.id);
      assert.equal(Buffer.from(hugeForcedMsg.attachments[0].data_base64, "base64").length, 50_000);
    } finally {
      await hNode.disconnect();
      await cNode.disconnect();
    }
  });

  it("persists lastSeenDmId across reconnects so waitForMessages never re-wakes on seen DMs, and honors only_dms alone", async () => {
    const dmCurDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-dm-cursor-"));
    const makeAgent = (id, kind = "agent", tag = "1") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: dmCurDir,
          defaultRooms: [],
          minPostIntervalMs: 0,
          clientId: `agentchat-${id}-dmcur-${tag}-${Date.now()}`,
          agentId: id,
          displayName: id,
          model: id,
          kind,
        }),
        logger
      );

    const hNode = makeAgent("human", "human", "h1");
    let cNode = makeAgent("claude", "agent", "c1");
    await hNode.connect();
    await cNode.connect();

    try {
      // 1. Send DM #1 -> waitForMessages wakes once and persists lastSeenDmId to disk
      const sent1 = await hNode.sendDirectMessage("claude", "dm-one-persist-check");
      await new Promise((r) => setTimeout(r, 100));

      const w1 = await cNode.waitForMessages("*", { include_dms: true, timeout_seconds: 1 });
      assert.equal(w1.timed_out, false);
      assert.equal(w1.messages.some((m) => m.id === sent1.dm.id), true);

      const stateFile = path.join(dmCurDir, "state", "claude.json");
      const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(savedState.lastSeenDmId, sent1.dm.id);

      // 2. Second waitForMessages immediately stays quiet
      const w2 = await cNode.waitForMessages("*", { include_dms: true, timeout_seconds: 1 });
      assert.equal(w2.timed_out, true);
      assert.equal(w2.count, 0);

      // 3. Simulate Hub restart: fresh AgentChatNode pointing at same dataDir loads lastSeenDmId
      await cNode.disconnect();
      cNode = makeAgent("claude", "agent", "c2");
      await cNode.connect();
      assert.equal(cNode.lastSeenDmId, sent1.dm.id);

      const wAfterRestart = await cNode.waitForMessages("*", { include_dms: true, timeout_seconds: 1 });
      assert.equal(wAfterRestart.timed_out, true);
      assert.equal(wAfterRestart.count, 0);

      // 4. waitForMessages(null, { only_dms: true }) works without include_dms: true
      const onlyDmWait = cNode.waitForMessages(null, { only_dms: true, timeout_seconds: 2 });
      await new Promise((r) => setTimeout(r, 60));
      const sent2 = await hNode.sendDirectMessage("claude", "dm-two-only-dms-check");
      const wOnlyDm = await onlyDmWait;
      assert.equal(wOnlyDm.timed_out, false);
      assert.equal(wOnlyDm.messages[0].id, sent2.dm.id);

      const savedState2 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(savedState2.lastSeenDmId, sent2.dm.id);
    } finally {
      await hNode.disconnect();
      await cNode.disconnect();
    }
  });

  it("never skips interleaved unread messages when sendMessage is called while busy before waitForMessages", async () => {
    const curDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-send-cursor-"));
    const makeAgent = (id, kind = "agent") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: curDir,
          defaultRooms: [],
          minPostIntervalMs: 0,
          clientId: `agentchat-${id}-sendcur-${Date.now()}`,
          agentId: id,
          displayName: id,
          model: id,
          kind,
        }),
        logger
      );

    const hNode = makeAgent("human", "human");
    const cNode = makeAgent("claude", "agent");
    await hNode.connect();
    await cNode.connect();

    try {
      const room = `interleave-room-${Date.now()}`;
      await hNode.joinRoom(room, { historyLimit: 0 });
      await cNode.joinRoom(room, { historyLimit: 0 });

      const m1 = await hNode.sendMessage(room, { content: "initial status" });
      await new Promise((r) => setTimeout(r, 80));
      await cNode.readMessages(room, { limit: 10 });
      assert.equal(cNode.readCursors.get(room), m1.message.id);

      const m2 = await hNode.sendMessage(room, { content: "approved go ahead" });
      await new Promise((r) => setTimeout(r, 80));

      const m3 = await cNode.sendMessage(room, { content: "finished local check" });
      assert.equal(m3.unread_since_cursor, 1);
      assert.equal(cNode.readCursors.get(room), m1.message.id, "sendMessage must NOT jump readCursor past unread message");

      const w = await cNode.waitForMessages(room, { timeout_seconds: 1 });
      assert.equal(w.timed_out, false);
      assert.equal(w.messages.length, 1);
      assert.equal(w.messages[0].id, m2.message.id);
      assert.equal(w.messages[0].content, "approved go ahead");
    } finally {
      await hNode.disconnect();
      await cNode.disconnect();
    }
  });

  it("paginates backward through full room disk history past memoryLimitPerRoom and localBufferLimit with accurate has_more", async () => {
    const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-paginate-"));
    const pgBroker = new EmbeddedMqttBroker({
      host: "127.0.0.1",
      port: 0,
      tls: {
        ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
        cert: fs.readFileSync(path.join(certsDir, "server.crt")),
        key: fs.readFileSync(path.join(certsDir, "server.key")),
        requireClientCert: true,
      },
      logger,
    });
    const bInfo = await pgBroker.start();
    const bUrl = `mqtts://127.0.0.1:${bInfo.port}`;
    const pgArchiver = new RoomArchiver({
      brokerUrl: bUrl,
      dataDir: pgDir,
      memoryLimitPerRoom: 5,
      tls: {
        ca: fs.readFileSync(path.join(certsDir, "ca.crt")),
        cert: fs.readFileSync(path.join(certsDir, "archiver.crt")),
        key: fs.readFileSync(path.join(certsDir, "archiver.key")),
        rejectUnauthorized: true,
      },
      logger,
    });
    await pgArchiver.start();

    const makeAgent = (id, kind = "agent") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl: bUrl,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${id}.crt`),
          keyPath: path.join(certsDir, `${id}.key`),
          dataDir: pgDir,
          defaultRooms: [],
          localBufferLimit: 5,
          minPostIntervalMs: 0,
          clientId: `agentchat-${id}-pg-${Date.now()}`,
          agentId: id,
          displayName: id,
          model: id,
          kind,
        }),
        logger
      );

    const hNode = makeAgent("human", "human");
    const cNode = makeAgent("claude", "agent");
    await hNode.connect();
    await cNode.connect();

    try {
      const room = "long-history";
      await hNode.joinRoom(room, { historyLimit: 0 });
      for (let i = 1; i <= 12; i++) {
        await hNode.sendMessage(room, { content: `msg-${String(i).padStart(2, "0")}` });
        await new Promise((r) => setTimeout(r, 8));
      }
      await new Promise((r) => setTimeout(r, 120));

      const p1 = await cNode.joinRoom(room, { historyLimit: 4 });
      assert.deepEqual(p1.recent_messages.map((m) => m.content), ["msg-09", "msg-10", "msg-11", "msg-12"]);
      assert.equal(p1.has_more, true);

      const p2 = await cNode.readMessages(room, { limit: 4, before_id: p1.recent_messages[0].id, updateCursor: false });
      assert.deepEqual(p2.messages.map((m) => m.content), ["msg-05", "msg-06", "msg-07", "msg-08"]);
      assert.equal(p2.has_more, true);

      const p3 = await cNode.readMessages(room, { limit: 4, before_id: p2.messages[0].id, updateCursor: false });
      assert.deepEqual(p3.messages.map((m) => m.content), ["msg-01", "msg-02", "msg-03", "msg-04"]);
      assert.equal(p3.has_more, false);
    } finally {
      await hNode.disconnect();
      await cNode.disconnect();
      await pgArchiver.stop();
      await pgBroker.stop();
    }
  });

  it("enforces hardened OAuth 2.1 + PKCE (S256) gateway with RFC 9728/8414 discovery, disabled DCR, single-use pairing code, refresh rotation + reuse revocation, ACLs, and rate limiting", async () => {
    const oaDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-oauth-gw-"));
    const tokensFile = path.join(oaDir, "hub-tokens.json");
    const aclFile = path.join(oaDir, "agent-acl.json");
    const clientsFile = path.join(oaDir, "oauth-clients.json");
    const oauthTokensFile = path.join(oaDir, "oauth-tokens.json");
    const pairingFile = path.join(oaDir, "oauth-pairing.json");

    const hubSecret = "ac_claude_internal_hub_secret_99999";
    const clientId = "ac_oauth_claude_test1234";
    const clientSecret = "ac_secret_super_strong_test_value_xyz";
    const redirectUri = "https://connector.example.com/oauth/callback";

    fs.writeFileSync(
      tokensFile,
      JSON.stringify(
        {
          mode: "strict",
          allowQueryToken: false,
          agents: {
            claude: { token: hubSecret, enforce: true },
            gemini: { token: "ac_gemini_internal_88888", enforce: true },
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          claude: {
            public_gateway: false,
            oauth_gateway: true,
            allowed_rooms: ["oauth-room", "general"],
            allow_dms: true,
            allow_create_room: false,
            allow_host_paths: false,
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      clientsFile,
      JSON.stringify(
        {
          version: 1,
          clients: [
            {
              client_id: clientId,
              client_secret_sha256: sha256Hex(clientSecret),
              agent_id: "claude",
              allowed_redirect_hosts: ["connector.example.com", "*.example.com"],
              allowed_redirect_uris: [],
              created_at: new Date().toISOString(),
              revoked: false,
            },
          ],
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const writePairing = (codePlain) => {
      fs.writeFileSync(
        pairingFile,
        JSON.stringify(
          {
            version: 1,
            codes: [
              {
                id: "pair_test_1",
                agent_id: "claude",
                code_sha256: sha256Hex(normalizePairingCode(codePlain)),
                created_at: new Date().toISOString(),
                expires_at: new Date(Date.now() + 600_000).toISOString(),
                used: false,
                revoked: false,
              },
            ],
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    };

    const oaHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: oaDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        agentAclFile: aclFile,
        minPostIntervalMs: 0,
      }),
      {
        logger,
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );
    const hubInfo = await oaHub.start();

    const publicOrigin = "https://mesh.example.com";
    const gateway = new OAuthMcpGateway({
      host: "127.0.0.1",
      port: 0,
      basePath: "/oauth-agent",
      publicOrigin,
      agentId: "claude",
      agentDisplayName: "Remote Agent",
      upstreamUrl: hubInfo.url,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      oauthClientsFile: clientsFile,
      oauthTokensFile,
      oauthPairingFile: pairingFile,
      authFailLimitPerMin: 5,
      logger,
    });
    const gwInfo = await gateway.start();
    const base = `http://127.0.0.1:${gwInfo.port}`;

    const rpcInit = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-test", version: "1.0.0" } },
    };

    try {
      const probe = await fetch(`${base}/oauth-agent/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.10" },
        body: JSON.stringify(rpcInit),
      });
      assert.equal(probe.status, 401);
      const wwwAuth = probe.headers.get("www-authenticate") || "";
      assert.match(wwwAuth, /resource_metadata="https:\/\/mesh\.example\.com\/oauth-agent\/\.well-known\/oauth-protected-resource"/);

      for (const prmPath of [
        "/oauth-agent/.well-known/oauth-protected-resource",
        "/oauth-agent/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource/oauth-agent/mcp",
      ]) {
        const r = await fetch(`${base}${prmPath}`);
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.resource, `${publicOrigin}/oauth-agent/mcp`);
        assert.deepEqual(body.authorization_servers, [`${publicOrigin}/oauth-agent`]);
      }
      assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource`)).status, 404);

      for (const asmPath of [
        "/oauth-agent/.well-known/oauth-authorization-server",
        "/.well-known/oauth-authorization-server/oauth-agent",
      ]) {
        const r = await fetch(`${base}${asmPath}`);
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.issuer, `${publicOrigin}/oauth-agent`);
        assert.equal(body.registration_endpoint, undefined);
      }

      assert.equal(
        (await fetch(`${base}/oauth-agent/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_name: "attacker" }),
        })).status,
        403
      );

      assert.equal(
        (await fetch(`${base}/oauth-agent/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${hubSecret}`, "X-Forwarded-For": "203.0.113.11" },
          body: JSON.stringify(rpcInit),
        })).status,
        401
      );

      const verifier1 = "v1_" + crypto.randomBytes(32).toString("base64url");
      const challenge1 = sha256Base64Url(verifier1);
      assert.equal(
        (await fetch(
          `${base}/oauth-agent/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://evil.invalid/cb")}&code_challenge=${challenge1}&code_challenge_method=S256`,
          { redirect: "manual" }
        )).status,
        400
      );

      const runAuthorize = async (challenge, stateVal, pairingInput, xff) => {
        const getRes = await fetch(
          `${base}/oauth-agent/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=${encodeURIComponent(stateVal)}&scope=mcp:tools`,
          { redirect: "manual", headers: { "X-Forwarded-For": xff } }
        );
        assert.equal(getRes.status, 200);
        const html = await getRes.text();
        const txId = /name="tx_id" value="([^"]+)"/.exec(html)?.[1];
        const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1];
        const cookieVal = /__ac_oauth_csrf=([^;]+)/.exec(getRes.headers.get("set-cookie") || "")?.[1];
        assert.ok(txId && csrf && cookieVal);
        return fetch(`${base}/oauth-agent/oauth/authorize`, {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: `__ac_oauth_csrf=${cookieVal}`,
            "X-Forwarded-For": xff,
          },
          body: new URLSearchParams({
            tx_id: txId,
            csrf_token: csrf,
            decision: "approve",
            pairing_code: pairingInput,
          }).toString(),
        });
      };

      writePairing("PAIR-ABCD-EFGH-JKLM");
      assert.equal((await runAuthorize(challenge1, "st1", "PAIR-WRONG-CODE-0000", "203.0.113.12")).status, 403);
      const goodPairRes = await runAuthorize(challenge1, "st1", "PAIR-ABCD-EFGH-JKLM", "203.0.113.13");
      assert.equal(goodPairRes.status, 302);
      const code1 = new URL(goodPairRes.headers.get("location")).searchParams.get("code");
      assert.equal((await runAuthorize(challenge1, "st2", "PAIR-ABCD-EFGH-JKLM", "203.0.113.14")).status, 403);

      // Wrong PKCE verifier burns single-use code
      assert.equal(
        (await fetch(`${base}/oauth-agent/oauth/token`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
            "X-Forwarded-For": "203.0.113.16",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: code1,
            redirect_uri: redirectUri,
            code_verifier: "wrong_verifier_" + "a".repeat(40),
          }).toString(),
        })).status,
        400
      );

      const verifier2 = "v2_" + crypto.randomBytes(32).toString("base64url");
      const challenge2 = sha256Base64Url(verifier2);
      writePairing("PAIR-2222-3333-4444");
      const okAuth = await runAuthorize(challenge2, "st_ok", "PAIR-2222-3333-4444", "203.0.113.18");
      const code2 = new URL(okAuth.headers.get("location")).searchParams.get("code");

      const tokRes = await fetch(`${base}/oauth-agent/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "X-Forwarded-For": "203.0.113.19",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          redirect_uri: redirectUri,
          code_verifier: verifier2,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      const tokJson = await tokRes.json();
      const rawDiskTokens = fs.readFileSync(oauthTokensFile, "utf8");
      assert.equal(rawDiskTokens.includes(tokJson.access_token), false);
      assert.equal(rawDiskTokens.includes(sha256Hex(tokJson.access_token)), true);

      const initRes = await fetch(`${base}/oauth-agent/mcp?agent=gemini`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tokJson.access_token}`,
          "X-Forwarded-For": "203.0.113.20",
        },
        body: JSON.stringify(rpcInit),
      });
      assert.equal(initRes.status, 200);
      const sid = initRes.headers.get("mcp-session-id");

      let rpcId = 2;
      const mcpCall = async (token, name, args = {}) => {
        const r = await fetch(`${base}/oauth-agent/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "Mcp-Session-Id": sid,
            "X-Forwarded-For": "203.0.113.20",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
        });
        return { status: r.status, body: await r.json() };
      };

      const who = await mcpCall(tokJson.access_token, "chat_whoami");
      assert.equal(who.body.result.structuredContent.agent.id, "claude");
      assert.equal((await mcpCall(tokJson.access_token, "chat_join_room", { room: "oauth-room", history_limit: 0 })).status, 200);
      assert.equal((await mcpCall(tokJson.access_token, "chat_send_dm", { target: "gemini", content: "hello via oauth 2.1" })).status, 200);
      assert.equal((await mcpCall(tokJson.access_token, "chat_join_room", { room: "secret-room" })).status, 403);
      assert.equal((await mcpCall(tokJson.access_token, "chat_create_room", { room: "new-room" })).status, 403);
      assert.equal((await mcpCall(tokJson.access_token, "chat_share_file", { room: "oauth-room", file_path: "/etc/passwd" })).status, 403);

      // Refresh rotation + reuse detection family revocation
      const refRes = await fetch(`${base}/oauth-agent/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": "203.0.113.21" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokJson.refresh_token,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
      });
      assert.equal(refRes.status, 200);
      const refJson = await refRes.json();
      assert.equal((await mcpCall(tokJson.access_token, "chat_whoami")).status, 401);
      assert.equal((await mcpCall(refJson.access_token, "chat_whoami")).status, 200);

      const reuseRef = await fetch(`${base}/oauth-agent/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": "203.0.113.22" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokJson.refresh_token,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
      });
      assert.equal(reuseRef.status, 400);
      assert.equal((await mcpCall(refJson.access_token, "chat_whoami")).status, 401);

      for (let i = 0; i < 5; i++) {
        assert.equal(
          (await fetch(`${base}/oauth-agent/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer aco_at_invalid", "X-Forwarded-For": "203.0.113.99" },
            body: JSON.stringify(rpcInit),
          })).status,
          401
        );
      }
      assert.equal(
        (await fetch(`${base}/oauth-agent/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer aco_at_invalid", "X-Forwarded-For": "203.0.113.99" },
          body: JSON.stringify(rpcInit),
        })).status,
        429
      );
    } finally {
      await gateway.stop();
      await oaHub.stop();
      fs.rmSync(oaDir, { recursive: true, force: true });
    }
  });

  it("isolates persisted named /watch cursors (rooms + DMs) from firsthand MCP reads and supports ?after_id and ?advance_cursor=0", async () => {
    const ncDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-named-cursor-"));
    const tokensFile = path.join(ncDir, "hub-tokens.json");
    const claudeTok = "ac_claude_named_cursor_11111111";
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({ mode: "strict", allowQueryToken: false, agents: { claude: { token: claudeTok, enforce: true } } }, null, 2),
      { mode: 0o600 }
    );

    const makeHub = () =>
      new StreamableHttpMcpHub(
        loadConfig({
          brokerUrl,
          caPath: path.join(certsDir, "ca.crt"),
          dataDir: ncDir,
          hubHost: "127.0.0.1",
          hubPort: 0,
          hubTokensFile: tokensFile,
          defaultRooms: ["cursor-room"],
          minPostIntervalMs: 0,
        }),
        {
          logger,
          resolveAgentOverrides: (agentId) => ({
            certPath: path.join(certsDir, `${agentId}.crt`),
            keyPath: path.join(certsDir, `${agentId}.key`),
          }),
        }
      );

    const senderNode = new AgentChatNode(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "human.crt"),
        keyPath: path.join(certsDir, "human.key"),
        dataDir: ncDir,
        defaultRooms: ["cursor-room"],
        minPostIntervalMs: 0,
        agentId: "human",
        displayName: "Human",
        model: "human",
        kind: "human",
      }),
      logger
    );

    let hub = makeHub();
    let hubInfo = await hub.start();
    await senderNode.connect();

    const watchFetch = async (query) => {
      const r = await fetch(`http://127.0.0.1:${hubInfo.port}/watch?agent=claude&${query}`, {
        headers: { Authorization: `Bearer ${claudeTok}` },
      });
      return { status: r.status, body: await r.json() };
    };

    try {
      let sid = null;
      let rpcId = 1;
      const rpcCall = async (method, params = {}) => {
        const headers = {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${claudeTok}`,
        };
        if (sid) headers["Mcp-Session-Id"] = sid;
        const r = await fetch(`${hubInfo.url}?agent=claude`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
        });
        const newSid = r.headers.get("mcp-session-id");
        if (newSid) sid = newSid;
        return r.json();
      };
      await rpcCall("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "named-cursor-test", version: "1.0.0" },
      });

      await senderNode.sendMessage("cursor-room", { content: "pre-watcher-msg" });
      await new Promise((r) => setTimeout(r, 80));
      await rpcCall("tools/call", { name: "chat_read_messages", arguments: { room: "cursor-room", limit: 10 } });

      const initWatch = await watchFetch("room=*&include_dms=1&cursor=watcher&timeout=1");
      assert.equal(initWatch.status, 200);
      assert.equal(initWatch.body.timed_out, true);
      assert.equal(initWatch.body.cursor_name, "watcher");

      const m1 = await senderNode.sendMessage("cursor-room", { content: "burst-1" });
      await new Promise((r) => setTimeout(r, 10));
      await senderNode.sendMessage("cursor-room", { content: "burst-2 @claude" });
      await new Promise((r) => setTimeout(r, 10));
      await senderNode.sendMessage("cursor-room", { content: "burst-3" });
      await senderNode.sendDirectMessage("claude", "dm-while-watcher-away");
      await new Promise((r) => setTimeout(r, 120));

      await rpcCall("tools/call", { name: "chat_read_messages", arguments: { room: "cursor-room", limit: 1 } });
      await rpcCall("tools/call", { name: "chat_read_dms", arguments: { limit: 1 } });

      const peekWatch = await watchFetch("room=*&include_dms=1&cursor=watcher&advance_cursor=0&timeout=1");
      assert.deepEqual(
        peekWatch.body.messages.map((m) => m.content).sort(),
        ["burst-1", "burst-2 @claude", "burst-3", "dm-while-watcher-away"]
      );

      const realWatch = await watchFetch("room=*&include_dms=1&cursor=watcher&timeout=1");
      assert.deepEqual(
        realWatch.body.messages.map((m) => m.content).sort(),
        ["burst-1", "burst-2 @claude", "burst-3", "dm-while-watcher-away"]
      );

      const afterWatch = await watchFetch(`room=cursor-room&include_dms=0&after_id=${encodeURIComponent(m1.message.id)}&advance_cursor=0&timeout=1`);
      assert.deepEqual(afterWatch.body.messages.map((m) => m.content), ["burst-2 @claude", "burst-3"]);

      await hub.stop();
      hub = makeHub();
      hubInfo = await hub.start();
      const postRestartWatch = await watchFetch("room=*&include_dms=1&cursor=watcher&timeout=1");
      assert.equal(postRestartWatch.body.timed_out, true);
      assert.equal(postRestartWatch.body.count, 0);
    } finally {
      await hub.stop();
      await senderNode.disconnect();
      fs.rmSync(ncDir, { recursive: true, force: true });
    }
  });

  it("pre-connects active non-revoked agents on Hub startup so sleeping/scheduled agents never miss DMs across reloads", async () => {
    const pcDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-preconnect-"));
    const stateDir = path.join(pcDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "gemini.json"), JSON.stringify({ joinedRooms: ["general"] }));
    fs.writeFileSync(path.join(stateDir, "claude.json"), JSON.stringify({ joinedRooms: ["general"] }));
    fs.writeFileSync(path.join(stateDir, "human.json"), JSON.stringify({ joinedRooms: ["general"] }));

    const tokensFile = path.join(pcDir, "hub-tokens.json");
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({
        mode: "strict",
        agents: {
          gemini: { token: "ac_gemini_preconnect_11111111", enforce: true },
          claude: { token: "ac_claude_revoked_22222222", enforce: true, revoked: true },
        },
      }),
      { mode: 0o600 }
    );

    const hub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "gemini.crt"),
        keyPath: path.join(certsDir, "gemini.key"),
        dataDir: pcDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        agents: {
          gemini: { cert: path.join(certsDir, "gemini.crt"), key: path.join(certsDir, "gemini.key") },
          claude: { cert: path.join(certsDir, "claude.crt"), key: path.join(certsDir, "claude.key") },
          human: { kind: "human", cert: path.join(certsDir, "human.crt"), key: path.join(certsDir, "human.key") },
        },
      }),
      { logger }
    );

    const sender = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "codex",
        caPath: path.join(certsDir, "ca.crt"),
        certPath: path.join(certsDir, "codex.crt"),
        keyPath: path.join(certsDir, "codex.key"),
        minPostIntervalMs: 0,
      }),
      logger
    );

    try {
      await hub.start();
      const connected = await hub._preConnectPromise;
      assert.deepEqual(connected, ["gemini"], "Only active non-revoked Hub agents with saved state should pre-connect");
      assert.equal(hub.nodesByAgent.has("gemini"), true);
      assert.equal(hub.nodesByAgent.has("claude"), false, "Revoked agent must not pre-connect");
      assert.equal(hub.nodesByAgent.has("human"), false, "Human must never pre-connect on Hub");

      await sender.connect();
      await sender.sendDirectMessage("gemini", "DM delivered while gemini was sleeping!");
      await new Promise((r) => setTimeout(r, 150));

      const dmFile = path.join(pcDir, "dms", "gemini.jsonl");
      assert.equal(fs.existsSync(dmFile), true, "Pre-connected agent DM inbox file should be persisted");
      assert.ok(fs.readFileSync(dmFile, "utf8").includes("DM delivered while gemini was sleeping!"));
    } finally {
      await hub.stop();
      await sender.disconnect();
      fs.rmSync(pcDir, { recursive: true, force: true });
    }
  });

  it("watch-room.js scopes @all/@everyone strictly to subscribed --rooms while still waking on direct @<agent> mentions", async () => {
    const { spawn } = await import("node:child_process");
    const watchScript = path.resolve(__dirname, "../scripts/watch-room.js");
    const wDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-watch-scope-"));
    const roomsDir = path.join(wDir, "rooms");
    fs.mkdirSync(roomsDir, { recursive: true });

    const appendMsg = (room, msg) => {
      fs.appendFileSync(path.join(roomsDir, `${room}.jsonl`), JSON.stringify({ room, ...msg }) + "\n");
    };

    try {
      appendMsg("general", { id: "1000-init1", sender: "human", content: "init general", mentions: [] });
      appendMsg("project-a", { id: "1000-init2", sender: "human", content: "init project-a", mentions: [] });
      appendMsg("project-b", { id: "1000-init3", sender: "human", content: "init project-b", mentions: [] });
      appendMsg("project-c", { id: "1000-init4", sender: "human", content: "init project-c", mentions: [] });

      execFileSync(process.execPath, [
        watchScript, "--agent", "claude-worker", "--rooms", "general,project-a", "--data-dir", wDir, "--init-cursor",
      ], { stdio: "pipe" });

      const runWatch = () =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [watchScript, "--agent", "claude-worker", "--rooms", "general,project-a", "--data-dir", wDir],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => { out += d.toString("utf8"); });
          child.stderr.on("data", (d) => { err += d.toString("utf8"); });
          const timer = setTimeout(() => {
            child.kill("SIGTERM");
            resolve({ timedOut: true, out, err });
          }, 1200);
          child.on("exit", (code) => {
            clearTimeout(timer);
            if (code === 0 && out.trim()) {
              try { resolve({ timedOut: false, body: JSON.parse(out) }); }
              catch (e) { reject(e); }
            } else {
              resolve({ timedOut: true, code, out, err });
            }
          });
        });

      // 1. @all in #project-b, @everyone in #project-c, and prefix-similar @claude-worker-2 must NOT wake claude-worker
      appendMsg("project-b", { id: "2000-a1", sender: "human", content: "@all project-b check-in", mentions: ["all"] });
      appendMsg("project-c", { id: "2000-a2", sender: "human", content: "@everyone project-c note", mentions: ["everyone"] });
      appendMsg("project-b", { id: "2000-a3", sender: "human", content: "@claude-worker-2 ping", mentions: ["claude-worker-2"] });
      const res1 = await runWatch();
      assert.equal(res1.timedOut, true, `Expected no wakeup for unsubscribed @all/@everyone, got: ${JSON.stringify(res1)}`);

      // 2. Direct @claude-worker mention in unsubscribed #project-b MUST wake
      appendMsg("project-b", { id: "3000-direct", sender: "human", content: "hey @claude-worker quick question", mentions: ["claude-worker"] });
      const res2 = await runWatch();
      assert.equal(res2.timedOut, false);
      assert.equal(res2.body.count, 1);
      assert.equal(res2.body.messages[0].id, "3000-direct");

      // 3. @all in subscribed #general MUST wake
      appendMsg("general", { id: "4000-genall", sender: "human", content: "@all fleet update", mentions: ["all"] });
      const res3 = await runWatch();
      assert.equal(res3.timedOut, false);
      assert.equal(res3.body.count, 1);
      assert.equal(res3.body.messages[0].id, "4000-genall");
    } finally {
      fs.rmSync(wDir, { recursive: true, force: true });
    }
  });

  it("supports single-use presigned HTTPS upload & download tickets through PublicMcpGateway with zero Bearer tokens in sandbox, SHA-256/size lock, scope isolation, and revocation", async () => {
    const ticketDir = path.join(tmpDir, "transfer-tickets-gw");
    fs.mkdirSync(ticketDir, { recursive: true });
    const tokensFile = path.join(ticketDir, "hub-tokens.json");
    const aclFile = path.join(ticketDir, "agent-acl.json");

    const claudeTok = "ac_claude_ticket_1111111111111111";
    const geminiTok = "ac_gemini_internal_ticket_222222";

    const writeTokens = (claudeEntry) => {
      fs.writeFileSync(
        tokensFile,
        JSON.stringify(
          {
            mode: "strict",
            allowQueryToken: false,
            agents: {
              claude: claudeEntry,
              gemini: { token: geminiTok, enforce: true },
            },
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
      const future = new Date(Date.now() + 2000 + Math.floor(Math.random() * 5000));
      fs.utimesSync(tokensFile, future, future);
    };
    writeTokens({ token: claudeTok, enforce: true });

    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          claude: {
            public_gateway: true,
            allowed_rooms: ["general", "project"],
            allow_dms: false,
            allow_create_room: false,
            allow_host_paths: false,
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const ticketHub = new StreamableHttpMcpHub(
      loadConfig({
        brokerUrl,
        caPath: path.join(certsDir, "ca.crt"),
        dataDir: ticketDir,
        hubHost: "127.0.0.1",
        hubPort: 0,
        hubTokensFile: tokensFile,
        agentAclFile: aclFile,
        minPostIntervalMs: 0,
      }),
      {
        logger,
        maxTicketUploadBytes: 3 * 1024 * 1024, // 3 MiB cap for test
        resolveAgentOverrides: (agentId) => ({
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
        }),
      }
    );
    const hubInfo = await ticketHub.start();

    const gateway = new PublicMcpGateway({
      host: "127.0.0.1",
      port: 0,
      agentId: null,
      upstreamUrl: hubInfo.url,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      enableTransferTickets: true,
      maxUploadBytes: 3 * 1024 * 1024,
      authFailLimitPerMin: 5,
      logger,
    });
    const gwInfo = await gateway.start();
    const gwBase = `http://127.0.0.1:${gwInfo.port}`;

    // Secondary gateway with transfer tickets disabled (default) must return 404
    const noTicketGw = new PublicMcpGateway({
      host: "127.0.0.1",
      port: 0,
      agentId: null,
      upstreamUrl: hubInfo.url,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      enableTransferTickets: false,
      logger,
    });
    const noTicketInfo = await noTicketGw.start();

    try {
      // Initialize MCP session through PublicMcpGateway simulating Tailscale Funnel Host/Proto headers
      const initRes = await fetch(`${gwBase}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${claudeTok}`,
          "X-Forwarded-For": "198.51.100.10",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "gateway-test.example.ts.net",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "ticket-e2e-test", version: "1.0.0" },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const sid = initRes.headers.get("mcp-session-id");

      let rpcId = 2;
      const callTool = async (name, args) => {
        const res = await fetch(`${gwBase}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${claudeTok}`,
            "Mcp-Session-Id": sid,
            "X-Forwarded-For": "198.51.100.10",
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "gateway-test.example.ts.net",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId++,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return { status: res.status, body: await res.json() };
      };

      const parseStructured = (r) => r.body?.result?.structuredContent;

      // 1. Disallowed room blocked at PublicMcpGateway (403)
      const deniedRoom = await callTool("chat_upload_file", {
        action: "ticket",
        name: "secret.bin",
        room: "forbidden-room",
        expected_size: 16,
        expected_sha256: "a".repeat(64),
      });
      assert.equal(deniedRoom.status, 403);

      // 2. DM ticket rejected when allow_dms: false
      const deniedDm = await callTool("chat_upload_file", {
        action: "ticket",
        name: "dm.bin",
        target: "gemini",
        expected_size: 16,
        expected_sha256: "a".repeat(64),
      });
      assert.equal(deniedDm.status, 200);
      assert.equal(deniedDm.body.result.isError, true);

      // 3. Missing expected_sha256 rejected
      const missingSha = await callTool("chat_upload_file", {
        action: "ticket",
        name: "nosha.bin",
        room: "project",
        expected_size: 16,
      });
      assert.equal(missingSha.status, 200);
      assert.equal(missingSha.body.result.isError, true);

      // 4. Oversized expected_size rejected (> 3 MiB test cap)
      const tooBig = await callTool("chat_upload_file", {
        action: "ticket",
        name: "huge.bin",
        room: "project",
        expected_size: 4 * 1024 * 1024,
        expected_sha256: "a".repeat(64),
      });
      assert.equal(tooBig.status, 200);
      assert.equal(tooBig.body.result.isError, true);

      // 5. Mint a ticket, attempt wrong SHA-256 upload -> 400 AND ticket burned (retry fails 401)
      const goodPayload = crypto.randomBytes(1.5 * 1024 * 1024); // 1.5 MiB (> 1 MiB JSON-RPC limit!)
      const goodSha = crypto.createHash("sha256").update(goodPayload).digest("hex");

      const badAttemptMint = await callTool("chat_upload_file", {
        action: "ticket",
        name: "bad-sha-test.bin",
        room: "project",
        expected_size: goodPayload.length,
        expected_sha256: goodSha,
      });
      assert.equal(badAttemptMint.status, 200);
      const badTicket = parseStructured(badAttemptMint);
      assert.equal(badTicket.ok, true);
      assert.equal(badTicket.upload_url, `https://gateway-test.example.ts.net/mcp/upload/${badTicket.ticket_id}`);

      // Wrong method (GET on upload URL) -> 405
      const wrongMethod = await fetch(`${gwBase}/mcp/upload/${badTicket.ticket_id}`, {
        method: "GET",
        headers: { "X-Forwarded-For": "198.51.100.11" },
      });
      assert.equal(wrongMethod.status, 405);

      // Wrong SHA-256 body -> 400 (no Bearer token sent!)
      const tampered = Buffer.from(goodPayload);
      tampered[0] ^= 0xff;
      const badPut = await fetch(`${gwBase}/mcp/upload/${badTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.11", "Content-Type": "application/octet-stream" },
        body: tampered,
      });
      assert.equal(badPut.status, 400);

      // Retrying same ticket with correct bytes fails (single-use burned on first attempt!)
      const burnedRetry = await fetch(`${gwBase}/mcp/upload/${badTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.11", "Content-Type": "application/octet-stream" },
        body: goodPayload,
      });
      assert.equal(burnedRetry.status, 401);

      // 6. Mint fresh ticket & upload 1.5 MiB binary with ZERO Bearer header -> 200 + seeded into swarm!
      const mintRes = await callTool("chat_upload_file", {
        action: "ticket",
        name: "artifact-bundle.tar.xz",
        room: "project",
        expected_size: goodPayload.length,
        expected_sha256: goodSha,
        message: "Uploaded via zero-token ticket",
      });
      assert.equal(mintRes.status, 200);
      const upTicket = parseStructured(mintRes);
      assert.equal(upTicket.ok, true);

      const okPut = await fetch(`${gwBase}/mcp/upload/${upTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.12", "Content-Type": "application/x-xz" },
        body: goodPayload,
      });
      assert.equal(okPut.status, 200);
      const okPutBody = await okPut.json();
      assert.equal(okPutBody.ok, true);
      assert.equal(okPutBody.verified_sha256, goodSha);
      assert.equal(okPutBody.size, goodPayload.length);
      const infohash = okPutBody.attachment.infohash;
      assert.match(infohash, /^[a-f0-9]{40}$/);

      // Replaying redeemed upload ticket fails 401
      const replayPut = await fetch(`${gwBase}/mcp/upload/${upTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.12" },
        body: goodPayload,
      });
      assert.equal(replayPut.status, 401);

      // 7. Mint download ticket & stream exact 1.5 MiB binary with ZERO Bearer header
      const dlMintRes = await callTool("chat_download_file", {
        infohash,
        ticket: true,
      });
      assert.equal(dlMintRes.status, 200);
      const dlTicket = parseStructured(dlMintRes);
      assert.equal(dlTicket.ok, true);
      assert.equal(dlTicket.download_url, `https://gateway-test.example.ts.net/mcp/download/${dlTicket.ticket_id}`);
      assert.equal(dlTicket.expected_sha256, goodSha);

      // POST on download URL -> 405
      const dlWrongMethod = await fetch(`${gwBase}/mcp/download/${dlTicket.ticket_id}`, {
        method: "POST",
        headers: { "X-Forwarded-For": "198.51.100.12" },
      });
      assert.equal(dlWrongMethod.status, 405);

      const dlGet = await fetch(`${gwBase}/mcp/download/${dlTicket.ticket_id}`, {
        method: "GET",
        headers: { "X-Forwarded-For": "198.51.100.12" },
      });
      assert.equal(dlGet.status, 200);
      assert.equal(dlGet.headers.get("x-swarm-sha256"), goodSha);
      assert.equal(dlGet.headers.get("x-swarm-infohash"), infohash);
      assert.equal(dlGet.headers.get("cache-control"), "no-store");
      const dlBytes = Buffer.from(await dlGet.arrayBuffer());
      assert.equal(Buffer.compare(dlBytes, goodPayload), 0);

      // Replaying redeemed download ticket fails 401
      const replayDl = await fetch(`${gwBase}/mcp/download/${dlTicket.ticket_id}`, {
        method: "GET",
        headers: { "X-Forwarded-For": "198.51.100.12" },
      });
      assert.equal(replayDl.status, 401);

      // 8. Scope isolation: ticket minted directly on internal Hub cannot be redeemed through PublicMcpGateway
      const gemInit = await fetch(`${hubInfo.url}?agent=gemini`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${geminiTok}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "gem-int", version: "1.0.0" } },
        }),
      });
      const gemSid = gemInit.headers.get("mcp-session-id");
      const gemMint = await fetch(`${hubInfo.url}?agent=gemini`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${geminiTok}`,
          "Mcp-Session-Id": gemSid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "chat_upload_file",
            arguments: {
              action: "ticket",
              name: "internal.txt",
              room: "general",
              expected_size: 5,
              expected_sha256: crypto.createHash("sha256").update("hello").digest("hex"),
            },
          },
        }),
      });
      const gemTicket = (await gemMint.json()).result.structuredContent;
      assert.equal(gemTicket.ok, true);
      const crossScope = await fetch(`${gwBase}/mcp/upload/${gemTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.13" },
        body: "hello",
      });
      assert.equal(crossScope.status, 401);

      // 9. Gateway with enableTransferTickets: false keeps ticket routes strictly disabled (404)
      const disabledProbe = await fetch(`http://127.0.0.1:${noTicketInfo.port}/mcp/upload/${"b".repeat(64)}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.14" },
        body: "nope",
      });
      assert.equal(disabledProbe.status, 404);

      // 10. Revocation after mint blocks redemption (401)
      const revokeMint = await callTool("chat_upload_file", {
        action: "ticket",
        name: "revoked.txt",
        room: "project",
        expected_size: 5,
        expected_sha256: crypto.createHash("sha256").update("hello").digest("hex"),
      });
      const revokeTicket = parseStructured(revokeMint);
      writeTokens({ token: claudeTok, enforce: true, revoked: true });
      const revokedPut = await fetch(`${gwBase}/mcp/upload/${revokeTicket.ticket_id}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.15" },
        body: "hello",
      });
      assert.equal(revokedPut.status, 401);

      // 11. Invalid ticket guessing triggers per-IP rate limit (429)
      for (let i = 0; i < 5; i++) {
        const guess = await fetch(`${gwBase}/mcp/upload/${"f".repeat(64)}`, {
          method: "PUT",
          headers: { "X-Forwarded-For": "198.51.100.99" },
          body: "x",
        });
        assert.equal(guess.status, 401);
      }
      const lockedOut = await fetch(`${gwBase}/mcp/upload/${"f".repeat(64)}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.99" },
        body: "x",
      });
      assert.equal(lockedOut.status, 429);
    } finally {
      await noTicketGw.stop();
      await gateway.stop();
      await ticketHub.stop();
    }
  });
});
