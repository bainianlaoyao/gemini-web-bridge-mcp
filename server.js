#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer, WebSocket } from "ws";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { spawn } from "node:child_process";

// ── Logging ────────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionVersion = JSON.parse(fs.readFileSync(new URL('./chrome-extension/manifest.json', import.meta.url), 'utf8')).version;
const logPath = path.join(__dirname, "server.log");
const LOG_PATH = process.env.GEMINI_BRIDGE_LOG || logPath;
const PROC_TAG = `pid${process.pid}`;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

function logToFile(msg) {
  try {
    try {
      if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
        fs.writeFileSync(LOG_PATH, `[${new Date().toISOString()}] [${PROC_TAG}] [log rotated] previous log truncated\n`);
      }
    } catch {}
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [${PROC_TAG}] ${msg}\n`);
  } catch {}
}

const useManagedDefault = process.platform === 'win32' && !process.env.GEMINI_BRIDGE_PORT &&
  fs.existsSync(path.join(process.env.LOCALAPPDATA,'GeminiLocalMCP','agent','active'));
const legacyEndpoint = useManagedDefault && process.env.GEMINI_BRIDGE_DAEMON === '1';
if (useManagedDefault && !legacyEndpoint) {
  const managed = await import('./windows-agent.mjs');
  Object.assign(process.env,managed.env);
  await managed.ensure();
}

// ── Config ─────────────────────────────────────────────────────

const BRIDGE_PORT = Number.parseInt(process.env.GEMINI_BRIDGE_PORT || "8085", 10);
const BRIDGE_HOST = process.env.GEMINI_BRIDGE_HOST || "127.0.0.1";
const pair = process.env.GEMINI_AGENT_PAIR_FILE ? JSON.parse(fs.readFileSync(process.env.GEMINI_AGENT_PAIR_FILE, 'utf8')) : null;
let handshakeIssue = null;
const PROXY_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;
const ASK_TIMEOUT_MS = 720_000;
const COMMAND_TIMEOUT_MS = 120_000;
const REFRESH_TIMEOUT_MS = 180_000;
const REQUIRED_TASK_MODEL = "Carbon";
const DAEMON = process.env.GEMINI_BRIDGE_DAEMON === "1";
const PROXY_ONLY = process.env.GEMINI_BRIDGE_PROXY_ONLY === "1";
const MANAGE_LOCAL_OWNER = process.platform === "win32" && !DAEMON && !PROXY_ONLY;

const MIME_BY_EXT = {
  ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json",
  ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "text/typescript",
  ".tsx": "text/typescript", ".jsx": "text/javascript", ".py": "text/x-python",
  ".html": "text/html", ".css": "text/css", ".csv": "text/csv", ".xml": "text/xml",
  ".yaml": "text/yaml", ".yml": "text/yaml", ".pdf": "application/pdf",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".zip": "application/zip", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function mimeFromPath(p) {
  return MIME_BY_EXT[path.extname(p).toLowerCase()] || "application/octet-stream";
}

function safeFilename(name) {
  const base = path.basename(String(name || "gemini-file"));
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^\.+$/, "_");
  return cleaned || "gemini-file";
}

function saveAttachments(attachments, downloadDir) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const dir = downloadDir
    ? path.resolve(downloadDir)
    : path.join(os.tmpdir(), "gemini-mcp-downloads");
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  for (const att of attachments) {
    if (!att || typeof att.data !== "string" || !att.data) continue;
    let bytes;
    try {
      bytes = Buffer.from(att.data, "base64");
    } catch {
      continue;
    }
    if (!bytes.length) continue;
    const name = safeFilename(att.name || `gemini-file-${Date.now()}`);
    const parsed = path.parse(name);
    let target = path.join(dir, name);
    let counter = 1;
    while (fs.existsSync(target)) {
      target = path.join(dir, `${parsed.name}-${counter++}${parsed.ext}`);
    }
    try {
      fs.writeFileSync(target, bytes);
      saved.push(target);
    } catch (e) {
      logToFile(`Failed to save attachment ${name}: ${e?.message}`);
    }
  }
  return saved;
}

function formatResult(msg, downloadDir) {
  if (msg.mode?.taskModeAtSubmit) logToFile("Verified Task mode at submission; response received");
  const body = typeof msg?.text === "string" ? msg.text : "";
  const saved = saveAttachments(msg?.attachments, downloadDir);
  const text = saved.length === 0
    ? body
    : `${body}\n\n[Saved attachments]\n${saved.map((p) => `- ${p}`).join("\n")}`;
  return {
    content: [{ type: "text", text }],
    ...(msg?.ok === false ? { isError: true, _meta: {code: msg.code || 'transport_uncertain'} } : {}),
  };
}

function errorResult(text, code = 'transport_uncertain') {
  return { content: [{ type: "text", text }], isError: true, _meta:{code} };
}

function taskOnlyCommandResult(result, action) {
  if (!result || result.isError || !Array.isArray(result.content)) return result;
  if (action === 'set') {
    return {
      ...result,
      content: [{
        type: 'text',
        text: `${REQUIRED_TASK_MODEL} is selected. Task mode is selected.`,
      }, ...result.content.slice(1)],
    };
  }
  const firstText = result.content.find((block) => block?.type === 'text' && typeof block.text === 'string')?.text || '';
  if (action === 'refresh') {
    return {
      ...result,
      content: [{ type: 'text', text: 'Fresh Task session ready.' }, ...result.content.slice(1)],
    };
  }
  const model = firstText.match(/(?:Already|Model set to)\s+(.+?)(?:\s+with thinking level|\.)/i)?.[1]?.trim();
  return {
    ...result,
    content: [{
      type: 'text',
      text: model ? `${firstText.startsWith('Already') ? 'Model already set to' : 'Model set to'} ${model}. Task mode is selected.`
        : 'Model command completed. Task mode is selected.',
    }, ...result.content.slice(1)],
  };
}

function isCarbonModelRequest(value) {
  const normalized = String(value || '').toLowerCase().replace(/[\s_]+/g, ' ').trim();
  return !normalized || normalized.includes('carbon') || /code\s*(?:&|and)\s*complex work/.test(normalized);
}

// ── Session and request ids ────────────────────────────────────

logToFile("Server process starting...");

const SESSION_ID = `sess_${Date.now()}_${crypto.randomUUID()}`;
logToFile(`Session id: ${SESSION_ID}`);

let requestCounter = 0;
function makeRequestId() {
  requestCounter++;
  return `req_${process.pid.toString(36)}_${Date.now().toString(36)}_${requestCounter.toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

// ── Process safety ─────────────────────────────────────────────

let crashing = false;
process.on("uncaughtException", (err) => {
  if (crashing) return;
  crashing = true;
  logToFile(`Uncaught exception: ${err?.stack || err}`);
  try {
    console.error("[Bridge] Uncaught exception:", err);
  } catch {}
  if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
    process.exit(0);
  }
});
process.on("unhandledRejection", (err) => {
  logToFile(`Unhandled rejection: ${err?.stack || err}`);
});

// ── Bridge connection state ────────────────────────────────────

let wss = null;
let proxyMode = false;
let proxySocket = null;
let proxyReconnectTimer = null;
let proxyFailures = 0;
let chromeClient = null;

// MCP-originated requests waiting for a result. Entries with `origin` belong
// to a proxy MCP server and are relayed back over that socket; entries with
// `resolve` belong to this process.
const pending = new Map();        // requestId -> { resolve, origin, timer, downloadDir }
const proxyPending = new Map();   // requestId -> { resolve, timer, downloadDir }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(condition, tries, delayMs) {
  for (let i = 0; i < tries; i++) {
    if (condition()) return true;
    await sleep(delayMs);
  }
  return condition();
}

