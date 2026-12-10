#!/usr/bin/env node
/**
 * DSH AG-UI gateway — a DeepSeek Harness Host plugin that exposes the local
 * DSH agent over the AG-UI protocol, so OpenBot and any other AG-UI client
 * can register it as a remote bot.
 *
 * How it works: every POST /run spawns `dsh --profile <profile> --json`,
 * translates the NDJSON run-event stream into AG-UI SSE events, and streams
 * them back. No SDK, no internal DSH APIs — the only contract is the CLI.
 * Zero runtime dependencies; node built-ins only.
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------- config ---

const DEFAULTS = {
  port: 4315,
  host: "0.0.0.0",
  apiKey: "",       // when set, POST /run requires "Authorization: Bearer <key>"
  profile: "headless",
  dshBin: "dsh",
  contextWindowTokens: 1000000,
  maxPromptChars: 60000,
  runTimeoutMs: 0,  // 0 = no timeout
  envFile: "",      // optional KEY=VALUE file merged into the child dsh env
};

function normalizeConfig(config = {}) {
  const c = { ...DEFAULTS, ...config };
  const port = Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("dsh-ag-ui: config.port must be an integer 1-65535");
  const tokens = Number(c.contextWindowTokens);
  if (!Number.isFinite(tokens) || tokens < 4096) throw new Error("dsh-ag-ui: config.contextWindowTokens must be >= 4096");
  return { ...c, port, contextWindowTokens: tokens };
}

// ------------------------------------------------------------ AG-UI I/O ---

const PROTOCOL_VERSION = "1.0";

function event(type, extra) {
  return JSON.stringify({ type, ...extra });
}

function sseHeaders(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}

function send(res, json) {
  res.write(`data: ${json}\n\n`);
}

function capabilities(config) {
  return {
    identity: { name: "DeepSeek Harness", type: "agent", version: PROTOCOL_VERSION },
    transport: { streaming: true },
    tools: { supported: true, parallelCalls: false, clientProvided: true },
    reasoning: { supported: true, streaming: true },
    custom: {
      // Tell OpenBot to send its standing role and tool guidance as context
      // entries (we hand them to the model inside the flattened prompt).
      "openbot.runGuidance": { version: 1 },
      "openbot.contextWindow": { tokens: config.contextWindowTokens },
    },
  };
}

// ------------------------------------------------- prompt flattening ------

/**
 * headless takes one task string. Flatten the AG-UI message history into a
 * labeled transcript, systems first, capped to config.maxPromptChars.
 */
function flattenPrompt(messages, config) {
  const labels = { system: "System", developer: "System", user: "User", assistant: "Assistant", tool: "Tool result" };
  const parts = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (typeof m.content === "string" && m.content.trim()) {
      parts.push(`[${labels[m.role] ?? m.role}]: ${m.content.trim()}`);
    }
  }
  let text = parts.join("\n\n");
  if (text.length > config.maxPromptChars) text = "…(earlier messages cut)…\n" + text.slice(-config.maxPromptChars);
  return text;
}

// ---------------------------------------------------- run translation -----

/**
 * Translate the dsh --json NDJSON stream into AG-UI events on the SSE response.
 * Returns a promise that settles when the child exits.
 */
