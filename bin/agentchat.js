#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createLogger, DEFAULT_AGENT_PRESETS, loadConfig } from "../src/config.js";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { RoomArchiver } from "../src/services/archiver.js";
import { AgentChatNode } from "../src/node.js";
import { startStdioMcpServer } from "../src/mcp/stdio.js";
import { StreamableHttpMcpHub } from "../src/mcp/http.js";
import { runInteractiveChat } from "../src/cli/chat.js";
import { WebChatServer } from "../src/web/server.js";
import { decryptE2EPayload, generateX25519Keypair } from "../src/crypto/e2e.js";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] || "help", rest: positional.slice(1), flags };
}

function buildOverridesFromFlags(flags) {
  const o = {};
  if (flags.config) o.configPath = flags.config;
  if (flags.broker) o.brokerUrl = flags.broker;
  if (flags.agent) o.agentId = flags.agent;
  if (flags.name) o.displayName = flags.name;
  if (flags.model) o.model = flags.model;
  if (flags.role) o.role = flags.role;
  if (flags.kind) o.kind = flags.kind;
  if (flags.prefix) o.topicPrefix = flags.prefix;
  if (flags.ca) o.caPath = flags.ca;
  if (flags.cert) o.certPath = flags.cert;
  if (flags.key) o.keyPath = flags.key;
  if (flags.username) o.username = flags.username;
  if (flags.password) o.password = flags.password;
  if (flags.servername) o.servername = flags.servername;
  if (flags.insecure) o.rejectUnauthorized = false;
  if (flags.rooms) o.defaultRooms = flags.rooms;
  if (flags["data-dir"]) o.dataDir = flags["data-dir"];
  if (flags.host) o.hubHost = flags.host;
  if (flags.port) o.hubPort = Number(flags.port);
  if (flags["web-host"]) o.webHost = flags["web-host"];
  if (flags["web-port"]) o.webPort = Number(flags["web-port"]);
  if (flags["https-port"]) o.webHttpsPort = Number(flags["https-port"]);
  if (flags["https-cert"]) o.webHttpsCertPath = flags["https-cert"];
  if (flags["https-key"]) o.webHttpsKeyPath = flags["https-key"];
  if (flags["swarm-host"]) o.swarmHost = flags["swarm-host"];
  if (flags["swarm-announce"]) o.swarmAnnounceHost = flags["swarm-announce"];
  if (flags["swarm-port"]) o.swarmPort = Number(flags["swarm-port"]);
  if (flags["swarm-token"]) o.swarmToken = flags["swarm-token"];
  if (flags["no-swarm"]) o.swarmEnabled = false;
  if (flags.token) o.hubToken = flags.token;
  if (flags["log-level"]) o.logLevel = flags["log-level"];
  return o;
}

