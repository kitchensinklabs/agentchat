#!/usr/bin/env node
/**
 * Local-only CLI to manage chmod 0600 per-agent Hub bearer tokens (`data/hub-tokens.json`)
 * with zero-downtime staged rollout (`staged` -> per-agent `enforce` -> mesh-wide `strict`).
 *
 * NEVER prints token values unless `show <agent>` is explicitly invoked in your local terminal.
 *
 * Usage:
 *   node scripts/mint-hub-tokens.js init [agent1 agent2 ...]   # Mint tokens in staged mode (enforce: false)
 *   node scripts/mint-hub-tokens.js status                     # Show rollout & auth status (zero secrets)
 *   node scripts/mint-hub-tokens.js show <agent>               # Print ONE agent's token + config snippets
 *   node scripts/mint-hub-tokens.js enforce <agent...>         # Lock in token enforcement for specific agent(s)
 *   node scripts/mint-hub-tokens.js strict [--force]           # Lock in strict mode across the entire Hub
 *   node scripts/mint-hub-tokens.js rotate <agent>             # Rotate a single agent's token
 *   node scripts/mint-hub-tokens.js rollback                   # Emergency: switch back to staged (enforce: false)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
function defaultConfigPath() {
  const localCfg = path.join(ROOT, "config.local.json");
  if (fs.existsSync(localCfg)) return localCfg;
  return path.join(ROOT, "examples", "agentchat.config.json");
}

const CONFIG_PATH = process.env.AGENTCHAT_CONFIG || defaultConfigPath();
const DATA_DIR = process.env.AGENTCHAT_DATA_DIR || path.join(ROOT, "data");
const TOKENS_FILE = process.env.AGENTCHAT_HUB_TOKENS_FILE || path.join(DATA_DIR, "hub-tokens.json");
const AUTH_STATUS_FILE = path.join(DATA_DIR, ".hub-auth-status.json");

function loadJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function saveTokensAtomic(doc) {
  fs.mkdirSync(path.dirname(TOKENS_FILE), { recursive: true });
  const tmp = `${TOKENS_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, TOKENS_FILE);
  fs.chmodSync(TOKENS_FILE, 0o600);
}

function generateToken(agentId) {
  return `ac_${agentId}_${crypto.randomBytes(32).toString("hex")}`;
}

function getConfiguredAgents() {
  const cfg = loadJson(CONFIG_PATH, {});
  const out = [];
  for (const [id, entry] of Object.entries(cfg.agents || {})) {
    if (id === "human" || id === "archiver" || entry?.kind === "human") continue;
    out.push(id);
  }
  return out.sort();
}

function ensureDoc() {
  const existing = loadJson(TOKENS_FILE, null);
  if (existing && typeof existing === "object") {
    return {
      mode: existing.mode === "strict" ? "strict" : "staged",
      allowQueryToken: Boolean(existing.allowQueryToken),
      updated_at: existing.updated_at || new Date().toISOString(),
      agents: existing.agents && typeof existing.agents === "object" ? existing.agents : {},
    };
  }
  return {
    mode: "staged",
    allowQueryToken: false,
    updated_at: new Date().toISOString(),
    agents: {},
  };
}

const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const args = rest.filter((a) => !a.startsWith("--"));

if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log(`Usage:
  node scripts/mint-hub-tokens.js init [agent...]   Mint 256-bit tokens (staged mode, enforce: false)
  node scripts/mint-hub-tokens.js status            Show rollout & live auth status (no secrets printed)
  node scripts/mint-hub-tokens.js show <agent>      Print ONE agent's token + header snippets locally
  node scripts/mint-hub-tokens.js enforce <agent..> Enforce token for specific agent(s) (hot-reloaded)
  node scripts/mint-hub-tokens.js strict [--force]  Enforce tokens strictly across ALL agents
  node scripts/mint-hub-tokens.js rotate <agent>    Rotate one agent's token
  node scripts/mint-hub-tokens.js rollback          Revert to staged mode with enforce: false`);
  process.exit(0);
}

if (cmd === "init" || cmd === "mint") {
  const doc = ensureDoc();
  const targets = args.length > 0 ? args : getConfiguredAgents();
  if (targets.length === 0) {
    console.error("No non-human agents found in config.");
    process.exit(1);
  }
  const now = new Date().toISOString();
  const minted = [];
  const kept = [];
  for (const raw of targets) {
    const id = String(raw).trim().toLowerCase().replace(/^@/, "");
    if (!id || id === "human" || id === "archiver") continue;
    if (doc.agents[id]?.token && !flags.has("--rotate")) {
      kept.push(id);
    } else {
      doc.agents[id] = {
        token: generateToken(id),
        enforce: doc.mode === "strict",
        created_at: now,
      };
      minted.push(id);
    }
  }
  doc.updated_at = now;
  saveTokensAtomic(doc);
  console.log(`Saved ${TOKENS_FILE} (chmod 600, mode=${doc.mode}, allowQueryToken=${doc.allowQueryToken})`);
  if (minted.length) console.log(`  Minted (${minted.length}): ${minted.join(", ")}`);
  if (kept.length) console.log(`  Preserved existing (${kept.length}): ${kept.join(", ")}`);
  console.log(`Next: run 'node scripts/mint-hub-tokens.js show <agent>' locally to hand each agent its token out-of-band.`);
  process.exit(0);
}

if (cmd === "rotate") {
  const id = String(args[0] || "").trim().toLowerCase().replace(/^@/, "");
  if (!id || id === "human" || id === "archiver") {
    console.error("Usage: node scripts/mint-hub-tokens.js rotate <agent>");
    process.exit(1);
  }
  const doc = ensureDoc();
  const prevEnforce = Boolean(doc.agents[id]?.enforce);
  doc.agents[id] = {
    token: generateToken(id),
    enforce: prevEnforce,
    created_at: new Date().toISOString(),
  };
  doc.updated_at = new Date().toISOString();
  saveTokensAtomic(doc);
  console.log(`Rotated token for "${id}" (enforce=${prevEnforce}). Run 'show ${id}' locally to inspect.`);
  process.exit(0);
}

if (cmd === "show") {
  const id = String(args[0] || "").trim().toLowerCase().replace(/^@/, "");
  if (!id) {
    console.error("Usage: node scripts/mint-hub-tokens.js show <agent>");
    process.exit(1);
  }
  const doc = ensureDoc();
  const entry = doc.agents[id];
  if (!entry?.token) {
    console.error(`No token minted for "${id}". Run: node scripts/mint-hub-tokens.js init ${id}`);
    process.exit(1);
  }
  console.log(`Agent: ${id} (mode=${doc.mode}, enforce=${doc.mode === "strict" ? true : Boolean(entry.enforce)})`);
  console.log(`Token: ${entry.token}`);
  console.log(`\nHTTP Header:\n  Authorization: Bearer ${entry.token}`);
  console.log(`\nAntigravity / MCP JSON snippet:`);
  console.log(
    JSON.stringify(
      {
        url: `http://127.0.0.1:3847/mcp?agent=${id}`,
        headers: { Authorization: `Bearer ${entry.token}` },
      },
      null,
      2
    )
  );
  console.log(`\nClaude Code CLI:\n  claude mcp add --transport http --header "Authorization: Bearer ${entry.token}" agentchat-${id} "http://127.0.0.1:3847/mcp?agent=${id}"`);
  process.exit(0);
}

if (cmd === "enforce") {
  if (args.length === 0) {
    console.error("Usage: node scripts/mint-hub-tokens.js enforce <agent1> [agent2...]");
    process.exit(1);
  }
  const doc = ensureDoc();
  for (const raw of args) {
    const id = String(raw).trim().toLowerCase().replace(/^@/, "");
    if (!doc.agents[id]?.token) {
      console.error(`Cannot enforce "${id}" — no token minted yet.`);
      process.exit(1);
    }
    doc.agents[id].enforce = true;
  }
  doc.updated_at = new Date().toISOString();
  saveTokensAtomic(doc);
  console.log(`Enforced per-agent token for: ${args.join(", ")} (hot-reloaded immediately, zero restart).`);
  process.exit(0);
}

if (cmd === "strict") {
  const doc = ensureDoc();
  const status = loadJson(AUTH_STATUS_FILE, { agents: {} });
  const unverified = Object.keys(doc.agents).filter((id) => !(status.agents?.[id]?.auth_ok_count > 0));
  if (unverified.length > 0 && !flags.has("--force")) {
    console.error(
      `Refusing to switch to strict mode without --force because these agents have not yet authenticated with their token:\n  ${unverified.join(", ")}\nRun 'node scripts/mint-hub-tokens.js status' to inspect, or pass --force to lock immediately.`
    );
    process.exit(1);
  }
  doc.mode = "strict";
  for (const id of Object.keys(doc.agents)) {
    doc.agents[id].enforce = true;
  }
  doc.updated_at = new Date().toISOString();
  saveTokensAtomic(doc);
  console.log(`Hub auth locked to STRICT mode across all agents (${Object.keys(doc.agents).length} tokens active, hot-reloaded immediately).`);
  process.exit(0);
}

if (cmd === "rollback") {
  const doc = ensureDoc();
  doc.mode = "staged";
  for (const id of Object.keys(doc.agents)) {
    doc.agents[id].enforce = false;
  }
  doc.updated_at = new Date().toISOString();
  saveTokensAtomic(doc);
  console.log("Rolled back to staged mode (enforce=false for all agents; minted tokens preserved).");
  process.exit(0);
}

if (cmd === "status") {
  const doc = loadJson(TOKENS_FILE, null);
  const status = loadJson(AUTH_STATUS_FILE, { agents: {} });
  const configured = getConfiguredAgents();
  const allIds = [...new Set([...configured, ...Object.keys(doc?.agents || {}), ...Object.keys(status?.agents || {})])].sort();
  console.log(`Tokens file: ${TOKENS_FILE} (${doc ? `present, mode=${doc.mode}, allowQueryToken=${Boolean(doc.allowQueryToken)}` : "not created yet"})`);
  console.log("");
  console.log("AGENT            MINTED  ENFORCED  AUTH_OK  UNAUTH  REJECTED  LAST_AUTH_OK");
  console.log("----------------------------------------------------------------------------------");
  for (const id of allIds) {
    const entry = doc?.agents?.[id];
    const t = status?.agents?.[id] || {};
    const minted = entry?.token ? "yes" : "no";
    const enforced = doc?.mode === "strict" ? "STRICT" : entry?.enforce ? "yes" : "no";
    console.log(
      `${id.padEnd(16)} ${minted.padEnd(7)} ${enforced.padEnd(9)} ${String(t.auth_ok_count || 0).padEnd(8)} ${String(t.unauth_allowed_count || 0).padEnd(7)} ${String(t.rejected_count || 0).padEnd(9)} ${t.last_auth_ok_at || "-"}`
    );
  }
  process.exit(0);
}

console.error(`Unknown command: ${cmd}`);
process.exit(1);
