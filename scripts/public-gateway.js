#!/usr/bin/env node
/**
 * Loopback-only hardened public MCP gateway (for reverse proxies / Tailscale Funnel).
 *
 * Listens strictly on 127.0.0.1:3857 (override with AGENTCHAT_PUBLIC_GATEWAY_PORT).
 * By default serves ONLY agents explicitly marked `"public_gateway": true` in
 * `data/agent-acl.json`, deriving identity strictly from each agent's 256-bit
 * Bearer token and enforcing per-agent room allowlists.
 * Set AGENTCHAT_PUBLIC_GATEWAY_AGENT=<id> to pin strictly to a single agent.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../src/config.js";
import { PublicMcpGateway } from "../src/mcp/public-gateway.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.resolve(process.env.AGENTCHAT_DATA_DIR || path.join(ROOT, "data"));

const port = Number(process.env.AGENTCHAT_PUBLIC_GATEWAY_PORT || 3857);
const host = process.env.AGENTCHAT_PUBLIC_GATEWAY_HOST || "127.0.0.1";
const agentId = process.env.AGENTCHAT_PUBLIC_GATEWAY_AGENT || null;
const upstreamUrl = process.env.AGENTCHAT_PUBLIC_UPSTREAM_URL || "http://127.0.0.1:3847/mcp";
const hubTokensFile = process.env.AGENTCHAT_HUB_TOKENS_FILE || path.join(DATA_DIR, "hub-tokens.json");
const agentAclFile = process.env.AGENTCHAT_AGENT_ACL_FILE || path.join(DATA_DIR, "agent-acl.json");
const logLevel = process.env.AGENTCHAT_LOG_LEVEL || "info";
const enableTransferTickets = process.env.AGENTCHAT_PUBLIC_TRANSFER_TICKETS !== "0";
const publicBaseUrl = process.env.AGENTCHAT_PUBLIC_BASE_URL || null;
const maxUploadBytes = Number(process.env.AGENTCHAT_PUBLIC_MAX_UPLOAD_BYTES || 50 * 1024 * 1024);

function resolveFallbackPublicBaseUrl() {
  let announceHost = String(process.env.SWARM_ANNOUNCE_HOST || "").trim();
  if (!announceHost) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.dev.json"), "utf8"));
      announceHost = String(cfg?.swarm?.announceHost || "").trim();
    } catch {
      // optional
    }
  }
  if (
    announceHost &&
    announceHost !== "localhost" &&
    announceHost !== "127.0.0.1" &&
    /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(announceHost)
  ) {
    return `https://${announceHost}/mcp`;
  }
  return null;
}

const fallbackPublicBaseUrl = resolveFallbackPublicBaseUrl();

const logger = createLogger(logLevel, "public-gateway");
const gateway = new PublicMcpGateway({
  host,
  port,
  agentId,
  upstreamUrl,
  hubTokensFile,
  agentAclFile,
  enableTransferTickets,
  publicBaseUrl,
  fallbackPublicBaseUrl,
  maxUploadBytes,
  logger,
});

await gateway.start();

async function shutdown(signal) {
  logger.info(`Received ${signal}; shutting down Public MCP gateway...`);
  await gateway.stop();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