function sendToOrigin(origin, requestId, message) {
  if (!origin || origin.readyState !== WebSocket.OPEN) return;
  try {
    origin.send(JSON.stringify({ type: "response", requestId, ...message }));
  } catch {}
}

function failAllPendingForOrigin(origin, text) {
  for (const [id, entry] of [...pending]) {
    if (entry.origin !== origin) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    sendToOrigin(origin, id, { ok: false, text });
  }
}

function failAllPending(text) {
  for (const [id, entry] of [...pending]) {
    clearTimeout(entry.timer);
    pending.delete(id);
    if (entry.origin) {
      sendToOrigin(entry.origin, id, { ok: false, text });
    } else if (entry.resolve) {
      entry.resolve(errorResult(text));
    }
  }
}

// ── Proxy mode (another process owns the bridge port) ──────────

function connectToExistingBridge() {
  if (proxyMode && proxySocket && proxySocket.readyState <= WebSocket.OPEN) return;
  proxyMode = true;
  try {
    const ws = new WebSocket(PROXY_URL, { maxPayload: 128 * 1024 * 1024 });
    proxySocket = ws;

    ws.on("open", () => {
      proxyFailures = 0;
      logToFile("Connected to existing bridge as MCP proxy");
      ws.send(JSON.stringify({ action: "identify", role: "mcp", sessionId: SESSION_ID, ...(pair ? {key:pair.key} : {}) }));
    });

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!msg.requestId) return;
        const entry = proxyPending.get(msg.requestId);
        if (!entry) {
          logToFile(`Proxy ignoring response for unknown request ${msg.requestId}`);
          return;
        }
        if (msg.type === "progress") {
          entry.timer.refresh();
          entry.reportProgress?.(msg.phase,msg.tabId,msg.conversationUrl);
          return;
        }
        clearTimeout(entry.timer);
        proxyPending.delete(msg.requestId);
        entry.resolve(formatResult(msg, entry.downloadDir));
      } catch (e) {
        logToFile(`Proxy parse error: ${e?.message}`);
      }
    });

    ws.on("close", () => {
      proxySocket = null;
      proxyFailures++;
      for (const [id, entry] of [...proxyPending]) {
        clearTimeout(entry.timer);
        proxyPending.delete(id);
        entry.resolve(errorResult("Error: Bridge connection closed before the request completed."));
      }
      if (proxyFailures >= 5) {
        proxyFailures = 0;
        if (!PROXY_ONLY && !MANAGE_LOCAL_OWNER) {
          proxyMode = false;
          logToFile("Proxy lost the owner bridge; attempting to become the owner");
          startWebSocketServer();
          return;
        }
        logToFile("Proxy-only mode: owner unavailable, still retrying");
      }
      logToFile("MCP proxy connection closed, retrying in 2s...");
      if (!proxyReconnectTimer) {
        proxyReconnectTimer = setTimeout(() => {
          proxyReconnectTimer = null;
          connectToExistingBridge();
        }, 2000);
      }
    });

    ws.on("error", (err) => {
      logToFile(`MCP proxy socket error: ${err?.message}`);
      if (MANAGE_LOCAL_OWNER && err.code === "ECONNREFUSED" && proxyFailures === 0) {
        // Agent sessions can end while another client is waiting for a browser reply.
        const owner = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
          env: { ...process.env, GEMINI_BRIDGE_DAEMON: "1" },
          detached: true, stdio: "ignore", windowsHide: true,
        });
        owner.on("error", error => logToFile(`Could not start local owner: ${error.message}`));
        owner.unref();
      }
    });
  } catch (e) {
    logToFile(`MCP proxy connect failed: ${e?.message}`);
    if (!proxyReconnectTimer) {
      proxyReconnectTimer = setTimeout(() => {
        proxyReconnectTimer = null;
        connectToExistingBridge();
      }, 2000);
    }
  }
}