function childEnv(config) {
  if (!config.envFile) return process.env;
  const env = { ...process.env };
  try {
    for (const line of readFileSync(config.envFile, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch {
    // A missing or unreadable envFile is not fatal; the child falls back to the inherited env.
  }
  return env;
}

function runDshTask(prompt, config, res, threadId, runId) {
  return new Promise((resolve) => {
    const child = spawn(config.dshBin, ["--profile", config.profile, "--json", prompt], {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv(config),
    });

    let textMsgId = null;
    let reasonMsgId = null;
    const openTools = new Map(); // toolCallId -> started
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (textMsgId) send(res, event("TEXT_MESSAGE_END", { messageId: textMsgId }));
      if (reasonMsgId) send(res, event("REASONING_END", { messageId: reasonMsgId }));
      for (const id of openTools.keys()) send(res, event("TOOL_CALL_END", { toolCallId: id }));
      resolve(payload);
    };

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        handleEvent(ev);
      }
    });

    function openText() {
      if (!textMsgId) {
        textMsgId = randomUUID();
        send(res, event("TEXT_MESSAGE_START", { role: "assistant", messageId: textMsgId }));
      }
      return textMsgId;
    }

    function openReasoning() {
      if (!reasonMsgId) {
        reasonMsgId = randomUUID();
        send(res, event("REASONING_START", { messageId: reasonMsgId }));
        send(res, event("REASONING_MESSAGE_START", { role: "assistant", messageId: reasonMsgId }));
      }
      return reasonMsgId;
    }

    function handleEvent(ev) {
      switch (ev.type) {
        case "session":
          send(res, event("CUSTOM", { name: "dsh.session", value: { sessionId: ev.sessionId } }));
          break;
        case "thinking":
          send(res, event("REASONING_MESSAGE_CONTENT", { messageId: openReasoning(), delta: ev.text ?? "" }));
          break;
        case "text":
          send(res, event("TEXT_MESSAGE_CONTENT", { messageId: openText(), delta: ev.text ?? "" }));
          break;
        case "tool_call":
          send(res, event("TOOL_CALL_START", { messageId: openText(), toolCallId: ev.callId, toolCallName: ev.tool ?? "" }));
          send(res, event("TOOL_CALL_ARGS", { toolCallId: ev.callId, delta: JSON.stringify(ev.input ?? {}) }));
          send(res, event("TOOL_CALL_END", { toolCallId: ev.callId }));
          openTools.delete(ev.callId);
          break;
        case "tool_result":
          send(res, event("TOOL_CALL_RESULT", { messageId: randomUUID(), toolCallId: ev.callId ?? "", content: ev.result ?? "" }));
          break;
        case "final": {
          openText();
          // Close open messages first, then the terminal run event. headless
          // reports failure as reason: { kind: "error", error: {...} }.
          const err = ev.reason && ev.reason.kind === "error" ? ev.reason.error : null;
          if (err) {
            finish(null);
            send(res, event("RUN_ERROR", { message: String(err.message ?? "run failed"), code: err.code ?? "RUN_ERROR" }));
          } else {
            finish(null);
            send(res, event("RUN_FINISHED", { result: { outcome: "success" } }));
          }
          break;
        }
        default:
          break; // status / turn markers: nothing AG-UI needs
      }
    }

    child.stderr.on("data", () => {}); // diagnostics: ignore, headless logs to stderr only
    child.on("error", (err) => {
      send(res, event("RUN_ERROR", { message: `failed to start ${config.dshBin}: ${err.message}`, code: "SPAWN_ERROR" }));
      finish(null);
    });
    child.on("close", (code) => {
      // The final event normally closes the run; a close without one means dsh
      // died early, so emit the terminal event here.
      if (!settled) {
        if (textMsgId) send(res, event("TEXT_MESSAGE_END", { messageId: textMsgId }));
        send(res, event("RUN_ERROR", { message: `dsh exited with code ${code}`, code: "RUN_ERROR" }));
        finish(null);
      }
    });

    if (config.runTimeoutMs > 0) {
      setTimeout(() => {
        if (!settled) {
          child.kill("SIGKILL");
          send(res, event("RUN_ERROR", { message: "run timed out", code: "TIMEOUT" }));
          finish(null);
        }
      }, config.runTimeoutMs).unref();
    }
  });
}

// ------------------------------------------------------------- handler ----

function authorized(req, config) {
  if (!config.apiKey) return true;
  const header = req.headers.authorization ?? "";
  return header === `Bearer ${config.apiKey}`;
}

function readBody(req, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleRun(req, res, config) {
  sseHeaders(res);
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (err) {
    send(res, event("RUN_ERROR", { message: `invalid request body: ${err.message}`, code: "BAD_REQUEST" }));
    res.end();
    return;
  }
  const threadId = String(input.threadId ?? "");
  const runId = String(input.runId ?? "");
  if (!threadId || !runId) {
    send(res, event("RUN_ERROR", { message: "threadId and runId are required", code: "BAD_REQUEST" }));
    res.end();
    return;
  }
  send(res, event("RUN_STARTED", { threadId, runId, protocolVersion: PROTOCOL_VERSION }));
  const prompt = flattenPrompt(input.messages, config);
  if (!prompt.trim()) {
    send(res, event("RUN_ERROR", { message: "no usable messages in request", code: "BAD_REQUEST" }));
    res.end();
    return;
  }
  await runDshTask(prompt, config, res, threadId, runId);
  res.end();
}

function createServer(config) {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "local"}`);
    if (url.pathname === "/capabilities" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(capabilities(config)));
      return;
    }
    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/run" && req.method === "POST") {
      if (!authorized(req, config)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      handleRun(req, res, config).catch((err) => {
        try { send(res, event("RUN_ERROR", { message: err.message, code: "INTERNAL" })); } catch {}
        try { res.end(); } catch {}
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
}

// ------------------------------------------------------------ lifecycle ---

/**
 * Host plugin entry. Starts the gateway server and registers its cleanup with
 * the plugin context.
 */
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const server = createServer(cfg);
  const started = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve(server));
  });

  ctx.effect(() => started, () => {
    return new Promise((resolve) => server.close(() => resolve()));
  });

  return { server, config: cfg };
}

// Standalone boot: `node index.js` starts the gateway with defaults or DSH_AGUI_* env overrides.
if (process.argv[1] && process.argv[1].endsWith("index.js")) {
  const fromEnv = {
    port: process.env.DSH_AGUI_PORT,
    host: process.env.DSH_AGUI_HOST,
    apiKey: process.env.DSH_AGUI_API_KEY,
    profile: process.env.DSH_AGUI_PROFILE,
    dshBin: process.env.DSH_AGUI_DSH_BIN,
    contextWindowTokens: process.env.DSH_AGUI_CONTEXT_WINDOW_TOKENS,
    envFile: process.env.DSH_AGUI_ENV_FILE,
  };
  const cfg = normalizeConfig(Object.fromEntries(Object.entries(fromEnv).filter(([, v]) => v !== undefined)));
  const server = createServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    process.stdout.write(`dsh-ag-ui gateway listening on http://${cfg.host}:${cfg.port}\n`);
  });
}