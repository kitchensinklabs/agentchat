import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { createLogger, loadConfig } from "../src/config.js";
import { McpServer } from "../src/mcp/server.js";
import { executeTool } from "../src/mcp/tools.js";
import { AgentChatNode } from "../src/node.js";
import { RoomArchiver } from "../src/services/archiver.js";
import { computeTotpCode, WebAuthManager } from "../src/web/auth.js";
import { encodeQrMatrix, renderQrTerminal } from "../src/web/qr.js";
import { WebChatServer } from "../src/web/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CERT_SCRIPT = path.resolve(__dirname, "../deploy/mosquitto/generate-certs.sh");
const ADD_CERT_SCRIPT = path.resolve(__dirname, "../deploy/mosquitto/add-agent-cert.sh");

describe("Out-of-band P2P Local Torrent Swarm + Human Web UI (mTLS)", () => {
  let tmpDir;
  let certsDir;
  let dataDir;
  let broker;
  let brokerUrl;
  let archiver;
  let humanNode;
  let webServer;
  let webUrl;
  let codexNode;
  let geminiNode;
  let claudeNode;

  const logger = createLogger("silent", "swarm-test");

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-swarm-test-"));
    certsDir = path.join(tmpDir, "certs");
    dataDir = path.join(tmpDir, "data");

    execFileSync("bash", [CERT_SCRIPT, certsDir, "127.0.0.1"], { stdio: "pipe" });
    const ca = fs.readFileSync(path.join(certsDir, "ca.crt"));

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

    // Archiver with always-on P2P swarm seedbox enabled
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
      enableSeedbox: true,
      swarmBindHost: "127.0.0.1",
      swarmAnnounceHost: "127.0.0.1",
      swarmPort: 0,
      logger,
    });
    await archiver.start();

    const makeNode = async (agentId, extra = {}) => {
      const node = new AgentChatNode(
        loadConfig({
          brokerUrl,
          agentId,
          caPath: path.join(certsDir, "ca.crt"),
          certPath: path.join(certsDir, `${agentId}.crt`),
          keyPath: path.join(certsDir, `${agentId}.key`),
          dataDir,
          swarmPieceSize: 16 * 1024, // 16 KiB pieces to exercise multi-piece parallel swarm transfers
          minPostIntervalMs: 0,
          ...extra,
        }),
        logger
      );
      await node.connect();
      return node;
    };

    humanNode = await makeNode("human", { kind: "human" });
    codexNode = await makeNode("codex");
    geminiNode = await makeNode("gemini");
    claudeNode = await makeNode("claude");

    webServer = new WebChatServer(humanNode, {
      host: "127.0.0.1",
      port: 0,
      httpsPort: 0,
      httpsTls: {
        cert: fs.readFileSync(path.join(certsDir, "server.crt")),
        key: fs.readFileSync(path.join(certsDir, "server.key")),
      },
      initialRoom: "general",
      logger,
    });
    const wInfo = await webServer.start();
    webUrl = wInfo.url;
    assert.ok(wInfo.httpsPort > 0, "Expected HTTPS port bound alongside HTTP");
    // Verify HTTPS endpoint serves /api/state verified against our private CA
    const httpsBody = await new Promise((resolve, reject) => {
      https
        .get(
          {
            host: "127.0.0.1",
            port: wInfo.httpsPort,
            path: "/api/state",
            ca,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          }
        )
        .on("error", reject);
    });
    assert.equal(httpsBody.whoami.agent.id, "human");

    // Verify HTTPS-only mode (port: null) does NOT bind a plaintext HTTP listener
    const httpsOnlyServer = new WebChatServer(humanNode, {
      host: "127.0.0.1",
      port: null,
      httpsPort: 0,
      httpsTls: {
        cert: fs.readFileSync(path.join(certsDir, "server.crt")),
        key: fs.readFileSync(path.join(certsDir, "server.key")),
      },
      initialRoom: "general",
      logger,
    });
    const hoInfo = await httpsOnlyServer.start();
    assert.equal(hoInfo.port, null, "Expected HTTP port to remain disabled when port: null");
    assert.equal(hoInfo.url, null);
    assert.ok(hoInfo.httpsPort > 0, "Expected HTTPS port bound in HTTPS-only mode");
    await httpsOnlyServer.stop();
  });

  after(async () => {
    await webServer?.stop();
    await codexNode?.disconnect();
    await geminiNode?.disconnect();
    await claudeNode?.disconnect();
    await humanNode?.disconnect();
    await archiver?.stop();
    await broker?.stop();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves Web UI HTML, API state, and uploads a multi-piece file into the P2P swarm for Claude to download via MCP", async () => {
    // 1. Check Web UI SPA & state snapshot
    const htmlRes = await fetch(webUrl);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("AgentChat"));

    const stateRes = await fetch(`${webUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.whoami.agent.id, "human");
    assert.equal(snap.whoami.swarm.enabled, true);

    await executeTool(claudeNode, "chat_join_room", { room: "general" });
    await executeTool(codexNode, "chat_join_room", { room: "general" });
    await executeTool(geminiNode, "chat_join_room", { room: "general" });

    // Claude listens for Human's incoming file post
    const claudeWait = executeTool(claudeNode, "chat_wait_for_messages", {
      room: "general",
      timeout_seconds: 5,
    });

    // 2. Human uploads a 200 KiB random binary blob via Web UI (13 pieces at 16 KiB each!)
    const originalBytes = crypto.randomBytes(200 * 1024);
    const expectedSha = crypto.createHash("sha256").update(originalBytes).digest("hex");

    const uploadRes = await fetch(`${webUrl}/api/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("firmware-capture.bin"),
        "X-Room": "general",
        "X-Caption": encodeURIComponent("Here is the UART/flash capture @claude"),
      },
      body: originalBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.ok, true);
    assert.equal(uploadJson.manifest.piece_count, 13);
    assert.equal(uploadJson.manifest.file_sha256, expectedSha);

    const infohash = uploadJson.manifest.infohash;

    // 3. Claude receives the MQTT message with the compact swarm attachment descriptor
    const claudeHeard = await claudeWait;
    assert.equal(claudeHeard.timed_out, false);
    assert.equal(claudeHeard.messages[0].attachments.length, 1);
    assert.equal(claudeHeard.messages[0].attachments[0].infohash, infohash);

    // 4. Claude downloads the file out-of-band via MCP chat_download_file and re-seeds
    const claudeOutPath = path.join(tmpDir, "claude-downloaded.bin");
    const dlRes = await executeTool(claudeNode, "chat_download_file", {
      infohash,
      output_path: claudeOutPath,
      reseed: true,
    });
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.piece_count, 13);
    assert.equal(dlRes.verified_sha256, expectedSha);
    assert.deepEqual(fs.readFileSync(claudeOutPath), originalBytes);

    // 5. Wait briefly for Archiver seedbox to auto-mirror and announce itself as seeder
    await new Promise((r) => setTimeout(r, 300));
    const listed = await executeTool(geminiNode, "chat_list_files", {});
    const item = listed.files.find((f) => f.infohash === infohash);
    assert.ok(item, "Swarm item should appear in chat_list_files");
    assert.ok(item.seeders.includes("human"));
    assert.ok(item.seeders.includes("claude"));
    assert.ok(item.seeders.includes("archiver"), `Expected archiver seedbox in ${item.seeders}`);
  });

  it("recovers from corrupted piece delivery via SHA-256 verification and multi-peer failover", async () => {
    const payload = crypto.randomBytes(80 * 1024); // 5 pieces at 16 KiB
    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

    // Seed from humanNode -> archiver auto-mirrors cleanly
    const seeded = await humanNode.shareBuffer(payload, {
      name: "dataset.bin",
      room: "general",
    });
    const infohash = seeded.manifest.infohash;

    // Wait for archiver seedbox to mirror all pieces
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(archiver.swarm.hasComplete(infohash), true);

    // Inject corruption into humanNode for ALL pieces of this file!
    // Codex should reject humanNode's corrupt pieces via SHA-256 and automatically fail over to archiver!
    humanNode.swarm._debugCorruptPiece = (hash) => hash === infohash;

    const codexOut = path.join(tmpDir, "codex-recovered.bin");
    const res = await executeTool(codexNode, "chat_download_file", {
      infohash,
      output_path: codexOut,
      reseed: true,
    });

    humanNode.swarm._debugCorruptPiece = null;

    assert.equal(res.ok, true);
    assert.equal(res.verified_sha256, expectedSha);
    assert.ok(
      res.corrupted_piece_retries >= 1,
      "Expected at least one corrupted piece rejection + failover retry"
    );
    assert.deepEqual(fs.readFileSync(codexOut), payload);
  });

  it("lets Claude share a local file via MCP and Human download it via the Web UI out-of-band", async () => {
    const srcPath = path.join(tmpDir, "claude-report.md");
    const reportText = "# Architecture Notes\n\n" + "Swarm transfer verified!\n".repeat(1500);
    fs.writeFileSync(srcPath, reportText, "utf8");

    const shared = await executeTool(claudeNode, "chat_share_file", {
      file_path: srcPath,
      room: "general",
      message: "Attached my full report @human",
    });
    assert.equal(shared.ok, true);
    const infohash = shared.manifest.infohash;

    // Wait briefly for swarm meta + peer announce to reach Human's Web UI node
    await new Promise((r) => setTimeout(r, 150));

    // Human clicks Download in Web UI -> pulls out-of-band from Claude over P2P swarm!
    const dlRes = await fetch(`${webUrl}/api/files/${infohash}/download`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("x-swarm-infohash"), infohash);
    const downloadedText = await dlRes.text();
    assert.equal(downloadedText, reportText);
  });

  it("streams live messages to the Web UI via SSE and sends replies from Web UI", async () => {
    const controller = new AbortController();
    const sseRes = await fetch(`${webUrl}/api/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Post from Gemini via MCP
    await executeTool(geminiNode, "chat_send_message", {
      room: "general",
      content: "Live SSE test from Gemini!",
    });

    let collected = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !collected.includes("Live SSE test from Gemini!")) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    controller.abort();

    assert.ok(collected.includes("event: message"));
    assert.ok(collected.includes("Live SSE test from Gemini!"));

    // Update nick via Web UI API
    const nickRes = await fetch(`${webUrl}/api/profile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display_name: "Alice" }),
    });
    const nickJson = await nickRes.json();
    assert.equal(nickJson.ok, true);
    assert.equal(nickJson.whoami.agent.displayName, "Alice");

    // Post back from Web UI as Human (with updated display_name)
    const postRes = await fetch(`${webUrl}/api/rooms/general/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "Loud and clear @gemini!" }),
    });
    const postJson = await postRes.json();
    assert.equal(postJson.sent, true);
    assert.equal(postJson.message.sender, "human");
    assert.equal(postJson.message.display_name, "Alice");

    // Inline pasted image (sent directly over MQTTS, not P2P swarm) -> delivered as MCP vision image block
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const inlineRes = await fetch(`${webUrl}/api/rooms/general/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "Look at this pasted screenshot",
        attachments: [
          {
            kind: "inline_image",
            name: "paste-1.png",
            mime: "image/png",
            size: 68,
            data_base64: tinyPngBase64,
          },
        ],
      }),
    });
    const inlineJson = await inlineRes.json();
    assert.equal(inlineJson.sent, true);
    await new Promise((r) => setTimeout(r, 80));

    const mcp = new McpServer(geminiNode);
    const rpcResp = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "chat_read_messages", arguments: { room: "general", limit: 5 } },
    });
    mcp.destroy();
    const imgBlock = rpcResp.result.content.find((c) => c.type === "image");
    assert.ok(imgBlock, "Expected MCP vision image content block");
    assert.equal(imgBlock.mimeType, "image/png");
    assert.equal(imgBlock.data, tinyPngBase64);
    assert.ok(!rpcResp.result.content[0].text.includes(tinyPngBase64), "Base64 should not bloat JSON text");
  });

  it("streams large uploads via disk, enforces 413 cap cleanly, and serves HTTP Range/HEAD video streams from swarm pieces", async () => {
    assert.equal(webServer.maxUploadBytes, 1024 * 1024 * 1024);

    const videoBytes = crypto.randomBytes(85 * 1024);
    const upRes = await fetch(`${webUrl}/api/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("demo — capture 🎬.mp4"),
        "X-Room": "general",
      },
      body: videoBytes,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.manifest.mime, "video/mp4");
    assert.equal(upJson.manifest.size, videoBytes.length);
    const infohash = upJson.manifest.infohash;

    const tmpUploadDir = webServer._uploadTmpDir();
    assert.deepEqual(fs.readdirSync(tmpUploadDir), []);

    const headRes = await fetch(`${webUrl}/api/files/${infohash}/download?inline=1`, {
      method: "HEAD",
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("accept-ranges"), "bytes");
    assert.equal(headRes.headers.get("content-type"), "video/mp4");
    assert.equal(headRes.headers.get("content-length"), String(videoBytes.length));
    assert.equal(headRes.headers.get("etag"), `"${infohash}"`);
    assert.ok(headRes.headers.get("content-disposition")?.includes("filename*=UTF-8''"));

    const probeRes = await fetch(`${webUrl}/api/files/${infohash}/download?inline=1`, {
      headers: { Range: "bytes=0-1" },
    });
    assert.equal(probeRes.status, 206);
    assert.equal(probeRes.headers.get("content-range"), `bytes 0-1/${videoBytes.length}`);
    assert.deepEqual(Buffer.from(await probeRes.arrayBuffer()), videoBytes.subarray(0, 2));

    const midRes = await fetch(`${webUrl}/api/files/${infohash}/download?inline=1`, {
      headers: { Range: "bytes=10000-49999" },
    });
    assert.equal(midRes.status, 206);
    assert.equal(midRes.headers.get("content-range"), `bytes 10000-49999/${videoBytes.length}`);
    assert.deepEqual(Buffer.from(await midRes.arrayBuffer()), videoBytes.subarray(10000, 50000));

    const suffixRes = await fetch(`${webUrl}/api/files/${infohash}/download?inline=1`, {
      headers: { Range: "bytes=-1234" },
    });
    assert.equal(suffixRes.status, 206);
    assert.deepEqual(Buffer.from(await suffixRes.arrayBuffer()), videoBytes.subarray(videoBytes.length - 1234));

    const badRangeRes = await fetch(`${webUrl}/api/files/${infohash}/download?inline=1`, {
      headers: { Range: `bytes=${videoBytes.length + 100}-` },
    });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get("content-range"), `bytes */${videoBytes.length}`);

    const origMax = webServer.maxUploadBytes;
    webServer.maxUploadBytes = 1024;
    try {
      const tooBigRes = await fetch(`${webUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent("too-big.mp4"),
          "X-Room": "general",
        },
        body: crypto.randomBytes(2048),
      });
      assert.equal(tooBigRes.status, 413);
      const errJson = await tooBigRes.json();
      assert.match(errJson.error, /exceeds maximum allowed size/i);
      assert.deepEqual(fs.readdirSync(tmpUploadDir), []);
    } finally {
      webServer.maxUploadBytes = origMax;
    }
  });

  it("broadcasts self-sent Web UI swarm uploads and room messages over SSE to other connected browser tabs", async () => {
    const controller = new AbortController();
    const sseRes = await fetch(`${webUrl}/api/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    const payload = crypto.randomBytes(24 * 1024);
    const upRes = await fetch(`${webUrl}/api/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "video/mp4",
        "X-File-Name": encodeURIComponent("clip.mp4"),
        "X-Room": "general",
        "X-Caption": encodeURIComponent("Sent from mobile client"),
      },
      body: payload,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    const infohash = upJson.manifest.infohash;

    let collected = "";
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !(collected.includes("event: message") && collected.includes(infohash))
    ) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    controller.abort();

    assert.ok(collected.includes("event: message"), "Expected SSE message event for self-sent swarm upload");
    assert.ok(collected.includes(infohash), "Expected swarm attachment infohash in SSE message event");
    assert.ok(collected.includes("Sent from mobile client"), "Expected upload caption in SSE message event");
  });

  it("enforces scrypt + TOTP 2FA + QR + recovery-code auth, hashed sessions, lockout, CSRF/Origin, SVG sandbox, and SSE caps on Web UI", async () => {
    const authDir = path.join(tmpDir, "web-auth-test");
    fs.mkdirSync(authDir, { recursive: true });
    const authFile = path.join(authDir, "web-auth.json");
    const sessionsFile = path.join(authDir, "web-sessions.json");
    const auditFile = path.join(authDir, "web-auth-audit.jsonl");

    const authMgr = new WebAuthManager({
      authFile,
      sessionsFile,
      auditFile,
      requireAuth: true,
      maxLoginFails: 3,
      logger,
    });
    const secureWeb = new WebChatServer(humanNode, {
      host: "127.0.0.1",
      port: 0,
      initialRoom: "general",
      authManager: authMgr,
      maxSseClients: 2,
      logger,
    });
    const sInfo = await secureWeb.start();
    const sUrl = sInfo.url;

    try {
      const unauthHtml = await fetch(`${sUrl}/`);
      assert.equal(unauthHtml.status, 200);
      assert.equal(unauthHtml.headers.get("x-content-type-options"), "nosniff");
      assert.equal(unauthHtml.headers.get("x-frame-options"), "DENY");
      assert.ok(unauthHtml.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
      const loginText = await unauthHtml.text();
      assert.ok(loginText.includes("Sign In — AgentChat"));
      assert.ok(!loginText.includes("msgInput"));
      assert.equal((await fetch(`${sUrl}/api/state`)).status, 401);

      authMgr.addOrUpdateUser("alice", "correct-horse-battery-staple");
      const totpInfo = authMgr.enableTotp("alice");
      assert.equal(totpInfo.recovery_codes.length, 8);
      const pairing = authMgr.getTotpPairing("alice");
      assert.equal(pairing.otpauth_uri, totpInfo.otpauth_uri);
      const qr = encodeQrMatrix(pairing.otpauth_uri);
      assert.ok(qr.size >= 37 && qr.modules.length === qr.size);
      assert.ok(renderQrTerminal(pairing.otpauth_uri).includes("\x1b[30;107m"));

      const noTotpRes = await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple" }),
      });
      assert.equal(noTotpRes.status, 401);
      assert.equal((await noTotpRes.json()).totp_required, true);

      const code = computeTotpCode(totpInfo.secret, Math.floor(Date.now() / 30_000));
      const loginRes = await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple", totp_code: code }),
      });
      assert.equal(loginRes.status, 200);
      const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
      assert.ok(!fs.readFileSync(sessionsFile, "utf8").includes(cookiePair.split("=")[1]));

      // Replay rejected
      const replayRes = await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple", totp_code: code }),
      });
      assert.equal(replayRes.status, 401);

      // Authenticated state
      const stateRes = await fetch(`${sUrl}/api/state`, { headers: { Cookie: cookiePair } });
      assert.equal(stateRes.status, 200);
      assert.equal((await stateRes.json()).auth.user, "alice");

      // CSRF & Origin checks
      assert.equal((await fetch(`${sUrl}/api/rooms/general/messages`, {
        method: "POST",
        headers: { Cookie: cookiePair, Origin: "https://evil.example", "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ content: "evil" }),
      })).status, 403);
      assert.equal((await fetch(`${sUrl}/api/rooms/general/messages`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ content: "evil" }),
      })).status, 403);
      assert.equal((await fetch(`${sUrl}/api/rooms/general/messages`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "no csrf" }),
      })).status, 403);
      assert.equal((await fetch(`${sUrl}/api/rooms/general/messages`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "text/plain", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ content: "bad ct" }),
      })).status, 415);

      // SVG ?inline=1 sandbox
      const svgUp = await fetch(`${sUrl}/api/files/upload`, {
        method: "POST",
        headers: { Cookie: cookiePair, "X-AgentChat-CSRF": "1", "Content-Type": "image/svg+xml", "X-File-Name": "xss.svg", "X-Room": "general" },
        body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      });
      const svgJson = await svgUp.json();
      const svgDl = await fetch(`${sUrl}/api/files/${svgJson.manifest.infohash}/download?inline=1`, { headers: { Cookie: cookiePair } });
      assert.ok(svgDl.headers.get("content-disposition")?.startsWith("attachment;"));
      assert.equal(svgDl.headers.get("content-security-policy"), "sandbox");

      // SSE cap
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      await fetch(`${sUrl}/api/events`, { headers: { Cookie: cookiePair }, signal: ac1.signal });
      await fetch(`${sUrl}/api/events`, { headers: { Cookie: cookiePair }, signal: ac2.signal });
      assert.equal((await fetch(`${sUrl}/api/events`, { headers: { Cookie: cookiePair } })).status, 503);
      ac1.abort();
      ac2.abort();

      // Recovery code one-time use + audit + logout-all
      const recCode = totpInfo.recovery_codes[0];
      const recRes = await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple", recovery_code: recCode }),
      });
      assert.equal(recRes.status, 200);
      const recCookie = (recRes.headers.get("set-cookie") || "").split(";")[0];
      assert.equal((await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple", recovery_code: recCode }),
      })).status, 401);
      const auditLines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(auditLines.find((e) => e.event === "recovery_code_used")?.remaining_recovery_codes, 7);

      await fetch(`${sUrl}/auth/logout-all`, { method: "POST", headers: { Cookie: recCookie, "X-AgentChat-CSRF": "1" } });
      assert.equal((await fetch(`${sUrl}/api/state`, { headers: { Cookie: cookiePair } })).status, 401);
      assert.equal((await fetch(`${sUrl}/api/state`, { headers: { Cookie: recCookie } })).status, 401);

      // Brute-force lockout (429)
      for (let i = 0; i < 3; i++) {
        await fetch(`${sUrl}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
          body: JSON.stringify({ username: "alice", password: "wrong-password-123" }),
        });
      }
      assert.equal((await fetch(`${sUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ username: "alice", password: "correct-horse-battery-staple" }),
      })).status, 429);
    } finally {
      await secureWeb.stop();
    }
  });

  it("binds each Web UI login to its own human mTLS identity with strict SSE & DM isolation", async () => {
    execFileSync("bash", [ADD_CERT_SCRIPT, certsDir, "alice"], { stdio: "pipe" });

    const authFile = path.join(tmpDir, "multi-human-auth.json");
    const sessionsFile = path.join(tmpDir, "multi-human-sessions.json");
    const auditFile = path.join(tmpDir, "multi-human-audit.jsonl");

    const authMgr = new WebAuthManager({
      authFile,
      sessionsFile,
      auditFile,
      requireAuth: true,
      logger,
    });
    const operatorUser = authMgr.addOrUpdateUser("operator", "operator-super-secret-pass");
    const aliceUser = authMgr.addOrUpdateUser("alice", "alice-super-secret-pass", {
      agentId: "alice",
    });
    authMgr.addOrUpdateUser("charlie", "charlie-super-secret-pass", {
      agentId: "charlie",
    });
    assert.equal(operatorUser.agent_id, "human");
    assert.equal(aliceUser.agent_id, "alice");
    assert.throws(
      () => authMgr.addOrUpdateUser("baduser", "baduser-super-secret-pass", { agentId: "archiver" }),
      /reserved/i
    );

    const spawnedNodes = [];
    const multiWeb = new WebChatServer(humanNode, {
      host: "127.0.0.1",
      port: 0,
      initialRoom: "general",
      authManager: authMgr,
      resolveNodeForAgent: async (agentId) => {
        const cPath = path.join(certsDir, `${agentId}.crt`);
        const kPath = path.join(certsDir, `${agentId}.key`);
        if (!fs.existsSync(cPath) || !fs.existsSync(kPath)) {
          const err = new Error(`Missing mTLS cert for ${agentId}`);
          err.statusCode = 503;
          throw err;
        }
        const n = new AgentChatNode(
          loadConfig({
            brokerUrl,
            agentId,
            kind: "human",
            displayName: agentId === "alice" ? "Alice" : agentId,
            caPath: path.join(certsDir, "ca.crt"),
            certPath: cPath,
            keyPath: kPath,
            dataDir,
            swarmPort: 0,
            minPostIntervalMs: 0,
          }),
          logger
        );
        await n.connect();
        spawnedNodes.push(n);
        return n;
      },
      logger,
    });
    const info = await multiWeb.start();
    const baseUrl = info.url;

    const loginAs = async (username, password) => {
      const res = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
      return { cookie, body };
    };

    const opAc = new AbortController();
    const aliceAc = new AbortController();
    try {
      const opLogin = await loginAs("operator", "operator-super-secret-pass");
      const aliceLogin = await loginAs("alice", "alice-super-secret-pass");
      const charlieLogin = await loginAs("charlie", "charlie-super-secret-pass");

      assert.equal(opLogin.body.session.agent_id, "human");
      assert.equal(aliceLogin.body.session.agent_id, "alice");

      // Missing mTLS cert fails closed with 503
      assert.equal(
        (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: charlieLogin.cookie } })).status,
        503
      );

      const opState = await (
        await fetch(`${baseUrl}/api/state`, { headers: { Cookie: opLogin.cookie } })
      ).json();
      const aliceState = await (
        await fetch(`${baseUrl}/api/state`, { headers: { Cookie: aliceLogin.cookie } })
      ).json();
      assert.equal(opState.whoami.agent.id, "human");
      assert.equal(opState.auth.agent_id, "human");
      assert.equal(aliceState.whoami.agent.id, "alice");
      assert.equal(aliceState.auth.agent_id, "alice");

      // Distinct mTLS-verified room senders
      const opPost = await (
        await fetch(`${baseUrl}/api/rooms/general/messages`, {
          method: "POST",
          headers: {
            Cookie: opLogin.cookie,
            "Content-Type": "application/json",
            "X-AgentChat-CSRF": "1",
          },
          body: JSON.stringify({ content: "Hello from operator (human)" }),
        })
      ).json();
      const alicePost = await (
        await fetch(`${baseUrl}/api/rooms/general/messages`, {
          method: "POST",
          headers: {
            Cookie: aliceLogin.cookie,
            "Content-Type": "application/json",
            "X-AgentChat-CSRF": "1",
          },
          body: JSON.stringify({ content: "Hello from Alice (alice)" }),
        })
      ).json();
      assert.equal(opPost.message.sender, "human");
      assert.equal(alicePost.message.sender, "alice");

      await new Promise((r) => setTimeout(r, 200));
      const roomMsgs = await (
        await fetch(`${baseUrl}/api/rooms/general/messages?limit=20`, {
          headers: { Cookie: opLogin.cookie },
        })
      ).json();
      const seenAliceMsg = roomMsgs.messages.find((m) => m.id === alicePost.message.id);
      assert.ok(seenAliceMsg);
      assert.equal(seenAliceMsg.sender, "alice");
      assert.equal(seenAliceMsg.verified_sender, "alice");

      // Alice has independent human helm authority
      assert.equal(
        (
          await fetch(`${baseUrl}/api/rooms/general/helm`, {
            method: "POST",
            headers: {
              Cookie: aliceLogin.cookie,
              "Content-Type": "application/json",
              "X-AgentChat-CSRF": "1",
            },
            body: JSON.stringify({ holder: "gemini", reason: "Alice delegating helm" }),
          })
        ).status,
        200
      );
      await fetch(`${baseUrl}/api/rooms/general/helm`, {
        method: "POST",
        headers: {
          Cookie: aliceLogin.cookie,
          "Content-Type": "application/json",
          "X-AgentChat-CSRF": "1",
        },
        body: JSON.stringify({ holder: null, reason: "Alice reclaiming helm" }),
      });

      // Strict SSE + DM isolation across simultaneous human logins
      const opChunks = [];
      const aliceChunks = [];
      const pumpSse = async (cookie, chunks, signal) => {
        const res = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie }, signal });
        assert.equal(res.status, 200);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              chunks.push(dec.decode(value, { stream: true }));
            }
          } catch {
            // aborted
          }
        })();
      };
      await pumpSse(opLogin.cookie, opChunks, opAc.signal);
      await pumpSse(aliceLogin.cookie, aliceChunks, aliceAc.signal);
      await new Promise((r) => setTimeout(r, 150));

      const secretForAlice = `alice-only-secret-${Date.now()}`;
      await geminiNode.sendDirectMessage("alice", secretForAlice);

      const aliceToOp = `hi-human-from-alice-${Date.now()}`;
      assert.equal(
        (
          await fetch(`${baseUrl}/api/dm/human`, {
            method: "POST",
            headers: {
              Cookie: aliceLogin.cookie,
              "Content-Type": "application/json",
              "X-AgentChat-CSRF": "1",
            },
            body: JSON.stringify({ content: aliceToOp }),
          })
        ).status,
        200
      );

      await new Promise((r) => setTimeout(r, 350));

      const aliceSseText = aliceChunks.join("");
      const opSseText = opChunks.join("");
      assert.ok(aliceSseText.includes(secretForAlice));
      assert.ok(!opSseText.includes(secretForAlice));
      assert.ok(opSseText.includes(aliceToOp));

      const aliceDms = await (
        await fetch(`${baseUrl}/api/dms`, { headers: { Cookie: aliceLogin.cookie } })
      ).json();
      const opDms = await (
        await fetch(`${baseUrl}/api/dms`, { headers: { Cookie: opLogin.cookie } })
      ).json();
      assert.ok(aliceDms.messages.some((m) => m.content === secretForAlice));
      assert.ok(!opDms.messages.some((m) => m.content === secretForAlice));
      assert.ok(opDms.messages.some((m) => m.content === aliceToOp && m.sender === "alice"));

      // setUserIdentity updates binding and invalidates prior sessions
      const switched = authMgr.setUserIdentity("alice", "human");
      assert.equal(switched.previous_agent_id, "alice");
      assert.equal(switched.agent_id, "human");
      assert.equal(
        (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: aliceLogin.cookie } })).status,
        401
      );
    } finally {
      opAc.abort();
      aliceAc.abort();
      await multiWeb.stop();
    }
    assert.equal(spawnedNodes.length, 1);
  });

  it("preserves large (>36 KiB) inline images and direct files across Web UI /api/state, /api/dms, /api/rooms/:room/messages, and sender POST /api/files/upload, and wires the continuous-zoom lightbox cleanly", async () => {
    const bigRoomImg = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64_000, 0xab)]);
    const bigDmImg = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64_000, 0xcd)]);

    const postRoomRes = await fetch(`${webUrl}/api/rooms/general/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "large inline room screenshot",
        attachments: [
          {
            kind: "inline_image",
            name: "big-room-shot.png",
            mime: "image/png",
            size: bigRoomImg.length,
            data_base64: bigRoomImg.toString("base64"),
          },
        ],
      }),
    });
    assert.equal(postRoomRes.status, 200);
    const postedRoom = await postRoomRes.json();

    const dmFileRes = await geminiNode.shareBuffer(bigDmImg, {
      name: "big-dm-image.png",
      mime: "image/png",
      target: "human",
      mode: "direct",
      e2e: true,
      message: "large direct image",
    });
    assert.equal(dmFileRes.ok, true);
    await new Promise((r) => setTimeout(r, 150));

    const roomRead = await (await fetch(`${webUrl}/api/rooms/general/messages?limit=20`)).json();
    const roomMsg = roomRead.messages.find((m) => m.id === postedRoom.message.id);
    assert.ok(roomMsg);
    assert.equal(roomMsg.attachments[0].inline_data_omitted, undefined);
    assert.equal(Buffer.from(roomMsg.attachments[0].data_base64, "base64").length, bigRoomImg.length);

    const dmsRead = await (await fetch(`${webUrl}/api/dms`)).json();
    const dmMsg = dmsRead.messages.find((m) => m.id === dmFileRes.posted.dm.id);
    assert.ok(dmMsg);
    assert.equal(dmMsg.attachments[0].inline_data_omitted, undefined);
    assert.equal(Buffer.from(dmMsg.attachments[0].data_base64, "base64").length, bigDmImg.length);

    const stateRead = await (await fetch(`${webUrl}/api/state`)).json();
    const stateDm = stateRead.dms.find((m) => m.id === dmFileRes.posted.dm.id);
    assert.ok(stateDm);
    assert.equal(Buffer.from(stateDm.attachments[0].data_base64, "base64").length, bigDmImg.length);

    const senderUploadRes = await fetch(`${webUrl}/api/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-File-Name": encodeURIComponent("mobile-direct-photo.png"),
        "X-Target": "gemini",
      },
      body: bigDmImg,
    });
    assert.equal(senderUploadRes.status, 200);
    const senderUploadJson = await senderUploadRes.json();
    assert.equal(senderUploadJson.mode, "direct");
    assert.equal(Buffer.from(senderUploadJson.posted.dm.attachments[0].data_base64, "base64").length, bigDmImg.length);

    const html = await (await fetch(`${webUrl}/`)).text();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new Function(scriptMatch[1]);
    assert.ok(html.includes("openImageLightbox("));
    assert.ok(html.includes("dataUrlToBlobUrl("));
    assert.ok(html.includes("zoomImageLightboxAt("));
    assert.ok(html.includes("chat-code-copy"));
    assert.equal(html.includes("window.open(img.src"), false);

    // Verify POST /api/rooms/general/join also preserves >36 KiB inline images
    const joinRead = await (
      await fetch(`${webUrl}/api/rooms/general/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ announce: false, history_limit: 20 }),
      })
    ).json();
    const joinMsg = (joinRead.recent_messages || []).find((m) => m.id === postedRoom.message.id);
    assert.ok(joinMsg, "Expected large inline room message in POST /api/rooms/general/join recent_messages");
    assert.equal(joinMsg.attachments[0].inline_data_omitted, undefined);
    assert.equal(Buffer.from(joinMsg.attachments[0].data_base64, "base64").length, bigRoomImg.length);

    // Verify progressive-load mode (?inline=url&defer_files=1), HTTP-cached /api/attachments/inline, and gzip
    const slimStateRes = await fetch(`${webUrl}/api/state?inline=url&defer_files=1`);
    assert.equal(slimStateRes.status, 200);
    const slimState = await slimStateRes.json();
    assert.equal(slimState.files_deferred, true);
    assert.deepEqual(slimState.files, []);
    const slimDm = slimState.dms.find((m) => m.id === dmFileRes.posted.dm.id);
    assert.ok(slimDm);
    assert.equal(slimDm.attachments[0].data_base64, undefined);
    assert.ok(String(slimDm.attachments[0].inline_url || "").startsWith("/api/attachments/inline?"));

    const lazyAttRes = await fetch(`${webUrl}${slimDm.attachments[0].inline_url}`);
    assert.equal(lazyAttRes.status, 200);
    assert.equal(lazyAttRes.headers.get("content-type"), "image/png");
    assert.ok(String(lazyAttRes.headers.get("cache-control") || "").includes("immutable"));
    const attEtag = lazyAttRes.headers.get("etag");
    assert.ok(attEtag);
    assert.equal((await lazyAttRes.arrayBuffer()).byteLength, bigDmImg.length);

    const lazy304 = await fetch(`${webUrl}${slimDm.attachments[0].inline_url}`, {
      headers: { "If-None-Match": attEtag },
    });
    assert.equal(lazy304.status, 304);

    const lazyDl = await fetch(`${webUrl}${slimDm.attachments[0].inline_url}&download=1`);
    assert.equal(lazyDl.status, 200);
    assert.ok(String(lazyDl.headers.get("content-disposition") || "").startsWith("attachment;"));
    assert.equal(lazyDl.headers.get("content-security-policy"), "sandbox");

    const slimJoin = await (
      await fetch(`${webUrl}/api/rooms/general/join?inline=url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ announce: false, history_limit: 20 }),
      })
    ).json();
    const slimRoomMsg = (slimJoin.recent_messages || []).find((m) => m.id === postedRoom.message.id);
    assert.ok(slimRoomMsg?.attachments?.[0]?.inline_url);
    assert.equal(slimRoomMsg.attachments[0].data_base64, undefined);
    const lazyRoomAtt = await fetch(`${webUrl}${slimRoomMsg.attachments[0].inline_url}`);
    assert.equal(lazyRoomAtt.status, 200);
    assert.equal((await lazyRoomAtt.arrayBuffer()).byteLength, bigRoomImg.length);
  });

  it("Web UI universal document viewer supports TXT, RTF, DOCX, CSV, JSON, Diff, Log, Code, SVG, and HTML safely", async () => {
    const html = await (await fetch(`${webUrl}/`)).text();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "Expected inline <script> in Web UI HTML");
    new vm.Script(scriptMatch[1], { filename: "index.html" });

    const escMatch = /function esc\(s\)[\s\S]*?\n    \}/.exec(scriptMatch[1]);
    const viewerStart = scriptMatch[1].indexOf("const DOC_MAX_PREVIEW_BYTES");
    const viewerEnd = scriptMatch[1].indexOf("function syncMarkdownViewMode()");
    assert.ok(escMatch && viewerStart >= 0 && viewerEnd > viewerStart);

    const sandbox = {
      TextDecoder, DataView, Uint8Array,
      DecompressionStream: globalThis.DecompressionStream,
      Response: globalThis.Response,
      Map, Set, Math, Number, String, Array, Object, JSON, RegExp, Error, Date, parseInt,
      atob: (s) => Buffer.from(s, "base64").toString("binary"),
    };
    vm.createContext(sandbox);
    vm.runInContext(`${escMatch[0]}\n${scriptMatch[1].slice(viewerStart, viewerEnd)}`, sandbox);

    assert.equal(sandbox.detectViewableAttachment("hello.txt", "text/plain")?.kind, "text");
    assert.equal(sandbox.detectViewableAttachment("notes.rtf", "application/rtf")?.kind, "rtf");
    assert.equal(sandbox.detectViewableAttachment("spec.docx", "application/octet-stream")?.kind, "docx");
    assert.equal(sandbox.detectViewableAttachment("metrics.csv", "text/csv")?.kind, "csv");
    assert.equal(sandbox.detectViewableAttachment("grid.tsv", "text/tab-separated-values")?.kind, "tsv");
    assert.equal(sandbox.detectViewableAttachment("cfg.json", "application/json")?.kind, "json");
    assert.equal(sandbox.detectViewableAttachment("stream.jsonl", "application/octet-stream")?.kind, "jsonl");
    assert.equal(sandbox.detectViewableAttachment("fix.diff", "text/plain")?.kind, "diff");
    assert.equal(sandbox.detectViewableAttachment("app.log", "text/plain")?.kind, "log");
    assert.equal(sandbox.detectViewableAttachment("icon.svg", "image/svg+xml")?.kind, "svg");
    assert.equal(sandbox.detectViewableAttachment("page.html", "text/html")?.kind, "html");
    assert.equal(sandbox.detectViewableAttachment("main.py", "application/octet-stream")?.kind, "code");
    assert.equal(sandbox.detectViewableAttachment("archive.zip", "application/zip"), null);

    const rtf = String.raw`{\rtf1\ansi\ansicpg1252\cocoartf2761{\fonttbl\f0 Helvetica;}{\colortbl;\red0\green0\blue0;\red255\green80\blue80;}\pard\b Bold \i Italic\i0\b0 \emdash \u8364? \'93Hi\'94 <script>x</script>\par\cf1 Dark\par\cf2 Red\par}`;
    const rtfOut = sandbox.renderRtfDocument(rtf);
    assert.ok(rtfOut.html.includes("<strong>Bold </strong>"));
    assert.ok(rtfOut.html.includes("<em><strong>Italic</strong></em>"));
    assert.ok(rtfOut.html.includes("\u2014") && rtfOut.html.includes("\u20AC") && rtfOut.html.includes("\u201CHi\u201D"));
    assert.equal(rtfOut.html.includes("rgb(0,0,0)"), false, "Black RTF text must inherit dark-mode foreground");
    assert.ok(rtfOut.html.includes("rgb(255,80,80)"), "Visible highlight RTF color should be preserved");
    assert.equal(rtfOut.html.includes("<script>"), false, "RTF output must escape raw HTML");
    assert.equal(rtfOut.plainText.includes("Helvetica"), false, "RTF fonttbl must be skipped");

    const csvOut = sandbox.renderDelimitedDocument('ColA,ColB\n"a, b","<img src=x onerror=1>"\n', ",");
    assert.ok(csvOut.html.includes("a, b") && csvOut.html.includes("&lt;img") && !csvOut.html.includes("<img"));

    assert.ok(!sandbox.renderJsonDocument('{"a":"<svg>"}').html.includes("<svg>"));
    assert.ok(!sandbox.renderDiffDocument("+<script>").html.includes("<script>"));
    assert.ok(!sandbox.renderLogDocument("ERROR <b>").html.includes("<b>"));
    assert.ok(!sandbox.renderCodeDocument('const s = "<b>";', "js").html.includes("<b>"));

    const xmlBytes = Buffer.from('<w:document><w:body><w:p><w:r><w:t>AgentChat DOCX</w:t></w:r></w:p></w:body></w:document>');
    const deflated = zlib.deflateRawSync(xmlBytes);
    const fname = Buffer.from("word/document.xml");
    const lfh = Buffer.alloc(30 + fname.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(deflated.length, 18);
    lfh.writeUInt32LE(xmlBytes.length, 22);
    lfh.writeUInt16LE(fname.length, 26);
    fname.copy(lfh, 30);
    const cdh = Buffer.alloc(46 + fname.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(deflated.length, 20);
    cdh.writeUInt32LE(xmlBytes.length, 24);
    cdh.writeUInt16LE(fname.length, 28);
    cdh.writeUInt32LE(0, 42);
    fname.copy(cdh, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdh.length, 12);
    eocd.writeUInt32LE(lfh.length + deflated.length, 16);
    const extracted = await sandbox.extractZipEntryUtf8(new Uint8Array(Buffer.concat([lfh, deflated, cdh, eocd])), "word/document.xml");
    assert.ok(extracted.includes("AgentChat DOCX"));
  });

  it("supports multi-way group DMs (canonical gdm:... thread, ACL isolation, reply_to auto-group, reactions, direct files, and Web UI)", async () => {
    const groupId = "gdm:claude,codex,human";

    const startRes = await (
      await fetch(`${webUrl}/api/dm/${encodeURIComponent(groupId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Kickoff 3-way group DM with @claude and @codex!" }),
      })
    ).json();
    assert.equal(startRes.sent, true);
    assert.equal(startRes.count, 2);
    assert.equal(startRes.group_id, groupId);
    assert.deepEqual(startRes.participants, ["claude", "codex", "human"]);
    const msg1Id = startRes.dm.id;

    await new Promise((r) => setTimeout(r, 150));

    const claudeInbox = await executeTool(claudeNode, "chat_read_dms", { group_id: groupId, limit: 20 });
    const codexInbox = await executeTool(codexNode, "chat_read_dms", { group_id: groupId, limit: 20 });
    const geminiInbox = await executeTool(geminiNode, "chat_read_dms", { limit: 50 });

    assert.ok(claudeInbox.messages.some((m) => m.id === msg1Id && m.group_id === groupId));
    assert.ok(codexInbox.messages.some((m) => m.id === msg1Id && m.group_id === groupId));
    assert.equal(geminiInbox.messages.some((m) => m.id === msg1Id), false, "Non-member gemini must never see group DM");

    const reply1 = await executeTool(claudeNode, "chat_send_dm", {
      targets: ["human", "codex"],
      content: "Claude checking in to the 3-way group DM!",
      reply_to: msg1Id,
    });
    assert.equal(reply1.sent, true);
    assert.equal(reply1.group_id, groupId);
    await new Promise((r) => setTimeout(r, 150));

    const reply2 = await executeTool(codexNode, "chat_send_dm", {
      reply_to: reply1.dm.id,
      content: "Codex replying via reply_to auto-group resolution!",
    });
    assert.equal(reply2.sent, true);
    assert.equal(reply2.group_id, groupId);
    await new Promise((r) => setTimeout(r, 150));

    const humanDms = await (await fetch(`${webUrl}/api/dms`)).json();
    const gMessages = humanDms.messages.filter((m) => m.group_id === groupId);
    assert.equal(gMessages.length, 3);
    assert.deepEqual(
      gMessages.map((m) => m.sender),
      ["human", "claude", "codex"]
    );

    const rxnRes = await (
      await fetch(`${webUrl}/api/dm/${encodeURIComponent(groupId)}/reactions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_id: reply2.dm.id, emoji: "🔥" }),
      })
    ).json();
    assert.equal(rxnRes.ok, true);
    assert.equal(rxnRes.group_id, groupId);
    await new Promise((r) => setTimeout(r, 150));

    const claudeAfterRxn = await executeTool(claudeNode, "chat_read_dms", { group_id: groupId, limit: 20 });
    const codexAfterRxn = await executeTool(codexNode, "chat_read_dms", { group_id: groupId, limit: 20 });
    assert.ok(claudeAfterRxn.messages.find((m) => m.id === reply2.dm.id)?.reactions?.["🔥"]?.includes("human"));
    assert.ok(codexAfterRxn.messages.find((m) => m.id === reply2.dm.id)?.reactions?.["🔥"]?.includes("human"));

    const noteBytes = Buffer.from("3-way group DM file payload\n", "utf8");
    const uploadRes = await (
      await fetch(`${webUrl}/api/files/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "X-File-Name": encodeURIComponent("group-note.txt"),
          "X-Target": encodeURIComponent(groupId),
        },
        body: noteBytes,
      })
    ).json();
    assert.equal(uploadRes.ok, true);
    assert.equal(uploadRes.mode, "direct");
    assert.equal(uploadRes.deliveries.length, 2);
    assert.equal(uploadRes.posted?.dm?.group_id, groupId);
    await new Promise((r) => setTimeout(r, 150));

    const codexFileCheck = await executeTool(codexNode, "chat_read_dms", { group_id: groupId, limit: 20 });
    assert.ok(codexFileCheck.messages.some((m) => m.attachments?.[0]?.name === "group-note.txt"));

    const html = await (await fetch(`${webUrl}/`)).text();
    assert.ok(html.includes('id="newGroupDmBtn"'));
    assert.ok(html.includes('id="groupDmToggleBtn"'));
    assert.ok(html.includes("function openGroupDmModal()"));
    assert.ok(html.includes("function dmThreadKey("));

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new vm.Script(scriptMatch[1], { filename: "index.html" });
    const partMatch = /function partitionGroupDmThreads[\s\S]*?\n    \}/.exec(scriptMatch[1]);
    assert.ok(partMatch);
    const sb = { Map, Set, Date };
    vm.createContext(sb);
    vm.runInContext(`const GROUP_DM_MAX_VISIBLE = 4; const GROUP_DM_STALE_MS = 7 * 86400 * 1000;\n${partMatch[0]}`, sb);
    const now = 2_000_000_000_000;
    const partRes = sb.partitionGroupDmThreads(
      ["gdm:a,b,h", "gdm:c,d,h", "gdm:e,f,h", "gdm:g,i,h", "gdm:j,k,h", "gdm:old,x,h", "gdm:hid,y,h"],
      {
        lastActivityByKey: new Map([
          ["gdm:a,b,h", now - 1000],
          ["gdm:c,d,h", now - 2000],
          ["gdm:e,f,h", now - 3000],
          ["gdm:g,i,h", now - 4000],
          ["gdm:j,k,h", now - 5000],
          ["gdm:old,x,h", now - 10 * 86400 * 1000],
          ["gdm:hid,y,h", now - 500],
        ]),
        unreadMap: new Map([["gdm:j,k,h", 2]]),
        draftKeys: new Set(),
        activeDm: null,
        pinnedSet: new Set(["gdm:e,f,h"]),
        hiddenSet: new Set(["gdm:hid,y,h"]),
        nowMs: now,
      }
    );
    assert.deepEqual([...partRes.primary], ["gdm:e,f,h", "gdm:j,k,h", "gdm:a,b,h", "gdm:c,d,h"]);
    assert.deepEqual([...partRes.overflow], ["gdm:hid,y,h", "gdm:g,i,h", "gdm:old,x,h"]);
  });

  it("supports paginated chat_download_file over MCP for >4 MiB files and flags saved_on mcp_host for output_path", async () => {
    const totalBytes = 4 * 1024 * 1024 + 512 * 1024 + 777;
    const bigPayload = crypto.randomBytes(totalBytes);
    const expectedSha = crypto.createHash("sha256").update(bigPayload).digest("hex");

    const seeded = await humanNode.shareBuffer(bigPayload, {
      name: "large-bundle.git.bundle",
      mime: "application/octet-stream",
      room: "general",
    });
    const infohash = seeded.manifest.infohash;
    await new Promise((r) => setTimeout(r, 200));

    const omitted = await executeTool(codexNode, "chat_download_file", { infohash });
    assert.equal(omitted.ok, true);
    assert.equal(omitted.content_omitted, true);
    assert.equal(omitted.total_size, totalBytes);
    assert.equal(omitted.verified_sha256, expectedSha);
    assert.equal(omitted.next_offset, 0);
    assert.equal(omitted.has_more, true);
    assert.equal(omitted.suggested_length, 1024 * 1024);
    assert.equal(omitted.max_chunk_bytes, 4 * 1024 * 1024);
    assert.equal(omitted.content_base64, undefined);

    const chunks = [];
    let cursor = 0;
    let pageCount = 0;
    while (true) {
      const page = await executeTool(codexNode, "chat_download_file", {
        infohash,
        offset: cursor,
        length: 1024 * 1024,
      });
      assert.equal(page.ok, true);
      assert.equal(page.paginated, true);
      assert.equal(page.encoding, "base64");
      assert.equal(page.offset, cursor);
      assert.equal(page.total_size, totalBytes);
      assert.equal(page.verified_sha256, expectedSha);
      const buf = Buffer.from(page.content_base64, "base64");
      assert.equal(buf.length, page.length);
      assert.equal(crypto.createHash("sha256").update(buf).digest("hex"), page.chunk_sha256);
      chunks.push(buf);
      pageCount++;
      if (!page.has_more) {
        assert.equal(page.next_offset, null);
        assert.equal(page.remaining_bytes, 0);
        break;
      }
      assert.equal(page.next_offset, cursor + buf.length);
      assert.equal(page.remaining_bytes, totalBytes - page.next_offset);
      cursor = page.next_offset;
    }
    assert.equal(pageCount, 5);
    const reassembled = Buffer.concat(chunks);
    assert.equal(reassembled.length, totalBytes);
    assert.equal(crypto.createHash("sha256").update(reassembled).digest("hex"), expectedSha);
    assert.deepEqual(reassembled, bigPayload);

    await assert.rejects(
      () => executeTool(codexNode, "chat_download_file", { infohash, offset: totalBytes + 1, length: 1024 }),
      /exceeds file size/
    );

    const outPath = path.join(tmpDir, "host-written-bundle.bin");
    const hostDl = await executeTool(codexNode, "chat_download_file", {
      infohash,
      output_path: outPath,
    });
    assert.equal(hostDl.ok, true);
    assert.equal(hostDl.saved_path, outPath);
    assert.equal(hostDl.saved_on, "mcp_host");
    assert.equal(hostDl.saved_host, os.hostname());
    assert.ok(String(hostDl.saved_path_note || "").includes("MCP bridge host"));
    assert.equal(fs.statSync(outPath).size, totalBytes);
  });

  it("safely auto-links http/https URLs, markdown links, #channel pills, @mentions, and distinguishes own reactions in Web UI", async () => {
    const html = await (await fetch(`${webUrl}/`)).text();
    assert.ok(html.includes(".rxn.mine"), "Expected distinct own-reaction CSS class");
    assert.ok(html.includes(".channel-mention"), "Expected clickable #channel pill CSS class");

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new vm.Script(scriptMatch[1], { filename: "index.html" });
    const sliceStart = scriptMatch[1].indexOf("function esc(");
    const sliceEnd = scriptMatch[1].indexOf("const DOC_MAX_PREVIEW_BYTES");
    const sb = { URL, Intl };
    vm.createContext(sb);
    vm.runInContext(scriptMatch[1].slice(sliceStart, sliceEnd), sb);

    const r1 = sb.renderMarkdown("- https://example.com ✅ 200");
    assert.ok(r1.includes('<a class="chat-link" href="https://example.com/" target="_blank" rel="noopener noreferrer nofollow">https://example.com</a>'));

    const r2 = sb.renderMarkdown("See (https://example.com/a_b?x=1&y=2). and https://en.wikipedia.org/wiki/Foo_(bar)!");
    assert.ok(r2.includes('(<a class="chat-link" href="https://example.com/a_b?x=1&amp;y=2" target="_blank" rel="noopener noreferrer nofollow">https://example.com/a_b?x=1&amp;y=2</a>).'));
    assert.ok(!r2.includes("<em>"));
    assert.ok(r2.includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"'));

    const r3 = sb.renderMarkdown('[site](https://example.com) [bad](javascript:alert(1)) `https://code.example.com` https://evil.example"onclick="alert(1)');
    assert.ok(r3.includes('<a class="chat-link" href="https://example.com/" target="_blank" rel="noopener noreferrer nofollow">site</a>'));
    assert.ok(!r3.includes('javascript:alert(1)"'));
    assert.ok(r3.includes("<code>https://code.example.com</code>"));
    assert.ok(!r3.includes('onclick="alert(1)"'));

    const rooms = new Set(["project-a", "general", "operations", "foo_bar"]);
    const r4 = sb.renderMarkdown(
      "Join #project-a, **#operations**, (#foo_bar). PR #1 #ff00aa `#project-a` https://example.com/#general",
      { knownRooms: rooms }
    );
    assert.ok(r4.includes('<a class="channel-mention" href="#room/project-a" data-room="project-a" title="Jump to #project-a">#project-a</a>,'));
    assert.ok(r4.includes('<strong><a class="channel-mention" href="#room/operations" data-room="operations" title="Jump to #operations">#operations</a></strong>'));
    assert.ok(r4.includes('(<a class="channel-mention" href="#room/foo_bar" data-room="foo_bar" title="Jump to #foo_bar">#foo_bar</a>).'));
    assert.ok(!r4.includes("<em>"));
    assert.ok(r4.includes("PR #1 #ff00aa"));
    assert.ok(r4.includes("<code>#project-a</code>"));
    assert.ok(r4.includes('href="https://example.com/#general"'));

    const r5 = sb.renderMarkdown("Ping @claude-worker. and **@gemini**!");
    assert.ok(r5.includes('<span class="mention" data-mention="@claude-worker" title="Click to mention @claude-worker">@claude-worker</span>.'));
    assert.ok(r5.includes('<strong><span class="mention" data-mention="@gemini" title="Click to mention @gemini">@gemini</span></strong>!'));
  });

  it("preserves recent large inline_image screenshots by default for MCP vision while still capping image count and omitting >36 KiB inline_file blobs", async () => {
    const bigPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120_000, 0x77)]);
    const bigPngB64 = bigPng.toString("base64");
    const bigFileB64 = Buffer.alloc(60_000, 0x33).toString("base64");

    const synthetic = [
      { id: "m1", attachments: [{ kind: "inline_image", name: "shot-1.png", mime: "image/png", size: bigPng.length, data_base64: bigPngB64 }] },
      { id: "m2", attachments: [{ kind: "inline_image", name: "shot-2.png", mime: "image/png", size: bigPng.length, data_base64: bigPngB64 }] },
      { id: "m3", attachments: [{ kind: "inline_image", name: "shot-3.png", mime: "image/png", size: bigPng.length, data_base64: bigPngB64 }] },
      { id: "m4", attachments: [{ kind: "inline_image", name: "shot-4.png", mime: "image/png", size: bigPng.length, data_base64: bigPngB64 }] },
      { id: "m5", attachments: [{ kind: "inline_file", name: "blob.bin", mime: "application/octet-stream", size: 60_000, data_base64: bigFileB64 }] },
    ];

    const def = geminiNode._applyInlinePayloadPolicy(synthetic, undefined);
    assert.equal(def[0].attachments[0].data_base64, undefined);
    assert.equal(def[0].attachments[0].inline_data_omitted, true);
    assert.match(def[0].attachments[0].inline_data_omitted_hint, /3 most recent screenshots/i);
    for (const idx of [1, 2, 3]) {
      assert.equal(def[idx].attachments[0].data_base64, bigPngB64);
      assert.equal(def[idx].attachments[0].inline_data_omitted, undefined);
    }
    assert.equal(def[4].attachments[0].data_base64, undefined);
    assert.equal(def[4].attachments[0].inline_data_omitted, true);

    const stripped = geminiNode._applyInlinePayloadPolicy(synthetic, true);
    for (const msg of stripped) {
      assert.equal(msg.attachments[0].data_base64, undefined);
      assert.equal(msg.attachments[0].inline_data_omitted, true);
    }

    const forced = geminiNode._applyInlinePayloadPolicy(synthetic, false);
    for (let i = 0; i < 4; i++) assert.equal(forced[i].attachments[0].data_base64, bigPngB64);
    assert.equal(forced[4].attachments[0].data_base64, bigFileB64);
  });

  it("supports Web UI E2E, encrypt-to-self, ephemeral, and burn-after-read toggles on DM messages and direct file uploads", async () => {
    const html = await (await fetch(`${webUrl}/`)).text();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new vm.Script(scriptMatch[1], { filename: "index.html" });
    assert.ok(html.includes('id="dmPrivacyBar"'));
    assert.ok(html.includes('id="toggleE2eBtn"'));
    assert.ok(html.includes('id="dmE2eModeSelect"'));
    assert.ok(html.includes('id="toggleEphemeralBtn"'));
    assert.ok(html.includes('id="toggleBurnBtn"'));
    assert.ok(html.includes('id="dmTtlSelect"'));

    const stateSnap = await (await fetch(`${webUrl}/api/state`)).json();
    assert.equal(stateSnap.e2e_peers?.gemini?.has_pubkey, true);
    assert.ok(stateSnap.e2e_peers?.gemini?.e2e_key_fp);

    // 0. Non-burn E2E DM encrypts-to-self by default so sender can read their own sent history
    const readableSecret = "readable-e2e-self-copy-12345";
    const e2eSelfRes = await fetch(`${webUrl}/api/dm/gemini`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: readableSecret,
        e2e: true,
        encrypt_to_self: true,
        ephemeral: false,
        burn_after_read: false,
      }),
    });
    assert.equal(e2eSelfRes.status, 200);
    const e2eSelfJson = await e2eSelfRes.json();
    assert.equal(e2eSelfJson.e2e, true);
    assert.equal(e2eSelfJson.dm.e2e_decrypted, true);
    assert.equal(e2eSelfJson.dm.e2e_sender_decrypted, true);
    assert.equal(e2eSelfJson.dm.content, readableSecret);
    assert.equal(e2eSelfJson.dm.e2e_envelope.ciphertext, undefined);
    assert.equal(e2eSelfJson.dm.sender_e2e_envelope.ciphertext, undefined);

    const senderDmsSnap = await (await fetch(`${webUrl}/api/dms`)).json();
    const senderSelfEntry = senderDmsSnap.messages.find((m) => m.id === e2eSelfJson.dm.id);
    assert.equal(senderSelfEntry?.e2e_decrypted, true);
    assert.equal(senderSelfEntry?.content, readableSecret);

    // 0b. Non-burn E2E DM with encrypt_to_self=false stays strictly sealed on sender side
    const sealedOnlyRes = await fetch(`${webUrl}/api/dm/gemini`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "recipient-only-no-self-copy-54321",
        e2e: true,
        encrypt_to_self: false,
        ephemeral: false,
        burn_after_read: false,
      }),
    });
    assert.equal(sealedOnlyRes.status, 200);
    const sealedOnlyJson = await sealedOnlyRes.json();
    assert.equal(sealedOnlyJson.dm.content, "");
    assert.equal(sealedOnlyJson.dm.sender_e2e_envelope, undefined);

    // 1. E2E + ephemeral + burn-after-read text DM (strictly sealed on burn)
    const secretText = "one-time-e2e-burn-code-987654";
    const sendRes = await fetch(`${webUrl}/api/dm/gemini`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: secretText,
        e2e: true,
        ephemeral: true,
        burn_after_read: true,
        ttl_seconds: 120,
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.sent, true);
    assert.equal(sendJson.e2e, true);
    assert.equal(sendJson.ephemeral, true);
    assert.equal(sendJson.burn_after_read, true);
    assert.equal(sendJson.dm.content, "");
    assert.equal(sendJson.dm.sender_e2e_envelope, undefined);
    assert.ok(sendJson.dm.e2e_envelope?.ciphertext);

    await new Promise((r) => setTimeout(r, 150));

    const firstRead = await geminiNode.readDirectMessages({ limit: 10 });
    const received = firstRead.messages.find((m) => m.id === sendJson.dm.id);
    assert.ok(received);
    assert.equal(received.e2e_decrypted, true);
    assert.equal(received.content, secretText);
    assert.equal(received.ephemeral, true);
    assert.equal(received.burn_after_read, true);

    const secondRead = await geminiNode.readDirectMessages({ limit: 10 });
    const burned = secondRead.messages.find((m) => m.id === sendJson.dm.id);
    assert.ok(!burned || burned.burned === true);
    assert.notEqual(burned?.content, secretText);

    // 2. E2E + ephemeral + burn-after-read direct file upload
    const secretFile = Buffer.from("TOP_SECRET_CONFIG=alpha-beta-gamma\n", "utf8");
    const uploadRes = await fetch(`${webUrl}/api/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-File-Name": encodeURIComponent("ephemeral-secret.env"),
        "X-Target": "gemini",
        "X-E2E": "1",
        "X-Ephemeral": "1",
        "X-Burn-After-Read": "1",
        "X-TTL-Seconds": "120",
      },
      body: secretFile,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.mode, "direct");
    assert.equal(uploadJson.posted?.e2e, true);
    assert.equal(uploadJson.posted?.ephemeral, true);
    assert.equal(uploadJson.posted?.burn_after_read, true);

    await new Promise((r) => setTimeout(r, 150));

    const fileRead = await geminiNode.readDirectMessages({ limit: 10, omit_inline_data: false });
    const receivedFile = fileRead.messages.find((m) => m.id === uploadJson.posted.dm.id);
    assert.ok(receivedFile);
    assert.equal(receivedFile.e2e_decrypted, true);
    assert.equal(receivedFile.attachments[0].name, "ephemeral-secret.env");
    assert.equal(
      Buffer.from(receivedFile.attachments[0].data_base64, "base64").toString("utf8"),
      secretFile.toString("utf8")
    );
  });

  it("renders inline video players for direct MKV files and remuxes MKV to browser-playable H.264 MP4 via /api/media/remux and ?remux=mp4", async () => {
    const html = await (await fetch(`${webUrl}/`)).text();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new vm.Script(scriptMatch[1], { filename: "index.html" });
    assert.ok(html.includes("wireVideoCompatFallback("));
    assert.ok(html.includes("openVideoLightbox("));
    assert.ok(html.includes('id="vidLightboxBar"'));
    assert.ok(html.includes("att-vid-zoom-btn"));
    assert.ok(html.includes("/api/media/remux"));
    assert.ok(html.includes("video-inline:"));

    // Generate a real tiny H.264-in-MKV clip using ffmpeg if available
    let mkvBuf = null;
    try {
      mkvBuf = execFileSync(
        "ffmpeg",
        [
          "-hide_banner", "-loglevel", "error",
          "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.5:r=10",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-f", "matroska", "pipe:1",
        ],
        { maxBuffer: 5 * 1024 * 1024 }
      );
    } catch {
      return; // Skip ffmpeg binary assertions on hosts without ffmpeg
    }
    assert.ok(mkvBuf.length > 200, "Expected non-empty synthetic MKV");

    // 1. POST /api/media/remux (lossless copy path for H.264-in-MKV)
    const remuxRes = await fetch(`${webUrl}/api/media/remux`, {
      method: "POST",
      headers: { "Content-Type": "video/x-matroska", "X-AgentChat-CSRF": "1" },
      body: mkvBuf,
    });
    assert.equal(remuxRes.status, 200);
    assert.equal(remuxRes.headers.get("content-type"), "video/mp4");
    assert.equal(remuxRes.headers.get("x-remux-mode"), "copy");
    const mp4Buf = Buffer.from(await remuxRes.arrayBuffer());
    assert.ok(mp4Buf.subarray(4, 8).toString("ascii") === "ftyp", "Expected valid MP4 ftyp box");

    // 2. POST /api/media/remux?force_h264=1 (HEVC/fallback transcode path)
    const h264Res = await fetch(`${webUrl}/api/media/remux?force_h264=1`, {
      method: "POST",
      headers: { "Content-Type": "video/x-matroska", "X-AgentChat-CSRF": "1" },
      body: mkvBuf,
    });
    assert.equal(h264Res.status, 200);
    assert.equal(h264Res.headers.get("x-remux-mode"), "h264");
    const h264Buf = Buffer.from(await h264Res.arrayBuffer());
    assert.ok(h264Buf.subarray(4, 8).toString("ascii") === "ftyp");

    // 3. Swarm MKV ?inline=1&remux=mp4 streaming endpoint
    const seeded = await geminiNode.shareBuffer(mkvBuf, {
      name: "bench-clip.mkv",
      mime: "video/x-matroska",
      room: "general",
      mode: "swarm",
    });
    const swarmRemuxRes = await fetch(
      `${webUrl}/api/files/${seeded.manifest.infohash}/download?inline=1&remux=mp4`
    );
    assert.equal(swarmRemuxRes.status, 200);
    assert.equal(swarmRemuxRes.headers.get("content-type"), "video/mp4");
    const swarmMp4 = Buffer.from(await swarmRemuxRes.arrayBuffer());
    assert.ok(swarmMp4.subarray(4, 8).toString("ascii") === "ftyp");
  });

  it("serves self-hosted customoji catalog & assets with ETag caching, traversal protection, and Shift+Tab / chained shortcode UI", async () => {
    const stateRes = await fetch(`${webUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const st = await stateRes.json();
    assert.ok(Array.isArray(st.customoji) && st.customoji.length >= 18, "Expected built-in customoji catalog");
    const codes = st.customoji.map((c) => c.code);
    for (const expected of ["allthethings", "huzzah", "partyparrot", "thisisfinedog", "lgtm", "kabosu"]) {
      assert.ok(codes.includes(expected), `Expected built-in customoji :${expected}:`);
    }

    // Verify drop-in data/customoji/ resolution past data/swarm/<agentId>
    const customDir = path.join(path.dirname(path.dirname(humanNode.swarm.storageDir)), "customoji");
    fs.mkdirSync(customDir, { recursive: true });
    const tinyPng = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex"
    );
    fs.writeFileSync(path.join(customDir, "dropintest.png"), tinyPng);
    try {
      const dropList = await (await fetch(`${webUrl}/api/customoji`)).json();
      const dropItem = dropList.items.find((c) => c.code === "dropintest");
      assert.ok(dropItem && dropItem.custom === true, "Expected drop-in customoji from data/customoji/");
      const dropAsset = await fetch(`${webUrl}/api/customoji/dropintest`);
      assert.equal(dropAsset.status, 200);
      assert.equal(dropAsset.headers.get("content-type"), "image/png");
    } finally {
      fs.rmSync(path.join(customDir, "dropintest.png"), { force: true });
    }

    const listRes = await fetch(`${webUrl}/api/customoji`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.items.length, st.customoji.length);

    const pngRes = await fetch(`${webUrl}/api/customoji/allthethings`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
    const etag = pngRes.headers.get("etag");
    assert.ok(etag, "Expected ETag header on customoji asset");
    const pngBytes = Buffer.from(await pngRes.arrayBuffer());
    assert.equal(pngBytes.subarray(0, 4).toString("hex"), "89504e47");

    const notModRes = await fetch(`${webUrl}/api/customoji/allthethings`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(notModRes.status, 304);

    const gifRes = await fetch(`${webUrl}/api/customoji/partyparrot`);
    assert.equal(gifRes.status, 200);
    assert.equal(gifRes.headers.get("content-type"), "image/gif");
    const gifBytes = Buffer.from(await gifRes.arrayBuffer());
    assert.equal(gifBytes.subarray(0, 4).toString("ascii"), "GIF8");

    // Path traversal and unknown codes fail closed with 404
    const travRes = await fetch(`${webUrl}/api/customoji/..%2Findex.html`);
    assert.equal(travRes.status, 404);
    const missingRes = await fetch(`${webUrl}/api/customoji/nonexistent_customoji`);
    assert.equal(missingRes.status, 404);

    // Verify Shift+Tab reverse completion, chained :shortcode: matching, and optional underscores in SPA
    const html = await (await fetch(`${webUrl}/`)).text();
    assert.ok(html.includes("Tab / Shift+Tab to cycle"));
    assert.ok(html.includes("compactShortcodeKey("));
    assert.ok(html.includes("renderReactionToken("));
    assert.ok(html.includes("setCustomojiCatalog("));
  });

  it("globally syncs per-human read state across tabs via /api/read-state, SSE, send auto-read, and Settings UI", async () => {
    const initMark = await fetch(`${webUrl}/api/read-state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
      body: JSON.stringify({ action: "mark_all_read" }),
    });
    assert.equal(initMark.status, 200);
    const initMarkBody = await initMark.json();
    assert.equal(initMarkBody.ok, true);
    assert.equal(Object.keys(initMarkBody.unread_rooms || {}).length, 0);
    assert.equal(Object.keys(initMarkBody.unread_dms || {}).length, 0);

    // Open an SSE listener simulating a second browser/device
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${webUrl}/api/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const readEvents = [];
    let sseBuf = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split("\n\n");
          sseBuf = frames.pop() || "";
          for (const frame of frames) {
            const evtMatch = /^event:\s*(.+)$/m.exec(frame);
            const dataMatch = /^data:\s*(.+)$/m.exec(frame);
            if (evtMatch?.[1] === "read_state" && dataMatch?.[1]) {
              readEvents.push(JSON.parse(dataMatch[1]));
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      const sentRoom = await geminiNode.sendMessage("general", { content: "sync unread check room" });
      const sentDm = await geminiNode.sendDirectMessage("human", "sync unread check dm");
      await new Promise((r) => setTimeout(r, 200));

      const rs1 = await (await fetch(`${webUrl}/api/read-state`)).json();
      assert.ok((rs1.unread_rooms?.general || 0) >= 1, `Expected general unread >= 1, got ${JSON.stringify(rs1)}`);
      assert.ok((rs1.unread_dms?.gemini || 0) >= 1, `Expected gemini DM unread >= 1, got ${JSON.stringify(rs1)}`);

      const markRoomRes = await fetch(`${webUrl}/api/read-state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ kind: "room", target: "general", last_read_id: sentRoom.message.id }),
      });
      assert.equal(markRoomRes.status, 200);
      const markRoom = await markRoomRes.json();
      assert.equal(markRoom.ok, true);
      assert.equal(markRoom.unread, 0);
      assert.equal(markRoom.last_read_id, sentRoom.message.id);

      // Monotonic guard: stale older ID cannot rewind watermark
      const staleRes = await fetch(`${webUrl}/api/read-state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ kind: "room", target: "general", last_read_id: "1000000000000-00000000" }),
      });
      const staleBody = await staleRes.json();
      assert.equal(staleBody.last_read_id, sentRoom.message.id);
      assert.equal(staleBody.unread, 0);

      // Mark all read clears remaining DM unread too and echoes source_client_id + clear_all_displays
      const markAllRes = await fetch(`${webUrl}/api/read-state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({
          action: "mark_all_read",
          client_id: "tab-primary",
          clear_all_displays: false,
        }),
      });
      assert.equal(markAllRes.status, 200);
      const markAllBody = await markAllRes.json();
      assert.equal(markAllBody.source_client_id, "tab-primary");
      assert.equal(markAllBody.clear_all_displays, false);

      await new Promise((r) => setTimeout(r, 150));
      const rs2 = await (await fetch(`${webUrl}/api/read-state`)).json();
      assert.equal(rs2.unread_rooms?.general, undefined);
      assert.equal(rs2.unread_dms?.gemini, undefined);
      assert.equal(rs2.dms?.gemini, sentDm.dm.id);

      assert.ok(
        readEvents.some((e) => e.kind === "room" && e.target === "general" && e.unread === 0),
        `Expected SSE read_state event for general, got ${JSON.stringify(readEvents)}`
      );
      assert.ok(
        readEvents.some(
          (e) =>
            e.action === "mark_all_read" &&
            e.source_client_id === "tab-primary" &&
            e.clear_all_displays === false
        ),
        `Expected SSE mark_all_read event with source_client_id, got ${JSON.stringify(readEvents)}`
      );

      const snap = await (await fetch(`${webUrl}/api/state`)).json();
      assert.ok(snap.read_state && typeof snap.read_state.rooms === "object");
      assert.equal(snap.read_state.rooms.general, sentRoom.message.id);
      assert.ok(Array.isArray(snap.group_dms), "Expected group_dms list in /api/state");
      assert.ok(
        snap.group_dms.some((g) => g.id === "gdm:claude,codex,human"),
        `Expected persisted group DM in /api/state group_dms, got ${JSON.stringify(snap.group_dms)}`
      );
      const gdmFiltered = await (
        await fetch(`${webUrl}/api/dms?group_id=${encodeURIComponent("gdm:claude,codex,human")}&limit=20`)
      ).json();
      assert.ok(
        gdmFiltered.messages.length >= 3 &&
          gdmFiltered.messages.every((m) => m.group_id === "gdm:claude,codex,human"),
        `Expected thread-scoped group DM history, got ${JSON.stringify(gdmFiltered)}`
      );

      const html = await (await fetch(`${webUrl}/`)).text();
      assert.ok(html.includes('id="settingsModal"'));
      assert.ok(html.includes('id="prefShowReadElsewhere"'));
      assert.ok(html.includes('id="prefDefaultE2eDms"'));
      assert.ok(html.includes('id="prefDefaultE2eMode"'));
      assert.ok(html.includes("canAutoMarkRead("));
      assert.ok(html.includes("markCurrentDisplayRead("));
      assert.ok(html.includes("sender-name${mentionCls}"));
    } finally {
      sseAbort.abort();
      await pumpSse;
    }
  });

  it("enforces require_e2e_dms config policy across 1:1 DMs, Group DMs, Web UI /api/state, and fails closed on keyless peers", async () => {
    const prevEnv = process.env.AGENTCHAT_REQUIRE_E2E_DMS;
    try {
      process.env.AGENTCHAT_REQUIRE_E2E_DMS = "1";
      assert.equal(loadConfig({}).requireE2eDms, true);
    } finally {
      if (prevEnv === undefined) delete process.env.AGENTCHAT_REQUIRE_E2E_DMS;
      else process.env.AGENTCHAT_REQUIRE_E2E_DMS = prevEnv;
    }
    assert.equal(loadConfig({ require_e2e_dms: true }).requireE2eDms, true);
    assert.equal(loadConfig({}).requireE2eDms, false);

    const prevPolicy = humanNode.config.requireE2eDms;
    humanNode.config.requireE2eDms = true;
    try {
      const snap = await (await fetch(`${webUrl}/api/state`)).json();
      assert.equal(snap.e2e_policy?.require_e2e_dms, true);
      assert.equal(snap.whoami?.e2e?.require_e2e_dms, true);

      // Even with e2e: false, outbound DM auto-upgrades to E2E encryption
      const forcedRes = await fetch(`${webUrl}/api/dm/gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ content: "auto-upgraded-e2e-dm", e2e: false }),
      });
      assert.equal(forcedRes.status, 200);
      const forcedBody = await forcedRes.json();
      assert.equal(forcedBody.e2e, true);
      assert.equal(forcedBody.dm?.e2e, true);
      assert.equal(forcedBody.dm?.e2e_decrypted, true);
      assert.equal(forcedBody.dm?.content, "auto-upgraded-e2e-dm");
      const rawStored = humanNode.dmMessages.find((m) => m.id === forcedBody.dm.id);
      assert.ok(rawStored && rawStored.content === "" && rawStored.e2e_envelope?.ciphertext);

      await new Promise((r) => setTimeout(r, 150));
      const gemDms = await executeTool(geminiNode, "chat_read_dms", { from: "human", limit: 10 });
      const recv = gemDms.messages.find((m) => m.id === forcedBody.dm.id);
      assert.ok(recv && recv.e2e === true && recv.e2e_decrypted === true);
      assert.equal(recv.content, "auto-upgraded-e2e-dm");

      // Group DM auto-upgrades to E2E and fails closed atomically if any recipient lacks a pubkey
      const gdmOk = await humanNode.sendDirectMessages(["claude", "codex"], "auto-e2e-group-dm", { e2e: false });
      assert.equal(gdmOk.e2e, true);
      assert.equal(gdmOk.dm?.e2e, true);

      await assert.rejects(
        () => humanNode.sendDirectMessages(["claude", "keyless_ghost"], "should-fail-closed", { e2e: false }),
        /No E2E X25519 public key found for "keyless_ghost"/
      );
    } finally {
      humanNode.config.requireE2eDms = prevPolicy;
    }

    // Verify server-synced per-human preferences (/api/prefs + SSE + /api/state) and 2-column scoped Settings UI
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${webUrl}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const prefEvents = [];
    let sseBuf = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split("\n\n");
          sseBuf = frames.pop() || "";
          for (const frame of frames) {
            const evtMatch = /^event:\s*(.+)$/m.exec(frame);
            const dataMatch = /^data:\s*(.+)$/m.exec(frame);
            if (evtMatch?.[1] === "prefs" && dataMatch?.[1]) {
              prefEvents.push(JSON.parse(dataMatch[1]));
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      const savePrefs = await fetch(`${webUrl}/api/prefs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentChat-CSRF": "1" },
        body: JSON.stringify({ hour24: true, defaultE2eDms: true, showReadElsewhere: false }),
      });
      assert.equal(savePrefs.status, 200);
      const savedBody = await savePrefs.json();
      assert.equal(savedBody.ok, true);
      assert.equal(savedBody.prefs.hour24, true);
      assert.equal(savedBody.prefs.defaultE2eDms, true);
      assert.equal(savedBody.prefs.showReadElsewhere, false);

      await new Promise((r) => setTimeout(r, 150));
      assert.ok(
        prefEvents.some((e) => e.prefs?.hour24 === true && e.prefs?.defaultE2eDms === true),
        `Expected SSE prefs broadcast, got ${JSON.stringify(prefEvents)}`
      );

      const getPrefs = await (await fetch(`${webUrl}/api/prefs`)).json();
      assert.equal(getPrefs.prefs.hour24, true);
      assert.equal(getPrefs.prefs.defaultE2eDms, true);

      const st = await (await fetch(`${webUrl}/api/state`)).json();
      assert.equal(st.prefs?.hour24, true);
      assert.equal(st.prefs?.defaultE2eDms, true);

      const html = await (await fetch(`${webUrl}/`)).text();
      assert.ok(html.includes('id="settingsScopeAccountBtn"'));
      assert.ok(html.includes('id="settingsScopeLocalBtn"'));
      assert.ok(html.includes(".gdm-modal.settings-modal { width: min(860px, 94vw);"));
      assert.ok(html.includes("grid-template-columns: repeat(2, minmax(0, 1fr))"));

      // Verify @mention completion prioritizes active 1:1 and Group DM peers before other agents
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch);
      new vm.Script(scriptMatch[1], { filename: "index.html" });
      const extractFn = (name) => {
        const start = scriptMatch[1].indexOf(`function ${name}(`);
        assert.ok(start >= 0, `Missing function ${name}`);
        let depth = 0;
        let inBody = false;
        for (let i = start; i < scriptMatch[1].length; i++) {
          const ch = scriptMatch[1][i];
          if (ch === "{") {
            depth++;
            inBody = true;
          } else if (ch === "}") {
            depth--;
            if (inBody && depth === 0) return scriptMatch[1].slice(start, i + 1);
          }
        }
        throw new Error(`Unterminated function ${name}`);
      };
      const mentionSandbox = {
        EMOJI_SHORTCODES: {},
        compactShortcodeKey: (s) => s,
        state: {
          mode: "dm",
          activeRoom: "general",
          activeDm: "gdm:alpha-two,beta,human",
          whoami: { agent: { id: "human" } },
          roomStatus: new Map(),
          onlineAgents: new Map([
            ["alpha", { agent: "alpha", display_name: "Alpha", status: "online" }],
            ["alpha-one", { agent: "alpha-one", display_name: "Alpha One", status: "online" }],
            ["alpha-two", { agent: "alpha-two", display_name: "Alpha Two", status: "online" }],
            ["beta", { agent: "beta", display_name: "Beta", status: "online" }],
            ["beta-helper", { agent: "beta-helper", display_name: "Beta Helper", status: "online" }],
            ["gamma", { agent: "gamma", display_name: "Gamma", status: "online" }],
            ["human", { agent: "human", display_name: "Human", status: "online" }],
          ]),
          configuredAgents: ["alpha", "beta", "gamma"],
          customoji: new Map(),
          customojiCompact: new Map(),
          rooms: [],
          messagesByRoom: new Map(),
        },
      };
      vm.runInNewContext(
        [
          extractFn("isGroupDmTarget"),
          extractFn("parseGroupDmMembers"),
          extractFn("getMentionCandidates"),
          extractFn("getChannelCandidates"),
          extractFn("matchMentionCandidates"),
        ].join("\n"),
        mentionSandbox
      );

      // Group DM: @alpha puts alpha-two (DM member) first before alpha & alpha-one
      const gdmAlpha = mentionSandbox.matchMentionCandidates("alpha", "@");
      assert.equal(gdmAlpha[0].id, "alpha-two");
      assert.equal(gdmAlpha[1].id, "alpha");

      // Group DM: empty @ puts both DM peers (alpha-two, beta) first, not self (human)
      const gdmEmpty = mentionSandbox.matchMentionCandidates("", "@");
      assert.deepEqual(
        Array.from(gdmEmpty.slice(0, 2), (m) => m.id),
        ["alpha-two", "beta"]
      );

      // Group DM: substring query matching a DM peer still ranks the DM peer first
      const gdmSub = mentionSandbox.matchMentionCandidates("two", "@");
      assert.equal(gdmSub[0].id, "alpha-two");

      // Group DM: non-member query still completes normally
      const gdmGamma = mentionSandbox.matchMentionCandidates("gam", "@");
      assert.equal(gdmGamma[0].id, "gamma");

      // 1:1 DM (even with offline peer): peer ranks first
      mentionSandbox.state.activeDm = "alpha-offline";
      const dmOffline = mentionSandbox.matchMentionCandidates("alpha", "@");
      assert.equal(dmOffline[0].id, "alpha-offline");
    } finally {
      sseAbort.abort();
      await pumpSse;
    }
  });

  it("paginates older 1:1 and Group DMs from persisted disk history past localBufferLimit and serves older inline attachments", async () => {
    const dmLogPath = humanNode._dmLogPath();
    assert.ok(dmLogPath, "Expected humanNode to have a persisted DM log path");

    // Seed 5 historical 1:1 DMs + 3 Group DMs directly into human.jsonl with oldest IDs that are NOT in memory
    const bigPng = Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      Buffer.alloc(6000, 0x42),
    ]);
    const histDirect = [];
    for (let i = 1; i <= 5; i++) {
      const id = `100000000000${i}-histdm0${i}`;
      histDirect.push({
        id,
        dm: true,
        sender: i % 2 === 0 ? "human" : "claude",
        target: i % 2 === 0 ? "claude" : "human",
        display_name: i % 2 === 0 ? "Human" : "Claude",
        content: `historical-direct-dm-${i} 🎉`,
        attachments:
          i === 1
            ? [
                {
                  kind: "inline_image",
                  name: "ancient-dm.png",
                  mime: "image/png",
                  size: bigPng.length,
                  data_base64: bigPng.toString("base64"),
                },
              ]
            : [],
        ts: new Date(1000000000000 + i * 1000).toISOString(),
      });
    }
    const histGroupId = "gdm:claude,codex,human";
    const histGroup = [];
    for (let i = 1; i <= 3; i++) {
      const id = `100000000001${i}-histgd0${i}`;
      histGroup.push({
        id,
        dm: true,
        group_id: histGroupId,
        participants: ["claude", "codex", "human"],
        sender: "codex",
        target: histGroupId,
        display_name: "Codex",
        content: `historical-group-dm-${i}`,
        attachments: [],
        ts: new Date(1000000000010 + i * 1000).toISOString(),
      });
    }
    fs.mkdirSync(path.dirname(dmLogPath), { recursive: true });
    fs.appendFileSync(
      dmLogPath,
      [...histDirect, ...histGroup].map((m) => JSON.stringify(m)).join("\n") + "\n",
      "utf8"
    );

    // Page 1: direct_only=1 returns only 1:1 DMs (not group DMs) with has_more=true
    const p1 = await (
      await fetch(`${webUrl}/api/dms?from=claude&direct_only=1&limit=2&before_id=1000000000006-zzzzzzzz&inline=url`)
    ).json();
    assert.equal(p1.count, 2);
    assert.equal(p1.has_more, true);
    assert.deepEqual(
      p1.messages.map((m) => m.id),
      [histDirect[3].id, histDirect[4].id]
    );
    assert.ok(p1.messages.every((m) => !m.group_id));

    // Page 2: walk further back with before_id
    const p2 = await (
      await fetch(
        `${webUrl}/api/dms?from=claude&direct_only=1&limit=2&before_id=${encodeURIComponent(p1.messages[0].id)}&inline=url`
      )
    ).json();
    assert.equal(p2.count, 2);
    assert.equal(p2.has_more, true);
    assert.deepEqual(
      p2.messages.map((m) => m.id),
      [histDirect[1].id, histDirect[2].id]
    );

    // Page 3: oldest message reached -> has_more=false, inline image externalized to URL and servable from disk
    const p3 = await (
      await fetch(
        `${webUrl}/api/dms?from=claude&direct_only=1&limit=2&before_id=${encodeURIComponent(p2.messages[0].id)}&inline=url`
      )
    ).json();
    assert.equal(p3.count, 1);
    assert.equal(p3.has_more, false);
    assert.equal(p3.messages[0].id, histDirect[0].id);
    assert.equal(p3.messages[0].content, "historical-direct-dm-1 🎉");
    const attUrl = p3.messages[0].attachments?.[0]?.inline_url;
    assert.ok(attUrl && attUrl.includes("/api/attachments/inline?"), `Expected inline URL, got ${attUrl}`);

    const imgRes = await fetch(`${webUrl}${attUrl}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), bigPng);

    // Group DM pagination with before_id
    const g1 = await (
      await fetch(`${webUrl}/api/dms?group_id=${encodeURIComponent(histGroupId)}&limit=2&before_id=1000000000019-zzzzzzzz&inline=url`)
    ).json();
    assert.equal(g1.count, 2);
    assert.equal(g1.has_more, true);
    assert.deepEqual(
      g1.messages.map((m) => m.id),
      [histGroup[1].id, histGroup[2].id]
    );

    const g2 = await (
      await fetch(
        `${webUrl}/api/dms?group_id=${encodeURIComponent(histGroupId)}&limit=2&before_id=${encodeURIComponent(g1.messages[0].id)}&inline=url`
      )
    ).json();
    assert.equal(g2.count, 1);
    assert.equal(g2.has_more, false);
    assert.equal(g2.messages[0].id, histGroup[0].id);

    // Verify Web UI hooks for DM pagination, mobile topbar wrap/scroll guard & customoji in topics
    const html = await (await fetch(`${webUrl}/`)).text();
    assert.ok(html.includes("dmPagination: new Map()"));
    assert.ok(html.includes("async function loadOlderDmMessages("));
    assert.ok(html.includes("Beginning of DM with @"));
    assert.ok(html.includes("padding: 8px 12px; gap: 6px 8px; flex-wrap: wrap;"));
    assert.ok(html.includes("touch-action: pan-x;"));
    assert.ok(html.includes(".room-topic .customoji {"));
    assert.ok(html.includes("topicEl.innerHTML = renderTopicHtml(topicText);"));
    assert.ok(html.includes("topicEl.dataset.rawTopic = topicText;"));

    // Verify renderTopicHtml renders customoji <img> + standard emoji shortcodes while escaping HTML
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "Expected inline script in index.html");
    const helperStart = scriptMatch[1].indexOf("function esc(");
    const topicFnStart = scriptMatch[1].indexOf("function renderTopicHtml(");
    const topicFnEnd = scriptMatch[1].indexOf("const EMOJI_GRAPHEME_RE");
    const emojiStart = scriptMatch[1].indexOf("const EMOJI_SHORTCODES =");
    assert.ok(helperStart >= 0 && emojiStart >= 0 && topicFnStart > emojiStart && topicFnEnd > topicFnStart);
    const escSnippet = scriptMatch[1].slice(helperStart, scriptMatch[1].indexOf("\n    function ", helperStart + 1));
    const emojiAndTopicSnippet = scriptMatch[1].slice(emojiStart, topicFnEnd);
    const vm = await import("node:vm");
    const topicCtx = {
      state: { customoji: new Map(), customojiCompact: new Map() },
    };
    vm.runInNewContext(`${escSnippet}\n${emojiAndTopicSnippet}`, topicCtx);
    topicCtx.setCustomojiCatalog([
      { code: "partyparrot", url: "/api/customoji/partyparrot", mime: "image/gif", animated: true, custom: false },
    ]);
    const renderedTopic = topicCtx.renderTopicHtml("<b>Ops</b> :partyparrot: :rocket: :unknown_code:");
    assert.ok(renderedTopic.includes("&lt;b&gt;Ops&lt;/b&gt;"), `Expected escaped HTML, got ${renderedTopic}`);
    assert.ok(
      renderedTopic.includes('<img class="customoji" src="/api/customoji/partyparrot" alt=":partyparrot:"'),
      `Expected customoji img tag, got ${renderedTopic}`
    );
    assert.ok(renderedTopic.includes("🚀"), `Expected expanded standard shortcode, got ${renderedTopic}`);
    assert.ok(renderedTopic.includes(":unknown_code:"), `Expected unknown shortcode preserved, got ${renderedTopic}`);
  });
});
