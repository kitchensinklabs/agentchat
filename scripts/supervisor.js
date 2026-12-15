#!/usr/bin/env node
/**
 * Zero-dependency process supervisor for AgentChat with:
 *  - Clean startup ordering (waits for MQTTS :8883 before launching archiver/hub/web)
 *  - Automatic per-service crash recovery
 *  - Syntax-checked auto-reload (--auto-reload / AGENTCHAT_AUTO_RELOAD=1) with
 *    targeted service restarts so editing hub/web never drops MQTTS connections
 *  - File-based reload trigger (data/.reload) for zero-privilege reloads
 *  - SIGHUP reload support (`systemctl --user reload agentchat`)
 *  - Live status snapshot written to data/.supervisor-status.json
 *
 * Usage:
 *   node scripts/supervisor.js [--host <hostname>] [--config <path>] [--auto-reload] [--with-http]
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CERTS = path.join(ROOT, "deploy", "mosquitto", "certs");
const DATA_DIR = path.join(ROOT, "data");
const RELOAD_FILE = path.join(DATA_DIR, ".reload");
const STATUS_FILE = path.join(DATA_DIR, ".supervisor-status.json");
const BIN = path.join(ROOT, "bin", "agentchat.js");

function defaultConfigFile() {
  const localCfg = path.join(ROOT, "config.local.json");
  if (fs.existsSync(localCfg)) return localCfg;
  return path.join(ROOT, "examples", "agentchat.config.json");
}

function parseArgs(argv) {
  const opts = {
    announceHost: process.env.AGENTCHAT_HOST || process.env.SWARM_ANNOUNCE_HOST || "localhost",
    hubHost: process.env.AGENTCHAT_HUB_HOST || null,
    webHost: process.env.AGENTCHAT_WEB_HOST || null,
    configFile: process.env.AGENTCHAT_CONFIG || defaultConfigFile(),
    enableHttp: false,
    httpPort: 3848,
    httpsPort: 3849,
    enablePublicGateway: ["1", "true", "yes"].includes(
      String(process.env.AGENTCHAT_PUBLIC_GATEWAY || "").toLowerCase()
    ),
    autoReload: ["1", "true", "yes"].includes(String(process.env.AGENTCHAT_AUTO_RELOAD || "").toLowerCase()),
    debounceMs: Number(process.env.AGENTCHAT_RELOAD_DEBOUNCE_MS || 1500),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--with-http") opts.enableHttp = true;
    else if (a === "--http-port") { opts.enableHttp = true; opts.httpPort = Number(argv[++i]); }
    else if (a === "--https-port") opts.httpsPort = Number(argv[++i]);
    else if (a === "--host") opts.announceHost = argv[++i];
    else if (a === "--hub-host") opts.hubHost = argv[++i];
    else if (a === "--web-host") opts.webHost = argv[++i];
    else if (a === "--config") opts.configFile = path.resolve(argv[++i]);
    else if (a === "--public-gateway") opts.enablePublicGateway = true;
    else if (a === "--no-public-gateway") opts.enablePublicGateway = false;
    else if (a === "--auto-reload" || a === "--watch") opts.autoReload = true;
    else if (a === "--no-auto-reload") opts.autoReload = false;
    else if (a === "--debounce-ms") opts.debounceMs = Number(argv[++i]);
  }
  return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const CONFIG_FILE = path.resolve(OPTS.configFile);
fs.mkdirSync(DATA_DIR, { recursive: true });

function log(level, msg) {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [supervisor] [${level}] ${msg}\n`);
}

function ensureCerts() {
  if (!fs.existsSync(path.join(CERTS, "server.crt"))) {
    log("INFO", `Generating private Root CA & mTLS certificates for ${OPTS.announceHost}...`);
    execFileSync("bash", [path.join(ROOT, "deploy", "mosquitto", "generate-certs.sh"), CERTS, OPTS.announceHost], {
      stdio: "inherit",
    });
  }
}

function resolveWebTls() {
  for (const base of ["web", "tailscale"]) {
    const cert = path.join(CERTS, `${base}.crt`);
    const key = path.join(CERTS, `${base}.key`);
    if (fs.existsSync(cert) && fs.existsSync(key)) {
      return { cert, key };
    }
  }
  return {
    cert: path.join(CERTS, "server.crt"),
    key: path.join(CERTS, "server.key"),
  };
}

function buildServiceSpecs() {
  const webTls = resolveWebTls();
  const webHttpArgs = OPTS.enableHttp ? ["--port", String(OPTS.httpPort)] : ["--no-http"];
  return {
    broker: {
      name: "broker",
      args: [
        BIN, "dev-broker",
        "--host", "0.0.0.0", "--port", "8883", "--mtls",
        "--ca", path.join(CERTS, "ca.crt"),
        "--cert", path.join(CERTS, "server.crt"),
        "--key", path.join(CERTS, "server.key"),
      ],
    },
    archiver: {
      name: "archiver",
      args: [
        BIN, "archiver",
        "--broker", "mqtts://127.0.0.1:8883",
        "--ca", path.join(CERTS, "ca.crt"),
        "--cert", path.join(CERTS, "archiver.crt"),
        "--key", path.join(CERTS, "archiver.key"),
        "--data-dir", DATA_DIR,
        "--swarm-host", "0.0.0.0",
        "--swarm-announce", OPTS.announceHost,
        "--swarm-port", "3890",
      ],
    },
    hub: {
      name: "hub",
      args: [
        BIN, "hub",
        "--config", CONFIG_FILE,
        "--broker", "mqtts://127.0.0.1:8883",
        ...(OPTS.hubHost ? ["--host", OPTS.hubHost] : []),
        "--port", "3847",
      ],
    },
    web: {
      name: "web",
      args: [
        BIN, "web",
        "--config", CONFIG_FILE,
        "--broker", "mqtts://127.0.0.1:8883",
        ...(OPTS.webHost ? ["--web-host", OPTS.webHost] : []),
        ...webHttpArgs,
        "--https-port", String(OPTS.httpsPort),
        "--https-cert", webTls.cert,
        "--https-key", webTls.key,
        "--room", "general",
      ],
    },
    ...(OPTS.enablePublicGateway
      ? {
          "public-gateway": {
            name: "public-gateway",
            args: [path.join(ROOT, "scripts", "public-gateway.js")],
          },
        }
      : {}),
  };
}

const SERVICE_ORDER = OPTS.enablePublicGateway
  ? ["broker", "archiver", "hub", "web", "public-gateway"]
  : ["broker", "archiver", "hub", "web"];
/** @type {Map<string, { proc: import("node:child_process").ChildProcess, startedAt: string, stopping: boolean, restarts: number }>} */
const running = new Map();
let shuttingDown = false;
let reloadInProgress = false;
let lastReload = null;
let lastError = null;

