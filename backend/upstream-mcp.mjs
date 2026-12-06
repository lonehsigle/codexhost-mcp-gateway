/**
 * Upstream MCP client engine (zero external dependencies, pure Node 22).
 *
 * Supports:
 * - `stdio`: spawns child process with NDJSON & Content-Length framing, caches initialized sessions,
 *   auto-cleans on config change or dispose.
 * - `http` (Streamable HTTP): JSON & SSE response parsing, `mcp-session-id` tracking.
 * - `sse` (Legacy MCP SSE): connects to SSE stream to discover message endpoint, or falls back to direct POST.
 */

import { spawn } from "node:child_process";
import { hasExplicitAuthHeader } from "./oauth.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "codexhost-mcp-gateway", version: PLUGIN_VERSION };
const DEFAULT_TIMEOUT_MS = 20_000;

export class UpstreamAuthRequiredError extends Error {
  constructor(message, wwwAuthenticate = "") {
    super(message);
    this.name = "UpstreamAuthRequiredError";
    this.code = "AUTH_REQUIRED";
    this.wwwAuthenticate = wwwAuthenticate || "";
  }
}

function configFingerprint(upstream) {
  return JSON.stringify({
    transport: upstream.transport,
    command: upstream.command,
    args: upstream.args,
    cwd: upstream.cwd,
    env: upstream.env,
    url: upstream.url,
    headers: upstream.headers,
  });
}

function parseSseDataBlocks(rawText) {
  const messages = [];
  const blocks = String(rawText ?? "").split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE comments/pings
    }
  }
  return messages;
}

class StdioMcpConnection {
  constructor(upstream) {
    this.upstream = upstream;
    this.fingerprint = configFingerprint(upstream);
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = Buffer.alloc(0);
    this.stderrTail = "";
    this.initialized = false;
    this.initPromise = null;
    this.closed = false;
  }

  async ensureReady(timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.closed) throw new Error("Connection closed");
    if (this.initialized && this.proc && this.proc.exitCode === null) return;
    if (!this.initPromise) {
      this.initPromise = this.#startAndInit(timeoutMs).finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async #startAndInit(timeoutMs) {
    const cmd = String(this.upstream.command ?? "").trim();
    if (!cmd) throw new Error("Missing stdio command");
    const args = Array.isArray(this.upstream.args) ? this.upstream.args.map(String) : [];
    const env = {
      ...process.env,
      ...(this.upstream.env && typeof this.upstream.env === "object" ? this.upstream.env : {}),
    };
    const spawnOpts = {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.upstream.cwd ? { cwd: this.upstream.cwd } : {}),
    };

    const proc = spawn(cmd, args, spawnOpts);
    this.proc = proc;

    proc.stdout.on("data", (chunk) => this.#onStdout(chunk));
    proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    proc.on("error", (err) => {
      this.#rejectAll(new Error(`stdio spawn error (${cmd}): ${err.message}`));
    });
    proc.on("exit", (code, signal) => {
      this.initialized = false;
      this.proc = null;
      const detail = this.stderrTail.trim() ? ` | stderr: ${this.stderrTail.trim().slice(-300)}` : "";
      this.#rejectAll(new Error(`stdio MCP exited (code=${code}, signal=${signal})${detail}`));
    });

    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      timeoutMs,
    );
    this.notify("notifications/initialized", {});
    this.initialized = true;
  }

  #onStdout(chunk) {
    this.stdoutBuf = Buffer.concat([this.stdoutBuf, chunk]);
    while (this.stdoutBuf.length > 0) {
      const asStr = this.stdoutBuf.toString("utf8");
      // Support Content-Length framed responses if an upstream uses LSP-style framing
      if (/^Content-Length:\s*\d+/i.test(asStr)) {
        const headerEnd = this.stdoutBuf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = this.stdoutBuf.subarray(0, headerEnd).toString("utf8");
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        const len = match ? Number(match[1]) : 0;
        const total = headerEnd + 4 + len;
        if (this.stdoutBuf.length < total) return;
        const body = this.stdoutBuf.subarray(headerEnd + 4, total).toString("utf8");
        this.stdoutBuf = this.stdoutBuf.subarray(total);
        this.#dispatchLine(body);
        continue;
      }

      const nlIndex = this.stdoutBuf.indexOf(0x0a);
      if (nlIndex === -1) return;
      const line = this.stdoutBuf.subarray(0, nlIndex).toString("utf8").trim();
      this.stdoutBuf = this.stdoutBuf.subarray(nlIndex + 1);
      if (line) this.#dispatchLine(line);
    }
  }

  #dispatchLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const entry = this.pending.get(String(msg.id));
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(String(msg.id));
    if (msg.error) {
      entry.reject(new Error(msg.error.message || `MCP error ${msg.error.code ?? ""}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    this.proc.stdin.write(`${payload}\n`);
  }

  request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(new Error("stdio MCP process is not running"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`stdio MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  #rejectAll(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  dispose() {
    this.closed = true;
    this.initialized = false;
    this.#rejectAll(new Error("stdio MCP connection disposed"));
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      try {
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Ignore
            }
          }
        }, 1500).unref();
      } catch {
        // Ignore
      }
    }
  }
}

