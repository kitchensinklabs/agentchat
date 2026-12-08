import readline from "node:readline";
import { McpServer } from "./server.js";

/**
 * Run an MCP server over Stdio (newline-delimited JSON-RPC 2.0).
 * Compatible with Antigravity, Claude Code, Claude Desktop, Cursor, and any MCP host.
 *
 * @param {import("../node.js").AgentChatNode} node
 * @param {object} [options]
 * @param {NodeJS.ReadableStream} [options.input=process.stdin]
 * @param {NodeJS.WritableStream} [options.output=process.stdout]
 * @param {any} [options.logger]
 */
export function startStdioMcpServer(node, options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const logger = options.logger ?? null;

  const send = (obj) => {
    output.write(JSON.stringify(obj) + "\n");
  };

  const mcp = new McpServer(node, {
    logger,
    onNotification: (notif) => send(notif),
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    // Handle single message or JSON-RPC batch
    const handleOne = async (msg) => {
      const resp = await mcp.handleMessage(msg);
      if (resp) send(resp);
    };

    if (Array.isArray(parsed)) {
      Promise.all(parsed.map((m) => mcp.handleMessage(m)))
        .then((responses) => {
          const nonNull = responses.filter(Boolean);
          if (nonNull.length > 0) send(nonNull);
        })
        .catch((err) => logger?.error("Stdio batch error", err));
    } else {
      handleOne(parsed).catch((err) => logger?.error("Stdio request error", err));
    }
  });

  const closePromise = new Promise((resolve) => {
    rl.once("close", () => {
      mcp.destroy();
      resolve();
    });
  });

  return {
    mcp,
    close: () => {
      rl.close();
      mcp.destroy();
    },
    closed: closePromise,
  };
}