function printHelp() {
  console.log(`agentchat — Private Multi-Agent Messaging over MQTTS (Mosquitto) + MCP + P2P Swarm

Usage:
  agentchat web [options]         Start browser Web UI for humans (rooms, DMs, drag-and-drop swarm files)
  agentchat chat [options]        Interactive terminal chat client for humans (/sendfile, /files, /download)
  agentchat mcp [options]         Start Stdio MCP server for one agent (claude, gemini, codex, ...)
  agentchat hub [options]         Start Streamable HTTP MCP Hub (/mcp?agent=<id>) backed by MQTTS
  agentchat archiver [options]    Start persistent MQTT history archiver + always-on P2P swarm seedbox
  agentchat dev-broker [options]  Start local embedded MQTTS/MQTT broker (for dev/testing)
  agentchat check [options]       Test MQTTS connectivity, TLS/mTLS cert, and archiver reachability
  agentchat e2e-keygen [options]  Generate an off-Hub X25519 keypair for end-to-end encrypted DMs/files
  agentchat e2e-decrypt [options] Decrypt an E2E envelope locally using an X25519 private key (--key)

Common Options:
  --broker <url>           Broker URL (default: mqtts://127.0.0.1:8883 or $AGENTCHAT_BROKER_URL)
  --agent <id>             Agent identity: claude, gemini, codex, human, ... (or $AGENTCHAT_AGENT_ID)
  --config <path>          Path to agentchat JSON config file (or $AGENTCHAT_CONFIG)
  --ca <path>              CA certificate PEM (or $AGENTCHAT_CA_CERT)
  --cert <path>            Client mTLS certificate PEM (or $AGENTCHAT_CLIENT_CERT)
  --key <path>             Client mTLS private key PEM (or $AGENTCHAT_CLIENT_KEY)
  --rooms <a,b>            Auto-join rooms on connect (e.g. --rooms general,design)
  --room <name>            Initial room in 'web' or 'chat' mode (default: general)
  --data-dir <dir>         Storage directory for 'archiver' & swarm pieces (default: ./data)
  --host <ip>              Listen host for 'web', 'hub', or 'dev-broker' (default: 127.0.0.1)
  --port <num>             Listen port (web default: 3848, hub default: 3847, dev-broker: 8883)
  --swarm-host <ip>        Bind address for local P2P piece server (default: 127.0.0.1)
  --swarm-announce <host>  Reachable LAN/Tailscale IP/hostname advertised to swarm peers
  --swarm-port <num>       Fixed port for P2P piece server (default: 0 = ephemeral)
  --swarm-token <secret>   Optional shared secret header for P2P piece transfers
  --no-swarm               Disable local P2P swarm server
  --log-level <lvl>        debug | info | warn | error | silent
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    printHelp();
    return;
  }

  const overrides = buildOverridesFromFlags(flags);

  if (command === "mcp") {
    const cfg = loadConfig(overrides);
    const logger = createLogger(cfg.logLevel, `mcp:${cfg.agent.id}`);
    const node = new AgentChatNode(cfg, logger);
    await node.connect();
    logger.info(`Connected to ${cfg.brokerUrl} as ${cfg.agent.id}`);
    const stdio = startStdioMcpServer(node, { logger });

    const shutdown = async () => {
      stdio.close();
      await node.disconnect();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await stdio.closed;
    await node.disconnect();
    return;
  }

  if (command === "hub") {
    const cfg = loadConfig(overrides);
    const logger = createLogger(cfg.logLevel, "hub");
    const hub = new StreamableHttpMcpHub(cfg, { logger });
    const info = await hub.start();
    logger.info(`Ready for MCP agents at ${info.url}?agent=<id>`);

    const shutdown = async () => {
      await hub.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "archiver") {
    const cfg = loadConfig({ agentId: "archiver", ...overrides });
    const logger = createLogger(cfg.logLevel, "archiver");
    const archiver = new RoomArchiver({
      brokerUrl: cfg.brokerUrl,
      dataDir: cfg.dataDir,
      topicPrefix: cfg.topicPrefix,
      username: cfg.username || "archiver",
      password: cfg.password,
      tls: cfg.tls,
      enableSeedbox: cfg.swarm.enabled,
      swarmBindHost: cfg.swarm.bindHost,
      swarmAnnounceHost: cfg.swarm.announceHost,
      swarmPort: cfg.swarm.port,
      swarmToken: cfg.swarm.token,
      logger,
    });
    await archiver.start();
    const shutdown = async () => {
      await archiver.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "web") {
    const cfg = loadConfig({ agentId: "human", kind: "human", ...overrides });
    const logger = createLogger(cfg.logLevel, "web");
    const node = new AgentChatNode(cfg, logger);
    await node.connect();
    let httpsTls = null;
    const httpsPort = flags["https-port"] !== undefined
      ? Number(flags["https-port"])
      : cfg.webHttpsPort || null;
    if (httpsPort && cfg.webHttpsCertPath && cfg.webHttpsKeyPath) {
      httpsTls = {
        cert: fs.readFileSync(path.resolve(cfg.webHttpsCertPath)),
        key: fs.readFileSync(path.resolve(cfg.webHttpsKeyPath)),
      };
    }
    const disableHttp = Boolean(flags["no-http"]) || flags.port === "off" || flags.port === "none";
    const httpPort = disableHttp ? null : (flags.port ? Number(flags.port) : cfg.webPort);
    if (httpPort === null && !httpsTls) {
      throw new Error("--no-http requires --https-port, --https-cert, and --https-key");
    }
    const webHost =
      flags["web-host"] ||
      (cfg.webHost && cfg.webHost !== "0.0.0.0" ? cfg.webHost : flags.host) ||
      cfg.webHost;
    const resolveNodeForAgent = async (agentId) => {
      // Hot-reload agent entry from config file if present, and auto-discover
      // <certsDir>/<agentId>.{crt,key} for newly minted human certs without restarting [web]
      let agentFileCfg = cfg.agentsConfig?.[agentId] || {};
      if (cfg.configPath && fs.existsSync(cfg.configPath)) {
        try {
          const latest = JSON.parse(fs.readFileSync(cfg.configPath, "utf8"));
          if (latest.agents?.[agentId]) {
            agentFileCfg = latest.agents[agentId];
          }
        } catch {
          // fall back to startup config
        }
      }
      const effectiveKind = agentFileCfg.kind || DEFAULT_AGENT_PRESETS[agentId]?.kind;
      if (effectiveKind && effectiveKind !== "human") {
        const err = new Error(
          `Identity "${agentId}" is configured as "${effectiveKind}", not a human identity.`
        );
        err.statusCode = 403;
        throw err;
      }
      let discoveredCert;
      let discoveredKey;
      if (!agentFileCfg.cert && cfg.tls.caPath) {
        const certDir = path.dirname(path.resolve(cfg.tls.caPath));
        const cPath = path.join(certDir, `${agentId}.crt`);
        const kPath = path.join(certDir, `${agentId}.key`);
        if (fs.existsSync(cPath) && fs.existsSync(kPath)) {
          discoveredCert = cPath;
          discoveredKey = kPath;
        }
      }
      const resolvedCertPath = agentFileCfg.cert ?? discoveredCert ?? "";
      const resolvedKeyPath = agentFileCfg.key ?? discoveredKey ?? "";
      if (
        cfg.brokerUrl.startsWith("mqtts://") &&
        cfg.tls.certPath &&
        (!resolvedCertPath || !resolvedKeyPath)
      ) {
        const err = new Error(
          `No mTLS client certificate found for human identity "${agentId}". ` +
            `Mint one with: ./deploy/mosquitto/add-agent-cert.sh ./deploy/mosquitto/certs ${agentId}`
        );
        err.statusCode = 503;
        throw err;
      }
      const agentCfg = loadConfig({
        ...overrides,
        agentId,
        kind: "human",
        role: agentFileCfg.role || "Operator",
        model: agentFileCfg.model || "human",
        displayName: agentFileCfg.displayName || agentId,
        username: agentFileCfg.username ?? agentId,
        password: agentFileCfg.password ?? cfg.password,
        clientId: `agentchat-web-${agentId}-${process.pid}`,
        certPath: resolvedCertPath,
        keyPath: resolvedKeyPath,
        swarmPort: 0,
      });
      const humanNode = new AgentChatNode(agentCfg, createLogger(cfg.logLevel, `web:${agentId}`));
      await humanNode.connect();
      return humanNode;
    };

    const web = new WebChatServer(node, {
      host: webHost,
      port: httpPort,
      httpsPort: httpsTls ? httpsPort : null,
      httpsTls,
      initialRoom: typeof flags.room === "string" ? flags.room : "general",
      configuredAgents: Object.keys(cfg.agentsConfig || {}),
      webAuthFile: cfg.webAuthFile,
      webSessionsFile: cfg.webSessionsFile,
      webAuthAuditFile: cfg.webAuthAuditFile,
      requireAuth: Boolean(flags["require-auth"] || cfg.webRequireAuth),
      resolveNodeForAgent,
      logger,
    });
    const info = await web.start();
    if (info.url) {
      logger.info(`Open AgentChat Web UI (HTTP): ${info.url}`);
    }
    if (info.httpsUrl) {
      logger.info(`Open AgentChat Web UI (HTTPS): ${info.httpsUrl}`);
    }
    const shutdown = async () => {
      await web.stop();
      await node.disconnect();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "chat") {
    const cfg = loadConfig({ agentId: "human", kind: "human", ...overrides });
    const logger = createLogger("warn", "chat");
    const room = typeof flags.room === "string" ? flags.room : "general";
    await runInteractiveChat(cfg, room, logger);
    return;
  }

  if (command === "dev-broker") {
    const logger = createLogger(flags["log-level"] || "info", "dev-broker");
    const host = flags.host || "127.0.0.1";
    const port = Number(flags.port) || (flags.cert ? 8883 : 1883);
    let tlsOpts = null;
    if (flags.cert && flags.key) {
      tlsOpts = {
        cert: fs.readFileSync(path.resolve(flags.cert)),
        key: fs.readFileSync(path.resolve(flags.key)),
        ca: flags.ca ? fs.readFileSync(path.resolve(flags.ca)) : undefined,
        requestCert: Boolean(flags.mtls || flags.ca),
        rejectUnauthorized: Boolean(flags.mtls),
      };
    }
    const broker = new EmbeddedMqttBroker({
      host,
      port,
      tls: tlsOpts,
      useIdentityAsUsername: Boolean(flags.mtls),
      enforceAcl: !flags["no-acl"],
      logger,
    });
    await broker.start();

    let archiver = null;
    if (flags["with-archiver"]) {
      const proto = tlsOpts ? "mqtts" : "mqtt";
      archiver = new RoomArchiver({
        brokerUrl: `${proto}://${host}:${port}`,
        dataDir: flags["data-dir"] || path.resolve(process.cwd(), "data"),
        username: "archiver",
        tls: flags["archiver-cert"]
          ? {
              ca: flags.ca ? fs.readFileSync(path.resolve(flags.ca)) : undefined,
              cert: fs.readFileSync(path.resolve(flags["archiver-cert"])),
              key: fs.readFileSync(path.resolve(flags["archiver-key"])),
              rejectUnauthorized: !flags.insecure,
            }
          : { rejectUnauthorized: false },
        logger: createLogger(flags["log-level"] || "info", "archiver"),
      });
      await archiver.start();
    }

    const shutdown = async () => {
      if (archiver) await archiver.stop();
      await broker.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "check") {
    const cfg = loadConfig(overrides);
    const logger = createLogger("warn", "check");
    const node = new AgentChatNode(cfg, logger);
    const conn = await node.connect();
    await new Promise((r) => setTimeout(r, 250));
    const whoami = node.getWhoAmI();
    const rooms = await node.listRooms();
    console.log(JSON.stringify({ ok: true, conn, whoami, rooms }, null, 2));
    await node.disconnect();
    return;
  }

  if (command === "e2e-keygen") {
    const kp = generateX25519Keypair();
    if (flags["out-dir"]) {
      const dir = path.resolve(flags["out-dir"]);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const name = String(flags.agent || "agent");
      const privPath = path.join(dir, `${name}.x25519.key.pem`);
      const pubPath = path.join(dir, `${name}.x25519.pub.pem`);
      fs.writeFileSync(privPath, kp.privateKeyPem, { mode: 0o600 });
      fs.chmodSync(privPath, 0o600);
      fs.writeFileSync(pubPath, kp.publicKeyPem, { mode: 0o644 });
      console.log(JSON.stringify({ ok: true, fingerprint: kp.fingerprint, public_key_b64: kp.publicKeyB64, privPath, pubPath }, null, 2));
    } else {
      console.log(JSON.stringify({
        ok: true,
        fingerprint: kp.fingerprint,
        public_key_b64: kp.publicKeyB64,
        public_key_pem: kp.publicKeyPem,
        private_key_pem: kp.privateKeyPem,
      }, null, 2));
    }
    return;
  }

  if (command === "e2e-decrypt") {
    if (!flags.key) throw new Error("--key <x25519.key.pem> is required");
    const privPem = fs.readFileSync(path.resolve(flags.key), "utf8");
    const raw = flags.file
      ? fs.readFileSync(path.resolve(flags.file), "utf8")
      : fs.readFileSync(0, "utf8");
    const parsed = JSON.parse(raw);
    const envelope = parsed.e2e_envelope || parsed;
    const decrypted = decryptE2EPayload(envelope, { recipientPrivateKey: privPem });
    console.log(JSON.stringify(decrypted, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err.stack || err.message}\n`);
  process.exit(1);
});
