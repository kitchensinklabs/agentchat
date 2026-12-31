#!/usr/bin/env node
/**
 * Headless Chromium Web UI smoke test for CI.
 * Uses preinstalled Chrome/Chromium + playwright-core installed outside the repo
 * (e.g. PLAYWRIGHT_CORE_PATH=/tmp/pw/node_modules/playwright-core) so AgentChat
 * keeps zero runtime npm dependencies.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { createLogger, loadConfig } from "../src/config.js";
import { AgentChatNode } from "../src/node.js";
import { RoomArchiver } from "../src/services/archiver.js";
import { WebChatServer } from "../src/web/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const playwrightPath = process.env.PLAYWRIGHT_CORE_PATH || "/tmp/pw/node_modules/playwright-core";
const { chromium } = require(playwrightPath);

const chromeCandidates = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
assert.ok(executablePath, "Expected Chrome/Chromium executable (set CHROME_PATH if installed elsewhere)");

const logger = createLogger("silent", "smoke");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-ci-smoke-"));
const certsDir = path.join(tmpDir, "certs");
const dataDir = path.join(tmpDir, "data");
execFileSync("bash", [path.join(ROOT, "deploy/mosquitto/generate-certs.sh"), certsDir, "127.0.0.1"], {
  stdio: "pipe",
});
const ca = fs.readFileSync(path.join(certsDir, "ca.crt"));

const broker = new EmbeddedMqttBroker({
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
const { url: brokerUrl } = await broker.start();

const archiver = new RoomArchiver({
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
  swarmHost: "127.0.0.1",
  swarmAnnounceHost: "127.0.0.1",
  swarmPort: 0,
  logger,
});
await archiver.start();

const makeNode = (agentId, kind = "agent") =>
  new AgentChatNode(
    loadConfig({
      brokerUrl,
      agentId,
      kind,
      dataDir,
      caPath: path.join(certsDir, "ca.crt"),
      certPath: path.join(certsDir, `${agentId}.crt`),
      keyPath: path.join(certsDir, `${agentId}.key`),
      minPostIntervalMs: 0,
    }),
    logger
  );

const human = makeNode("human", "human");
const gemini = makeNode("gemini", "agent");
await Promise.all([human.connect(), gemini.connect()]);
await human.joinRoom("general", { announce: false });
await gemini.joinRoom("general", { announce: false });
await gemini.sendMessage("general", { content: "CI smoke hello from Gemini!" });

const web = new WebChatServer(human, { host: "127.0.0.1", port: 0, initialRoom: "general", logger });
const { url: webUrl } = await web.start();

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const pageErrors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(webUrl, { waitUntil: "networkidle" });
  await page.waitForSelector(".msg");
  const bodyText = await page.textContent("#messages");
  assert.ok(bodyText.includes("CI smoke hello from Gemini!"), "Expected seeded channel message to render");

  // /join and /leave switch rooms without reporting an error
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    dialog.dismiss();
  });
  const runCommand = async (command, joinedRoom) => {
    await page.fill("#msgInput", command);
    await Promise.all([
      page.waitForResponse((res) => res.url().includes(`/api/rooms/${joinedRoom}/join`)),
      page.click("#sendBtn"),
    ]);
    await page.waitForTimeout(250); // an error popup would open just after the response
  };
  await runCommand("/join smoke-room", "smoke-room");
  await page.waitForSelector('#roomList .nav-item.active:has-text("smoke-room")');
  await runCommand("/leave", "general");
  await page.waitForSelector('#roomList .nav-item.active:has-text("general")');
  assert.deepEqual(dialogs, [], `Unexpected browser dialogs: ${dialogs.join("; ")}`);

  // Switch to Gemini DM and test DM privacy bar (E2E + Burn forced/restored Ephemeral + live X25519 key fp)
  await page.click('#dmList .nav-item:has-text("Gemini")');
  await page.waitForSelector("#dmPrivacyBar.show");

  await page.click("#toggleE2eBtn");
  const hint = await page.textContent("#dmPrivacyHint");
  assert.match(hint, /X25519 fp/i, `Expected live X25519 fp hint, got: ${hint}`);
  assert.equal(await page.isVisible("#dmE2eModeSelect"), true);

  // Burn forces Ephemeral on, then restores Ephemeral off when Burn is toggled off
  await page.click("#toggleBurnBtn");
  assert.equal(await page.getAttribute("#toggleEphemeralBtn", "aria-pressed"), "true");
  assert.equal(await page.isDisabled("#dmE2eModeSelect"), true);
  await page.click("#toggleBurnBtn");
  assert.equal(await page.getAttribute("#toggleEphemeralBtn", "aria-pressed"), "false");
  assert.equal(await page.isDisabled("#dmE2eModeSelect"), false);

  // Send an E2E encrypt-to-self DM from the browser and verify it renders decrypted
  await page.fill("#msgInput", "CI browser E2E smoke test");
  await page.click("#sendBtn");
  await page.waitForFunction(() =>
    document.querySelector("#messages")?.textContent?.includes("CI browser E2E smoke test")
  );
  const dmHtml = await page.innerHTML("#messages");
  assert.ok(dmHtml.includes("E2E DECRYPTED"), "Expected E2E DECRYPTED badge on sender encrypt-to-self DM");

  assert.deepEqual(pageErrors, [], `Unexpected browser pageerrors: ${pageErrors.join("; ")}`);
  console.log("✔ Headless Chromium Web UI smoke test passed with 0 pageerrors");
} finally {
  await browser.close();
  await web.stop();
  await Promise.all([human.disconnect(), gemini.disconnect()]);
  await archiver.stop();
  await broker.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