// ── Owner mode ─────────────────────────────────────────────────

function startWebSocketServer() {
  wss = new WebSocketServer({
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    maxPayload: 128 * 1024 * 1024,
  });

  wss.on("listening", () => {
    logToFile(`WebSocket server listening on ${BRIDGE_HOST}:${BRIDGE_PORT} (owner mode)`);
  });

  wss.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      if (DAEMON) {
        logToFile(`Daemon: port ${BRIDGE_PORT} is already owned by another process; exiting`);
        try { wss.close(); } catch {}
        wss = null;
        setTimeout(() => process.exit(0), 100);
        return;
      }
      logToFile(`Port ${BRIDGE_PORT} busy - switching to MCP proxy mode`);
      try { wss.close(); } catch {}
      wss = null;
      connectToExistingBridge();
    } else {
      logToFile(`WebSocket server error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
    }
  });

  wss.on("connection", (ws, req) => {
    const remote = req.socket.remoteAddress || "";
    const loopback = remote === "127.0.0.1"
      || remote === "::1"
      || remote === "::ffff:127.0.0.1"
      || remote === "localhost";
    if (!loopback && process.env.GEMINI_BRIDGE_ALLOW_REMOTE !== "1") {
      logToFile(`Rejected non-loopback WebSocket client: ${remote}`);
      ws.close(1008, "loopback only");
      return;
    }
    attachConnectionHandlers(ws);
  });
}

function attachConnectionHandlers(ws) {
  logToFile("New WebSocket client connected");
  let role = null;

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      logToFile(`Parse error: ${e?.message}`);
      return;
    }

    if (pair && (msg.action === 'identify' ? msg.key !== pair.key : !role)) {
      ws.close(1008,'unpaired client');
      return;
    }
    if (msg.action === "identify") {
      role = msg.role || "unknown";
      if (role === "extension") {
        if (pair && (msg.instance !== pair.instance || msg.key !== pair.key || msg.protocol !== 1 || (chromeClient?.readyState === WebSocket.OPEN && chromeClient !== ws))) {
          handshakeIssue = msg.protocol !== 1 ? 'protocol_incompatible' : 'instance_rejected';
          ws.close(1008, handshakeIssue);
          return;
        }
        if (!pair && msg.version !== extensionVersion) {
          ws.close(1008, "Reload the account-checked Gemini Web Bridge extension");
          return;
        }
        handshakeIssue = null;
        chromeClient = ws;
        logToFile(`Registered extension client (version ${msg.version || "unknown"})`);
        console.error("[Bridge] Extension connected");
      } else {
        logToFile(`Registered ${role} client (session ${msg.sessionId || "unknown"})`);
      }
      return;
    }

    if (msg.action === "ping") return;

    const forwardable = ["ask", "readTurn", "setMode", "newChat", "refreshChat", "status", "abort", "sessionEnd"];
    if (forwardable.includes(msg.action)) {
      if (!chromeClient || chromeClient.readyState !== WebSocket.OPEN) {
        logToFile(`Cannot forward ${msg.action}: extension not connected`);
        if (ws !== chromeClient) {
          ws.send(JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: false,
            code: handshakeIssue || 'extension_disconnected',
            text: handshakeIssue || "Error: Chrome extension not connected. Open a Gemini page with the extension loaded.",
          }));
        }
        return;
      }

      // Requests from another MCP server are tracked here so the extension's
      // reply can be routed back to that exact socket.
      if (ws !== chromeClient && msg.requestId) {
        const existing = pending.get(msg.requestId);
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(() => {
          pending.delete(msg.requestId);
          sendToOrigin(ws, msg.requestId, {
            ok: false,
            text: "Error: request timed out while waiting for Gemini.",
          });
        }, ASK_TIMEOUT_MS);
        pending.set(msg.requestId, { resolve: null, origin: ws, timer, downloadDir: null, acceptsProgress: msg.acceptsProgress });
      }

      logToFile(`Forwarding ${msg.action} to extension (req: ${msg.requestId || "-"})`);
      chromeClient.send(JSON.stringify(msg), (err) => {
        if (err) {
          logToFile(`Error forwarding: ${err.message}`);
          const entry = msg.requestId ? pending.get(msg.requestId) : null;
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(msg.requestId);
            sendToOrigin(ws, msg.requestId, { ok: false, text: `Error sending to extension: ${err.message}` });
          }
        }
      });
      return;
    }

    // Everything else with a requestId is a reply from the extension.
    const requestId = msg.requestId;
    const entry = requestId ? pending.get(requestId) : null;
    if (msg.type === "progress") {
      if (ws === chromeClient && entry) {
        entry.timer.refresh();
        if (entry.origin && entry.acceptsProgress) sendToOrigin(entry.origin, requestId, { type: "progress", phase: msg.phase, tabId:msg.tabId, conversationUrl:msg.conversationUrl });
        else entry.reportProgress?.(msg.phase,msg.tabId,msg.conversationUrl);
      }
      return;
    }
    if (!entry) {
      logToFile(`No matching pending request (reqId: ${requestId}, open=${pending.size}, ok=${msg.ok})`);
      return;
    }

    clearTimeout(entry.timer);
    pending.delete(requestId);
    logToFile(`Response for ${requestId} (ok=${msg.ok}, ${msg.text?.length ?? 0} chars, origin=${!!entry.origin})`);

    if (entry.origin) {
      sendToOrigin(entry.origin, requestId, {
        ok: msg.ok !== false,
        code: msg.code,
        text: msg.text || "",
        attachments: msg.attachments || [],
        mode: msg.mode || null,
        elapsedMs: msg.elapsedMs,
        tabId: msg.tabId,
      });
    } else if (entry.resolve) {
      logToFile(`MCP response (${msg.text?.length ?? 0} chars) for req ${requestId}`);
      entry.resolve(formatResult(msg, entry.downloadDir));
    }
  });

  ws.on("close", () => {
    logToFile("WebSocket client disconnected");
    if (chromeClient === ws) {
      chromeClient = null;
      logToFile("chromeClient set to null");
      failAllPending("Error: Chrome extension disconnected before the request completed.");
    }
    failAllPendingForOrigin(ws, "Error: MCP proxy disconnected before the request completed.");
  });

  ws.on("error", (err) => {
    logToFile(`WebSocket error: ${err?.message}`);
    // The close handler needs the socket identity to release blocked callers into recovery.
  });
}

// ── One-shot command helper ────────────────────────────────────

async function sendBridgeCommand(action, payload, timeoutMs = COMMAND_TIMEOUT_MS) {
  if (proxyMode) {
    await waitFor(() => proxySocket && proxySocket.readyState === WebSocket.OPEN, 20, 500);
    if (!proxySocket || proxySocket.readyState !== WebSocket.OPEN) {
      return errorResult("Error: Gemini bridge proxy is not connected.");
    }
    const requestId = makeRequestId();
    logToFile(`Proxy send ${action} req ${requestId} timeout=${timeoutMs}`);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        proxyPending.delete(requestId);
        logToFile(`Proxy timeout ${action} req ${requestId}`);
        resolve(errorResult(`Error: Request timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      proxyPending.set(requestId, { resolve, timer, downloadDir: null });
      proxySocket.send(JSON.stringify({ action, requestId, ...payload }), (err) => {
        if (!err) return;
        clearTimeout(timer);
        proxyPending.delete(requestId);
        resolve(errorResult(`Error sending to bridge: ${err.message}`));
      });
    });
  }

  await waitFor(() => chromeClient && chromeClient.readyState === WebSocket.OPEN, 20, 1000);
  if (!chromeClient || chromeClient.readyState !== WebSocket.OPEN) {
    return errorResult("Error: Chrome extension not connected. Open a Gemini page with the extension loaded.");
  }

  const requestId = makeRequestId();
  logToFile(`Local send ${action} req ${requestId} timeout=${timeoutMs}`);
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      logToFile(`Local timeout ${action} req ${requestId}`);
      resolve(errorResult(`Error: Request timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    pending.set(requestId, { resolve, timer, origin: null, downloadDir: null });
    chromeClient.send(JSON.stringify({ action, requestId, ...payload }), (err) => {
      if (!err) return;
      clearTimeout(timer);
      pending.delete(requestId);
      logToFile(`Local send error ${action} req ${requestId}: ${err.message}`);
      resolve(errorResult(`Error sending to extension: ${err.message}`));
    });
  });
}

// Keep connections alive.
setInterval(() => {
  if (chromeClient && chromeClient.readyState === WebSocket.OPEN) chromeClient.ping();
}, 15_000).unref?.();

// ── MCP server ─────────────────────────────────────────────────

const server = new Server(
  { name: "gemini-web-bridge", version: "1.5.24" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  logToFile("ListToolsRequest called by MCP client");
  return {
    tools: [
      { name:'cancel_project_observation', description:'Cancel this calling session after explicit user cancellation.', inputSchema:{type:'object',properties:{}} },
      { name:'recover_project_turn', description:'Read a previously submitted dedicated project answer without resubmitting.', inputSchema:{type:'object',properties:{binding_id:{type:'string'}},required:['binding_id']} },
      {
        name: "ask_gemini_web",
        description:
          "Send a prompt in verified Gemini Task mode in the logged-in browser session. Optionally upload local files and save files Gemini returns.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "The prompt to send to Gemini",
            },
            binding_id: {
              type: "string",
              description: "Unique project binding UUID included in the prompt. Enables read-only recovery after a bridge restart.",
            },
            files: {
              type: "array",
              items: { type: "string" },
              description: "Optional local file paths to upload with the prompt.",
            },
            download_dir: {
              type: "string",
              description: "Optional local directory where returned attachments should be saved. Defaults to the OS temp folder.",
            },
            model: {
              type: "string",
              description: "Compatibility field. Carbon is mandatory for every Task request. Omit this field or set it to Carbon.",
            },
          },
          required: ["prompt"],
        },
      },
      {
        name: "set_gemini_model",
        description:
          "Select Carbon in Gemini's own model selector. Carbon and Task mode are mandatory. Other models are rejected.",
        inputSchema: {
          type: "object",
          properties: {
            model: {
              type: "string",
              description: "Compatibility field. Use Carbon or omit it. Other models are rejected.",
            },
          },
        },
      },
      {
        name: "new_gemini_chat",
        description:
          "Start a fresh Gemini chat for this MCP session. Later prompts from this session stay in that chat, isolated from other sessions.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "refresh_gemini_chat",
        description:
          "Recover a stuck or timed-out Gemini Task tab, then force Carbon and Task mode. Set reload_page to false to skip the reload. Returns only after recovery finishes.",
        inputSchema: {
          type: "object",
          properties: {
            model: { type: "string", description: "Compatibility field. Use Carbon or omit it. Other models are rejected." },
            reload_page: {
              type: "boolean",
              description: "Reload the page itself. Defaults to true; set false for a faster new-chat-only refresh.",
            },
          },
        },
      },
      {
        name: "get_bridge_status",
        description:
          "Report bridge health: extension connection, owner/proxy mode, this session id, its Gemini Task tab, active model, Task state, and whether the tab is busy.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
    ],
  };
});

function progressReporter(request, extra, requestId) {
  const progressToken = request.params._meta?.progressToken;
  let progress = 0;
  return (phase,tabId,conversationUrl) => {
    if (progressToken === undefined) return;
    void extra.sendNotification({ method: "notifications/progress",
      params: { progressToken, progress: ++progress, message: pair ? JSON.stringify({phase,tabId,conversationUrl}) : phase },
    }).catch(err => logToFile(`Could not relay progress for ${requestId}: ${err.message}`));
  };
}

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  logToFile(`CallToolRequest: ${request.params.name}`);

  if (request.params.name === "cancel_project_observation") {
    return sendBridgeCommand("abort",{sessionId:SESSION_ID,reason:'Explicit user cancellation'},5000);
  }
  if (request.params.name === "recover_project_turn") {
    const id = request.params.arguments?.binding_id;
    if (!pair || typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return errorResult('Invalid dedicated binding');
    const requestId = 'project_' + id;
    return recoverSubmittedTurn(requestId, id, extra.signal, progressReporter(request, extra, requestId));
  }
  if (request.params.name === "refresh_gemini_chat") {
    const model = typeof request.params.arguments?.model === "string"
      ? request.params.arguments.model.trim() : "";
    const reloadPage = request.params.arguments?.reload_page !== false;
    if (!isCarbonModelRequest(model)) {
      return errorResult(`Carbon is mandatory for Task mode. Requested model "${model}" was rejected.`, 'carbon_required');
    }
    logToFile(`refresh_gemini_chat (model=${REQUIRED_TASK_MODEL} taskOnly=true reload=${reloadPage})`);
    return taskOnlyCommandResult(await sendBridgeCommand("refreshChat", {
      sessionId: SESSION_ID, model: REQUIRED_TASK_MODEL, reloadPage,
    }, REFRESH_TIMEOUT_MS), 'refresh');
  }

  if (request.params.name === "new_gemini_chat") {
    logToFile("new_gemini_chat requested");
    return await sendBridgeCommand("newChat", { sessionId: SESSION_ID }, COMMAND_TIMEOUT_MS);
  }

  if (request.params.name === "get_bridge_status") {
    const result = await sendBridgeCommand("status", { sessionId: SESSION_ID }, 30_000);
    const text = result?.content?.[0]?.text || "";
    try {
      const info = JSON.parse(text);
      const publicInfo = { ...info };
      for (const key of ['activeMode', 'mode']) {
        if (!publicInfo[key] || typeof publicInfo[key] !== 'object') continue;
        publicInfo[key] = { ...publicInfo[key] };
        delete publicInfo[key].thinkingLevel;
        delete publicInfo[key].extendedThinking;
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            sessionId: SESSION_ID,
            bridgeMode: proxyMode ? "proxy" : "owner",
            ...publicInfo,
          }, null, 2),
        }],
        ...(result.isError ? { isError: true, _meta:result._meta } : {}),
      };
    } catch {
      return {
        content: [{
          type: "text",
          text: `sessionId: ${SESSION_ID}\nbridgeMode: ${proxyMode ? "proxy" : "owner"}\n${text}`,
        }],
        ...(result.isError ? { isError: true } : {}),
      };
    }
  }

  if (request.params.name === "set_gemini_model") {
    const model = typeof request.params.arguments?.model === "string"
      ? request.params.arguments.model.trim() : "";
    if (!isCarbonModelRequest(model)) {
      return errorResult(`Carbon is mandatory for Task mode. Requested model "${model}" was rejected.`, 'carbon_required');
    }
    logToFile(`set_gemini_model: model=${REQUIRED_TASK_MODEL} taskOnly=true`);
    return taskOnlyCommandResult(
      await sendBridgeCommand("setMode", { model: REQUIRED_TASK_MODEL, sessionId: SESSION_ID }, COMMAND_TIMEOUT_MS),
      'set',
    );
  }

  if (request.params.name !== "ask_gemini_web") {
    logToFile(`Error: Unknown tool ${request.params.name}`);
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  if (pair && process.platform === 'win32') {
    const {ensure} = await import('./windows-agent.mjs');
    try { await ensure(); } catch (error) { return errorResult(error.message,error.code || 'before_submit'); }
  }
  const prompt = String(request.params.arguments?.prompt ?? "");
  const bindingId = request.params.arguments?.binding_id;
  if (bindingId !== undefined && (typeof bindingId !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(bindingId) || !prompt.includes('bindingId="' + bindingId + '"'))) {
    return errorResult("Invalid project binding marker. Nothing sent.");
  }
  const downloadDir = typeof request.params.arguments?.download_dir === "string"
    ? request.params.arguments.download_dir
    : undefined;
  const requestedModel = typeof request.params.arguments?.model === "string"
    ? request.params.arguments.model.trim() : "";
  if (!isCarbonModelRequest(requestedModel)) {
    return errorResult(`Carbon is mandatory for Task mode. Requested model "${requestedModel}" was rejected.`, 'carbon_required');
  }
  const modeResult = await sendBridgeCommand("setMode", {
    model: REQUIRED_TASK_MODEL, sessionId: SESSION_ID,
  }, COMMAND_TIMEOUT_MS);
  if (modeResult?.isError) return modeResult;

  const requestedFiles = Array.isArray(request.params.arguments?.files)
    ? request.params.arguments.files
    : [];
  const files = [];
  const fileErrors = [];
  let totalFileBytes = 0;
  for (const filePath of requestedFiles) {
    try {
      const abs = path.resolve(String(filePath));
      const stat = fs.statSync(abs);
      if (!stat.isFile()) {
        fileErrors.push(`${filePath}: not a file`);
        continue;
      }
      if (stat.size > 20 * 1024 * 1024) {
        fileErrors.push(`${filePath}: larger than 20 MiB`);
        continue;
      }
      if (totalFileBytes + stat.size > 60 * 1024 * 1024) {
        fileErrors.push(`${filePath}: total upload would exceed 60 MiB`);
        continue;
      }
      totalFileBytes += stat.size;
      files.push({
        name: path.basename(abs),
        mimeType: mimeFromPath(abs),
        data: fs.readFileSync(abs).toString("base64"),
      });
    } catch (e) {
      fileErrors.push(`${filePath}: ${e?.message || "unreadable"}`);
    }
  }
  if (fileErrors.length > 0) {
    return errorResult(`Error reading files:\n${fileErrors.map((e) => `- ${e}`).join("\n")}`);
  }

  const requestId = bindingId && pair ? 'project_' + bindingId : makeRequestId();
  const reportProgress = progressReporter(request, extra, requestId);
  const send = (socket) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      proxyPending.delete(requestId);
      logToFile(`Error: ask ${requestId} timed out after ${ASK_TIMEOUT_MS / 1000}s`);
      resolve(errorResult(
        `Error: No bridge heartbeat for ${ASK_TIMEOUT_MS / 1000}s. The web task may still be running; check it before resubmitting.`
      ));
    }, ASK_TIMEOUT_MS);

    const entry = { resolve, timer, origin: null, downloadDir, reportProgress };
    if (proxyMode) proxyPending.set(requestId, entry);
    else pending.set(requestId, entry);

    socket.send(JSON.stringify({
      action: "ask", prompt, bindingId, requestId, files, sessionId: SESSION_ID, acceptsProgress: true,
    }), (err) => {
      if (!err) return;
      clearTimeout(timer);
      pending.delete(requestId);
      proxyPending.delete(requestId);
      resolve(errorResult(`Error sending to bridge: ${err.message}`));
    });
  });

  async function askOnce(socket) {
    const result = await send(socket);
    if (!result.isError || !bindingId || !['transport_uncertain','submission_uncertain'].includes(result._meta?.code || 'transport_uncertain')) return result;
    logToFile(`Recovering submitted turn for ${requestId} after connection loss`);
    return await recoverSubmittedTurn(requestId, bindingId, extra.signal, reportProgress);
  }

  if (proxyMode) {
    if (!proxySocket || proxySocket.readyState !== WebSocket.OPEN) {
      logToFile("Warning: MCP proxy socket not connected yet, waiting up to 10s...");
      await waitFor(() => proxySocket && proxySocket.readyState === WebSocket.OPEN, 20, 500);
    }
    if (!proxySocket || proxySocket.readyState !== WebSocket.OPEN) {
      return errorResult("Error: Gemini bridge proxy is not connected. Make sure the Chrome extension is loaded and a Gemini tab is open.");
    }
    logToFile(`Proxy sending prompt (${prompt.length} chars) req: ${requestId}`);
    return await askOnce(proxySocket);
  }

  if (!chromeClient) {
    logToFile("Warning: Chrome extension not connected, waiting up to 20s...");
    await waitFor(() => chromeClient && chromeClient.readyState === WebSocket.OPEN, 20, 1000);
  }
  if (!chromeClient) {
    return errorResult("Error: Chrome extension not connected. Open a Gemini page with the extension loaded.");
  }

  logToFile(`Sending prompt (${prompt.length} chars) req: ${requestId}`);
  console.error(`[Bridge] Sending prompt (${prompt.length} chars, req: ${requestId})...`);
  return await askOnce(chromeClient);
});

async function recoverSubmittedTurn(originalRequestId, bindingId, signal, reportProgress) {
  let lastVerified = Date.now();
  let originalUrl;
  let candidate;
  do {
    signal?.throwIfAborted();
    if (pair && process.platform === 'win32') {
      const {ensure} = await import('./windows-agent.mjs');
      await ensure().catch(error => logToFile('Dedicated recovery: ' + error.message));
    }
    const result = await sendBridgeCommand("readTurn", { originalRequestId, bindingId, sessionId: SESSION_ID }, 10_000);
    if (!result.isError) {
      const turn = JSON.parse(result.content[0].text);
      originalUrl = turn.url || originalUrl;
      const phase = turn.state === "running" ? (turn.reason || "running") : turn.state;
      reportProgress(phase, undefined, originalUrl);
      if (turn.state === "action_approval_required" || turn.state === "tool_approval_required") {
        const message = turn.state === "action_approval_required"
          ? "Gemini 等待人工审核敏感操作，请打开原对话"
          : "请在原 Gemini 对话确认 Local Projects 工具 " + turn.reason;
        return errorResult(`${message}：${originalUrl}`, turn.state);
      }
      if (turn.state === "missing") return errorResult(`Result unconfirmed [${originalRequestId}]: no saved checkpoint for this submission. Check the original conversation before resubmitting.`);
      if (turn.state === "ready" && turn.text && turn.text === candidate) {
        logToFile(`Recovered original answer for ${originalRequestId} (${turn.text.length} chars)`);
        return { content: [{ type: "text", text: turn.text }] };
      }
      candidate = turn.state === "ready" ? turn.text : undefined;
      // A blank, idle response after reload is not evidence of ongoing generation.
      if ((turn.state === "running" && turn.reason !== "no_answer") || candidate) lastVerified = Date.now();
    } else {
      reportProgress("reconnecting", undefined, originalUrl);
      candidate = undefined;
    }
    await sleep(3000);
  } while (Date.now() - lastVerified < 5 * 60_000);
  return errorResult(`Result unconfirmed [${originalRequestId}]: could not verify the original answer for 5 minutes. Check ${originalUrl || "the original Gemini conversation"} before resubmitting.`);
}

// ── Shutdown ───────────────────────────────────────────────────

let exiting = false;
function exitOnStdinClose() {
  if (exiting) return;
  exiting = true;
  logToFile("stdin closed — parent MCP client disconnected, exiting");
  try {
    const msg = JSON.stringify({ action: "sessionEnd", sessionId: SESSION_ID });
    if (proxyMode && proxySocket && proxySocket.readyState === WebSocket.OPEN) {
      proxySocket.send(msg);
    } else if (chromeClient && chromeClient.readyState === WebSocket.OPEN) {
      chromeClient.send(msg);
    }
  } catch (e) {
    logToFile(`Could not send sessionEnd: ${e?.message}`);
  }
  setTimeout(() => process.exit(0), 150);
}
if (!DAEMON) {
  process.stdin.on("end", exitOnStdinClose);
  process.stdin.on("close", exitOnStdinClose);
}

if (legacyEndpoint) {
  (await import('./legacy-endpoint.mjs')).startLegacyEndpoint();
} else if (DAEMON) {
  logToFile("Daemon mode: WebSocket owner only");
  startWebSocketServer();
} else if (PROXY_ONLY || MANAGE_LOCAL_OWNER) {
  logToFile(`Proxy-only mode: connecting to ${PROXY_URL}`);
  connectToExistingBridge();
} else {
  startWebSocketServer();
}

if (!DAEMON) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logToFile("MCP server ready on stdio");
  console.error("[Bridge] MCP server ready on stdio");
}
