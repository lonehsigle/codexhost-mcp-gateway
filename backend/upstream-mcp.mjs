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
import { access, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandUserHomePlaceholder, resolveEnvPlaceholders } from "../shared/models.mjs";
import { readBoundedText } from "./http-utils.mjs";
import { hasExplicitAuthHeader } from "./oauth.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "codexhost-mcp-gateway", version: PLUGIN_VERSION };
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_HTTP_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 16 * 1024 * 1024;

function isLocalAbsoluteFilePath(value) {
  const s = String(value ?? "").trim();
  if (!s || s.startsWith("-")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  return process.platform !== "win32" && path.isAbsolute(s) && s.length > 1;
}

/**
 * Preflight check for stdio upstream configs:
 * - Expands VS Code `${userHome}` placeholders into local paths
 * - Validates absolute executable path, optional `cwd`, and referenced absolute script/config paths in `args`
 *   so users see clear, actionable diagnostics instead of cryptic spawn ENOENT errors.
 */
export async function preflightStdioConfig(upstream, homeDir = os.homedir(), runtimeEnv = process.env) {
  const resolveVal = (v) => resolveEnvPlaceholders(expandUserHomePlaceholder(String(v ?? ""), homeDir), runtimeEnv);
  const cmd = resolveVal(upstream?.command).trim();
  if (!cmd) {
    throw new Error("Missing stdio command");
  }
  const args = (Array.isArray(upstream?.args) ? upstream.args : []).map((a) => resolveVal(a));
  const cwd = upstream?.cwd ? resolveVal(upstream.cwd).trim() : "";
  const env = {};
  if (upstream?.env && typeof upstream.env === "object" && !Array.isArray(upstream.env)) {
    for (const [k, v] of Object.entries(upstream.env)) {
      env[k] = resolveVal(v);
    }
  }

  if (path.isAbsolute(cmd)) {
    try {
      await access(cmd);
    } catch {
      throw new Error(`Executable not found at path: ${cmd}`);
    }
  }

  if (cwd) {
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw new Error(`Working directory is not a folder: ${cwd}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Working directory is not a folder")) throw err;
      throw new Error(`Working directory not found: ${cwd}`);
    }
  }

  // Only check absolute paths that clearly look like local script/config files (skipping remote SSH target args)
  const isRemoteSsh = /(?:^|[\\/])ssh(?:\.exe)?$/i.test(cmd);
  if (!isRemoteSsh) {
    for (const arg of args) {
      if (!isLocalAbsoluteFilePath(arg)) continue;
      // Only enforce existence check when argument appears to reference a file (has extension or exists in user home)
      const looksLikeScriptOrConfig = /\.(?:m?js|cjs|ts|py|sh|json|jsonc|ya?ml|toml|exe|bin)$/i.test(arg);
      if (!looksLikeScriptOrConfig) continue;
      try {
        await access(arg);
      } catch {
        throw new Error(`Referenced local file not found in args: ${arg}`);
      }
    }
  }

  return { cmd, args, cwd, env };
}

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
  constructor(upstream, runtimeEnv = process.env) {
    this.upstream = upstream;
    this.runtimeEnv = runtimeEnv || process.env;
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
    const preflight = await preflightStdioConfig(this.upstream, os.homedir(), this.runtimeEnv);
    const cmd = preflight.cmd;
    const args = preflight.args;
    const env = {
      ...this.runtimeEnv,
      ...preflight.env,
    };
    const spawnOpts = {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(preflight.cwd ? { cwd: preflight.cwd } : {}),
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
    if (this.stdoutBuf.length + chunk.length > MAX_STDIO_BUFFER_BYTES) {
      this.stdoutBuf = Buffer.alloc(0);
      this.#rejectAll(new Error(`stdio MCP stdout buffer exceeded ${MAX_STDIO_BUFFER_BYTES} byte limit`));
      this.dispose();
      return;
    }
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
    try {
      this.proc.stdin.write(`${payload}\n`);
    } catch {
      // Ignore broken pipe during shutdown
    }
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
      try {
        this.proc.stdin.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(err instanceof Error ? err : new Error(String(err)));
      }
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
  constructor(upstream, getOAuthToken, runtimeEnv = process.env) {
    this.upstream = upstream;
    this.getOAuthToken = getOAuthToken;
    this.runtimeEnv = runtimeEnv || process.env;
    this.fingerprint = configFingerprint(upstream);
    this.sessionId = null;
    this.initialized = false;
    this.nextId = 1;
  }

  #resolvedUrl() {
    return resolveEnvPlaceholders(String(this.upstream.url ?? "").trim(), this.runtimeEnv);
  }

  #resolvedConfiguredHeaders() {
    const out = {};
    if (this.upstream.headers && typeof this.upstream.headers === "object") {
      for (const [k, v] of Object.entries(this.upstream.headers)) {
        out[k] = resolveEnvPlaceholders(String(v ?? ""), this.runtimeEnv);
      }
    }
    return out;
  }

  async #headers(forceRefresh = false) {
    const configured = this.#resolvedConfiguredHeaders();
    const out = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...configured,
    };
    if (!hasExplicitAuthHeader(configured) && typeof this.getOAuthToken === "function") {
      const token = await this.getOAuthToken(this.upstream.id, { forceRefresh });
      if (token) {
        // Remove any unresolved placeholder Authorization header before applying OAuth Bearer token
        for (const k of Object.keys(out)) {
          if (k.toLowerCase() === "authorization") delete out[k];
        }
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
    const url = this.#resolvedUrl();
    if (!url) return;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: await this.#headers(false),
        body: JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      res.body?.cancel?.().catch(() => {});
    } catch {
      // Best-effort notification
    }
  }

  async request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS, allowRetryOn401 = true) {
    const url = this.#resolvedUrl();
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
      res.body?.cancel?.().catch(() => {});
      if (
        allowRetryOn401 &&
        !hasExplicitAuthHeader(this.#resolvedConfiguredHeaders()) &&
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

    const { text } = await readBoundedText(res, {
      maxBytes: MAX_HTTP_MCP_RESPONSE_BYTES,
      throwOnOverflow: true,
    });

    // Legacy SSE endpoints sometimes reject POST /sse with 404/405; probe GET to surface 401 auth hints accurately
    if (method === "initialize" && (res.status === 404 || res.status === 405)) {
      try {
        const sseHeaders = await this.#headers(false);
        delete sseHeaders["Content-Type"];
        sseHeaders.Accept = "text/event-stream, application/json";
        const getRes = await fetch(url, {
          method: "GET",
          headers: sseHeaders,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
        });
        if (getRes.status === 401) {
          const wwwAuth = getRes.headers.get("www-authenticate") || "";
          getRes.body?.cancel?.().catch(() => {});
          throw new UpstreamAuthRequiredError(
            `Upstream MCP "${this.upstream.name}" requires OAuth authorization (HTTP 401). Please sign in via MCP Unified Gateway.`,
            wwwAuth,
          );
        }
        getRes.body?.cancel?.().catch(() => {});
      } catch (fallbackErr) {
        if (fallbackErr instanceof UpstreamAuthRequiredError) throw fallbackErr;
      }
    }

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
  constructor({ getOAuthToken, runtimeEnv = process.env } = {}) {
    this.getOAuthToken = getOAuthToken;
    this.runtimeEnv = runtimeEnv || process.env;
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
        ? new StdioMcpConnection(upstream, this.runtimeEnv)
        : new HttpMcpConnection(upstream, this.getOAuthToken, this.runtimeEnv);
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