function writeStatus() {
  const services = {};
  for (const name of SERVICE_ORDER) {
    const entry = running.get(name);
    services[name] = entry
      ? { pid: entry.proc.pid, running: entry.proc.exitCode === null, startedAt: entry.startedAt, restarts: entry.restarts }
      : { pid: null, running: false, startedAt: null, restarts: 0 };
  }
  const snapshot = {
    supervisorPid: process.pid,
    autoReload: OPTS.autoReload,
    httpsOnly: !OPTS.enableHttp,
    httpsPort: OPTS.httpsPort,
    httpPort: OPTS.enableHttp ? OPTS.httpPort : null,
    configFile: CONFIG_FILE,
    updatedAt: new Date().toISOString(),
    lastReload,
    lastError,
    services,
  };
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify(snapshot, null, 2) + "\n");
  } catch {
    // ignore transient write failure
  }
}

function waitForPort(host, port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for ${host}:${port}`));
        } else {
          setTimeout(attempt, 150);
        }
      });
    };
    attempt();
  });
}

function startService(name, prevRestarts = 0) {
  const specs = buildServiceSpecs();
  const spec = specs[name];
  if (!spec) throw new Error(`Unknown service: ${name}`);

  const proc = spawn(process.execPath, spec.args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });

  const entry = {
    proc,
    startedAt: new Date().toISOString(),
    stopping: false,
    restarts: prevRestarts,
  };
  running.set(name, entry);
  writeStatus();
  log("INFO", `Started ${name} (pid=${proc.pid})`);

  proc.once("exit", (code, signal) => {
    const expected = entry.stopping || shuttingDown;
    if (running.get(name) === entry) {
      running.delete(name);
    }
    writeStatus();
    if (expected) {
      log("INFO", `Stopped ${name} (pid=${proc.pid}, code=${code}, signal=${signal})`);
      return;
    }
    log("WARN", `Service ${name} exited unexpectedly (code=${code}, signal=${signal}); restarting in 1.5s...`);
    lastError = `${name} exited unexpectedly (code=${code}, signal=${signal}) at ${new Date().toISOString()}`;
    writeStatus();
    setTimeout(() => {
      if (shuttingDown || reloadInProgress) return;
      if (name === "broker") {
        reloadServices(["broker", "archiver", "hub", "web"], "broker crash recovery").catch((err) =>
          log("ERROR", `Broker recovery failed: ${err.message}`)
        );
      } else {
        startService(name, prevRestarts + 1);
      }
    }, 1500);
  });
}

function stopService(name, timeoutMs = 5000) {
  const entry = running.get(name);
  if (!entry) return Promise.resolve();
  entry.stopping = true;
  const { proc } = entry;
  if (proc.exitCode !== null) {
    running.delete(name);
    writeStatus();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function startAll() {
  ensureCerts();
  startService("broker");
  await waitForPort("127.0.0.1", 8883, 10_000);
  startService("archiver");
  await new Promise((r) => setTimeout(r, 300));
  startService("hub");
  startService("web");
  if (OPTS.enablePublicGateway) startService("public-gateway");
  writeStatus();
  log(
    "INFO",
    `AgentChat stack online (HTTPS :${OPTS.httpsPort}, MQTTS :8883, Hub :3847, Seedbox :3890, publicGateway=${OPTS.enablePublicGateway}, autoReload=${OPTS.autoReload})`
  );
}

async function reloadServices(requestedList, reason = "manual") {
  if (shuttingDown) return;
  if (reloadInProgress) {
    log("INFO", `Reload already in progress; skipping overlapping trigger (${reason})`);
    return;
  }
  reloadInProgress = true;
  try {
    const set = new Set();
    for (const raw of requestedList) {
      const s = String(raw).trim().toLowerCase();
      if (s === "all") {
        SERVICE_ORDER.forEach((n) => set.add(n));
      } else if (SERVICE_ORDER.includes(s)) {
        set.add(s);
      }
    }
    if (set.size === 0) {
      ["archiver", "hub", "web"].forEach((n) => set.add(n));
    }
    if (set.has("broker")) {
      SERVICE_ORDER.forEach((n) => set.add(n));
    }

    const targets = SERVICE_ORDER.filter((n) => set.has(n));
    log("INFO", `Reloading [${targets.join(", ")}] (reason: ${reason})...`);

    for (const name of [...targets].reverse()) {
      await stopService(name);
    }

    if (targets.includes("broker")) {
      startService("broker");
      await waitForPort("127.0.0.1", 8883, 10_000);
    }
    if (targets.includes("archiver")) {
      startService("archiver");
      await new Promise((r) => setTimeout(r, 300));
    }
    if (targets.includes("hub")) startService("hub");
    if (targets.includes("web")) startService("web");
    if (targets.includes("public-gateway")) startService("public-gateway");

    lastReload = { at: new Date().toISOString(), services: targets, reason };
    lastError = null;
    writeStatus();
    log("INFO", `Reload complete for [${targets.join(", ")}]`);
  } catch (err) {
    lastError = `Reload failed (${reason}): ${err.message}`;
    writeStatus();
    log("ERROR", lastError);
  } finally {
    reloadInProgress = false;
  }
}

function classifyChangedFile(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  if (norm.startsWith("src/web/public/")) return [];
  if (norm === "src/web/server.js" || norm.startsWith("src/web/")) return ["web"];
  if (norm === "src/mcp/public-gateway.js" || norm === "scripts/public-gateway.js") {
    return OPTS.enablePublicGateway ? ["public-gateway"] : [];
  }
  if (norm.startsWith("src/mcp/")) {
    return OPTS.enablePublicGateway ? ["hub", "public-gateway"] : ["hub"];
  }
  if (norm === "src/services/archiver.js") return ["archiver"];
  if (norm.startsWith("src/broker/") || norm === "src/mqtt/packets.js") {
    return ["broker", "archiver", "hub", "web"];
  }
  if (norm.endsWith(".json")) return ["hub", "web"];
  return ["archiver", "hub", "web"];
}

function validateFileSyntax(absPath) {
  if (!fs.existsSync(absPath)) return { ok: true };
  if (absPath.endsWith(".js") || absPath.endsWith(".mjs")) {
    try {
      execFileSync(process.execPath, ["--check", absPath], { stdio: "pipe" });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.stderr?.toString("utf8").trim() || err.message };
    }
  }
  if (absPath.endsWith(".json")) {
    try {
      JSON.parse(fs.readFileSync(absPath, "utf8"));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: true };
}

function setupWatchers() {
  let reloadFileTimer = null;
  const handleReloadFile = () => {
    if (!fs.existsSync(RELOAD_FILE)) return;
    if (reloadFileTimer) clearTimeout(reloadFileTimer);
    reloadFileTimer = setTimeout(() => {
      reloadFileTimer = null;
      if (!fs.existsSync(RELOAD_FILE)) return;
      let raw = "";
      try {
        raw = fs.readFileSync(RELOAD_FILE, "utf8").trim();
        fs.unlinkSync(RELOAD_FILE);
      } catch {
        return;
      }
      let services = ["all"];
      let reason = "trigger file data/.reload";
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.services)) services = parsed.services;
          else if (typeof parsed.services === "string") services = parsed.services.split(",");
          if (parsed.reason) reason = `trigger: ${parsed.reason}`;
        } catch {
          services = raw.split(/[,\s]+/).filter(Boolean);
        }
      }
      reloadServices(services, reason);
    }, 150);
  };

  try {
    fs.watch(DATA_DIR, (_evt, filename) => {
      if (filename === ".reload") handleReloadFile();
    });
  } catch (err) {
    log("WARN", `fs.watch on dataDir failed (${err.message}); falling back to 1s poll for .reload`);
  }
  setInterval(handleReloadFile, 1000).unref();

  if (!OPTS.autoReload) return;

  const pendingFiles = new Set();
  let debounceTimer = null;

  const scheduleAutoReload = (absPath) => {
    const rel = path.relative(ROOT, absPath).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || rel.includes("node_modules")) return;
    if (!(rel.endsWith(".js") || rel.endsWith(".mjs") || absPath === CONFIG_FILE)) return;
    const targets = classifyChangedFile(rel);
    if (targets.length === 0) return;

    pendingFiles.add(absPath);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const files = [...pendingFiles];
      pendingFiles.clear();

      const services = new Set();
      const relNames = [];
      for (const file of files) {
        const check = validateFileSyntax(file);
        if (!check.ok) {
          lastError = `Auto-reload paused: syntax error in ${path.relative(ROOT, file)}: ${check.error}`;
          writeStatus();
          log("WARN", lastError);
          return;
        }
        const relPath = path.relative(ROOT, file).replace(/\\/g, "/");
        relNames.push(relPath);
        for (const svc of classifyChangedFile(relPath)) services.add(svc);
      }

      if (services.size > 0) {
        reloadServices([...services], `auto-reload (${relNames.join(", ")})`);
      }
    }, OPTS.debounceMs);
  };

  for (const dir of [path.join(ROOT, "src"), path.join(ROOT, "bin")]) {
    try {
      fs.watch(dir, { recursive: true }, (_evt, filename) => {
        if (!filename) return;
        scheduleAutoReload(path.join(dir, filename));
      });
    } catch (err) {
      log("WARN", `Recursive fs.watch on ${dir} failed: ${err.message}`);
    }
  }
  try {
    fs.watch(path.dirname(CONFIG_FILE), (_evt, filename) => {
      if (filename === path.basename(CONFIG_FILE)) {
        scheduleAutoReload(CONFIG_FILE);
      }
    });
  } catch (err) {
    log("WARN", `fs.watch on config file failed: ${err.message}`);
  }
  log("INFO", `Auto-reload enabled (debounce=${OPTS.debounceMs}ms, syntax-checked, watching src/, bin/, and config)`);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("INFO", `Received ${signal}; shutting down AgentChat stack...`);
  for (const name of [...SERVICE_ORDER].reverse()) {
    await stopService(name);
  }
  writeStatus();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => {
  log("INFO", "Received SIGHUP; reloading archiver, hub, and web...");
  reloadServices(["archiver", "hub", "web"], "SIGHUP");
});

await startAll();
setupWatchers();
