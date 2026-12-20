import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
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
  });
});
