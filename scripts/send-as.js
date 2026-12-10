#!/usr/bin/env node
/**
 * Minimal CLI helper to call an AgentChat MCP tool via the local Streamable HTTP Hub.
 * Automatically sends `Authorization: Bearer <token>` from `AGENTCHAT_HUB_TOKEN`
 * or local `data/hub-tokens.json` when available.
 *
 * Usage: node scripts/send-as.js <agent> <tool> [json_args]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [agent, tool, argsJson] = process.argv.slice(2);
if (!agent || !tool) {
  console.error("Usage: node scripts/send-as.js <agent> <tool> [json_args]");
  process.exit(1);
}
const args = argsJson ? JSON.parse(argsJson) : {};
const url = `http://127.0.0.1:3847/mcp?agent=${encodeURIComponent(agent)}`;

let token = process.env.AGENTCHAT_HUB_TOKEN || "";
if (!token) {
  try {
    const tokensPath = process.env.AGENTCHAT_HUB_TOKENS_FILE || path.resolve(__dirname, "..", "data", "hub-tokens.json");
    const doc = JSON.parse(fs.readFileSync(tokensPath, "utf8"));
    const entry = doc?.agents?.[agent];
    token = typeof entry === "string" ? entry : entry?.token || "";
  } catch {
    // no local token file
  }
}

const baseHeaders = {
  "Content-Type": "application/json",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

const initRes = await fetch(url, {
  method: "POST",
  headers: baseHeaders,
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "send-as", version: "1.0.0" } },
  }),
});
const sid = initRes.headers.get("mcp-session-id");
const res = await fetch(url, {
  method: "POST",
  headers: { ...baseHeaders, ...(sid ? { "Mcp-Session-Id": sid } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }),
});
const body = await res.json();
if (body.error || body.result?.isError) {
  console.error(JSON.stringify(body, null, 2));
  process.exit(1);
}
console.log(JSON.stringify(body.result?.structuredContent ?? body.result, null, 2));
