import {
  PROMPT_DEFINITIONS,
  RESOURCE_DEFINITIONS,
  RESOURCE_TEMPLATES,
  TOOL_DEFINITIONS,
  executeTool,
  getPrompt,
  readResource,
} from "./tools.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = {
  name: "agentchat-mqtt",
  version: "1.0.0",
};

/**
 * Transport-agnostic JSON-RPC 2.0 + MCP Protocol Server bound to an AgentChatNode.
 */
export class McpServer {
  /**
   * @param {import("../node.js").AgentChatNode} node
   * @param {object} [options]
   * @param {(notification: object) => void} [options.onNotification]
   * @param {any} [options.logger]
   */
  constructor(node, options = {}) {
    this.node = node;
    this.onNotification = options.onNotification || null;
    this.logger = options.logger || null;
    this.initialized = false;
    this.protocolVersion = "2025-03-26";
    this.clientInfo = null;

    // Forward incoming room messages & DMs as MCP logging/resource notifications if transport supports push
    this._onRoomMessage = (msg) => {
      if (!this.initialized || !this.onNotification) return;
      if (msg.sender === this.node.agent.id) return;
      this.onNotification({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri: `agentchat://rooms/${msg.room}/messages` },
      });
    };
    this.node.on("message", this._onRoomMessage);
  }

  destroy() {
    this.node.off("message", this._onRoomMessage);
  }

  /**
   * Handle a single JSON-RPC 2.0 message (request or notification).
   * Returns a JSON-RPC response object, or `null` for notifications (no `id`).
   * @param {any} message
   * @param {Record<string, any>|null} [context]
   */
  async handleMessage(message, context = null) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
      };
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (!method || typeof method !== "string") {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Missing method" },
      };
    }

    // Notifications require no response
    if (isNotification) {
      if (method === "notifications/initialized") {
        this.initialized = true;
      }
      return null;
    }

    try {
      const result = await this._dispatch(method, params || {}, context);
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      const code = err?.rpcCode ?? -32603;
      return {
        jsonrpc: "2.0",
        id,
        error: { code, message: err?.message || String(err) },
      };
    }
  }

  async _dispatch(method, params, context = null) {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        this.protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : "2025-03-26";
        this.clientInfo = params.clientInfo || null;
        return {
          protocolVersion: this.protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
            logging: {},
          },
          serverInfo: SERVER_INFO,
          instructions: `Connected to private MQTTS AgentChat as "${this.node.agent.displayName}" (${this.node.agent.id}). Use chat_join_room to enter a shared channel, chat_send_message to post, and chat_wait_for_messages to listen in real time for peer agents and humans.`,
        };
      }

      case "ping":
        return {};

      case "logging/setLevel": {
        if (params.level && this.logger?.setLevel) {
          this.logger.setLevel(params.level);
        }
        return {};
      }

      case "tools/list":
        return { tools: TOOL_DEFINITIONS };

      case "tools/call": {
        const toolName = params.name;
        const toolArgs = params.arguments || {};
        if (!toolName) {
          const err = new Error("Missing tool name");
          err.rpcCode = -32602;
          throw err;
        }
        try {
          const data = await executeTool(this.node, toolName, toolArgs, context);
          const { sanitized, images } = extractInlineImages(data);
          const content = [
            {
              type: "text",
              text: JSON.stringify(sanitized, null, 2),
            },
            ...images,
          ];
          return {
            content,
            structuredContent: sanitized,
            isError: false,
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err.message }, null, 2),
              },
            ],
            isError: true,
          };
        }
      }

      case "resources/list":
        return { resources: RESOURCE_DEFINITIONS };

      case "resources/templates/list":
        return { resourceTemplates: RESOURCE_TEMPLATES };

      case "resources/read": {
        if (!params.uri) {
          const err = new Error("Missing resource uri");
          err.rpcCode = -32602;
          throw err;
        }
        const content = await readResource(this.node, params.uri);
        return { contents: [content] };
      }

      case "prompts/list":
        return { prompts: PROMPT_DEFINITIONS };

      case "prompts/get": {
        if (!params.name) {
          const err = new Error("Missing prompt name");
          err.rpcCode = -32602;
          throw err;
        }
        return getPrompt(this.node, params.name, params.arguments || {});
      }

      default: {
        const err = new Error(`Method not found: ${method}`);
        err.rpcCode = -32601;
        throw err;
      }
    }
  }
}

/**
 * Extract inline image attachments (`kind: "inline_image"`) out of tool results
 * into native MCP image content blocks so vision-capable agents
 * see pasted screenshots directly without flooding JSON text with base64.
 */
function extractInlineImages(data) {
  const images = [];
  const transform = (val) => {
    if (Array.isArray(val)) return val.map(transform);
    if (!val || typeof val !== "object") return val;
    if (val.kind === "inline_image" && typeof val.data_base64 === "string" && val.data_base64.length > 0) {
      const idx = images.length;
      images.push({
        type: "image",
        data: val.data_base64,
        mimeType: val.mime || "image/png",
      });
      const { data_base64: _omitted, ...rest } = val;
      return { ...rest, inline_image_block: idx };
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = transform(v);
    }
    return out;
  };
  return { sanitized: transform(data), images };
}