class HttpMcpConnection {
  constructor(upstream, getOAuthToken) {
    this.upstream = upstream;
    this.getOAuthToken = getOAuthToken;
    this.fingerprint = configFingerprint(upstream);
    this.sessionId = null;
    this.initialized = false;
    this.nextId = 1;
  }

  async #headers(forceRefresh = false) {
    const out = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...(this.upstream.headers && typeof this.upstream.headers === "object"
        ? this.upstream.headers
        : {}),
    };
    if (!hasExplicitAuthHeader(out) && typeof this.getOAuthToken === "function") {
      const token = await this.getOAuthToken(this.upstream.id, { forceRefresh });
      if (token) {
        out.Authorization = `Bearer ${token}`;
      }
    }
    if (this.sessionId) {
      out["mcp-session-id"] = this.sessionId;
    }
    return out;
  }

  async ensureReady(timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.initialized) return;
    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      timeoutMs,
    );
    await this.notify("notifications/initialized", {}, Math.min(timeoutMs, 5000));
    this.initialized = true;
  }

  async notify(method, params, timeoutMs = 5000) {
    const url = String(this.upstream.url ?? "").trim();
    if (!url) return;
    try {
      await fetch(url, {
        method: "POST",
        headers: await this.#headers(false),
        body: JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Best-effort notification
    }
  }

  async request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS, allowRetryOn401 = true) {
    const url = String(this.upstream.url ?? "").trim();
    if (!url) throw new Error("Missing HTTP MCP URL");
    const id = this.nextId++;
    const res = await fetch(url, {
      method: "POST",
      headers: await this.#headers(false),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (res.status === 401) {
      if (
        allowRetryOn401 &&
        !hasExplicitAuthHeader(this.upstream.headers) &&
        typeof this.getOAuthToken === "function"
      ) {
        const refreshed = await this.getOAuthToken(this.upstream.id, { forceRefresh: true });
        if (refreshed) {
          this.sessionId = null;
          return this.request(method, params, timeoutMs, false);
        }
      }
      const wwwAuth = res.headers.get("www-authenticate") || "";
      throw new UpstreamAuthRequiredError(
        `Upstream MCP "${this.upstream.name}" requires OAuth authorization (HTTP 401). Please sign in via MCP Unified Gateway.`,
        wwwAuth,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 240)}`);
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    let msg = null;
    if (contentType.includes("text/event-stream")) {
      const events = parseSseDataBlocks(text);
      msg = events.find((e) => e && String(e.id) === String(id)) ?? events.at(-1) ?? null;
    } else if (text.trim()) {
      const parsed = JSON.parse(text);
      msg = Array.isArray(parsed)
        ? parsed.find((e) => e && String(e.id) === String(id)) ?? parsed[0]
        : parsed;
    }

    if (!msg) {
      throw new Error(`Empty MCP response from ${url}`);
    }
    if (msg.error) {
      throw new Error(msg.error.message || `MCP error ${msg.error.code ?? ""}`);
    }
    return msg.result;
  }

  dispose() {
    this.initialized = false;
    this.sessionId = null;
  }
}

export class UpstreamMcpManager {
  constructor({ getOAuthToken } = {}) {
    this.getOAuthToken = getOAuthToken;
    this.connections = new Map();
  }

  #getConnection(upstream) {
    const fp = configFingerprint(upstream);
    const existing = this.connections.get(upstream.id);
    if (existing && existing.fingerprint === fp) {
      return existing;
    }
    if (existing) {
      existing.dispose();
      this.connections.delete(upstream.id);
    }
    const conn =
      upstream.transport === "stdio"
        ? new StdioMcpConnection(upstream)
        : new HttpMcpConnection(upstream, this.getOAuthToken);
    this.connections.set(upstream.id, conn);
    return conn;
  }

  evict(upstreamId) {
    const existing = this.connections.get(upstreamId);
    if (existing) {
      existing.dispose();
      this.connections.delete(upstreamId);
    }
  }

  async probeAndListTools(upstream) {
    const timeoutMs = Number(upstream.timeoutMs) > 0 ? Number(upstream.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const conn = this.#getConnection(upstream);
    try {
      await conn.ensureReady(timeoutMs);
      const result = await conn.request("tools/list", {}, timeoutMs);
      const rawTools = Array.isArray(result?.tools) ? result.tools : [];
      return rawTools
        .filter((item) => item && typeof item.name === "string" && item.name.trim())
        .map((item) => ({
          name: item.name.trim(),
          description: typeof item.description === "string" ? item.description : "",
          inputSchema:
            item.inputSchema && typeof item.inputSchema === "object"
              ? item.inputSchema
              : { type: "object", properties: {} },
        }));
    } catch (err) {
      // Drop broken connection so next probe starts fresh
      this.evict(upstream.id);
      throw err;
    }
  }

  async callTool(upstream, toolName, args = {}) {
    const timeoutMs = Number(upstream.timeoutMs) > 0 ? Number(upstream.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const conn = this.#getConnection(upstream);
    try {
      await conn.ensureReady(timeoutMs);
      const result = await conn.request(
        "tools/call",
        {
          name: toolName,
          arguments: args && typeof args === "object" ? args : {},
        },
        timeoutMs,
      );
      return result;
    } catch (err) {
      this.evict(upstream.id);
      throw err;
    }
  }

  dispose() {
    for (const conn of this.connections.values()) {
      conn.dispose();
    }
    this.connections.clear();
  }
}
