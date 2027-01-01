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
import { expandUserHomePlaceholder, resolveEnvPlaceholders, sanitizeToolAnnotations } from "../shared/models.mjs";
import { readBoundedText } from "./http-utils.mjs";
import { hasExplicitAuthHeader } from "./oauth.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "codexhost-mcp-gateway", version: PLUGIN_VERSION };
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_HTTP_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_PAGES = 256;
const MAX_TOOL_LIST_BYTES = 16 * 1024 * 1024;
const MAX_DISCOVERED_TOOLS = 10_000;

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

export class UpstreamRpcError extends Error {
  constructor(message, code = null, data = undefined) {
    super(message);
    this.name = "UpstreamRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function configFingerprint(upstream) {
  return JSON.stringify({
    transport: upstream.transport,
    command: upstream.command || "",
    args: upstream.args || [],
    cwd: upstream.cwd || "",
    env: Object.entries(upstream.env || {}).sort(([left], [right]) => left.localeCompare(right)),
    url: upstream.url || "",
    headers: Object.entries(upstream.headers || {}).sort(([left], [right]) => left.localeCompare(right)),
  });
}

function parseSseBlock(block) {
  let eventType = "message";
  const dataLines = [];
  for (const line of String(block ?? "").split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventType = line.slice(6).trim() || "message";
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  return {
    eventType,
    data: dataLines.join("\n"),
  };
}

function parseSseDataBlocks(rawText) {
  const messages = [];
  const blocks = String(rawText ?? "").split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const { data } = parseSseBlock(block);
    const payload = data.trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        for (const item of parsed) messages.push(item);
      } else {
        messages.push(parsed);
      }
    } catch {
      // Ignore non-JSON SSE comments/pings
    }
  }
  return messages;
}

async function readSseUntilRpcMatch(res, targetId, { maxBytes = MAX_HTTP_MCP_RESPONSE_BYTES } = {}) {
  if (!res?.body || typeof res.body.getReader !== "function") {
    const { text } = await readBoundedText(res, { maxBytes, throwOnOverflow: true });
    const events = parseSseDataBlocks(text);
    return events.find((e) => e && String(e.id) === String(targetId)) ?? events.at(-1) ?? null;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let totalBytes = 0;
  let lastMsg = null;
  const targetIdStr = String(targetId);

  const inspectBlock = (block) => {
    const { data } = parseSseBlock(block);
    const payload = data.trim();
    if (!payload || payload === "[DONE]") return null;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return null;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      lastMsg = item;
      if (Object.hasOwn(item, "id") && item.id !== undefined && String(item.id) === targetIdStr) {
        return item;
      }
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (!done && value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response exceeds ${maxBytes} byte limit`);
        }
        buffer += decoder.decode(value, { stream: true });
      } else if (done) {
        buffer += decoder.decode();
      }

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = done ? "" : parts.pop() ?? "";
      for (const block of parts) {
        const matched = inspectBlock(block);
        if (matched) {
          await reader.cancel().catch(() => {});
          return matched;
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  return lastMsg;
}

class StdioMcpConnection {
  constructor(upstream, runtimeEnv = process.env, getProxyEnv = null) {
    this.upstream = upstream;
    this.runtimeEnv = runtimeEnv || process.env;
    this.getProxyEnv = typeof getProxyEnv === "function" ? getProxyEnv : null;
    this.fingerprint = configFingerprint(upstream);
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = Buffer.alloc(0);
    this.stderrTail = "";
    this.initialized = false;
    this.initPromise = null;
    this.closed = false;
    this.lastUsedAt = Date.now();
  }

  touch() {
    this.lastUsedAt = Date.now();
  }

  hasInFlight() {
    return this.pending.size > 0 || Boolean(this.initPromise);
  }

  isAlive() {
    return !this.closed && Boolean(this.proc) && this.proc.exitCode === null;
  }

  async ensureReady(timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.closed) throw new Error("Connection closed");
    this.touch();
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
    if (this.closed) throw new Error("Connection closed");
    const cmd = preflight.cmd;
    const args = preflight.args;
    const extraProxyEnv = this.getProxyEnv ? this.getProxyEnv() : null;
    const env = {
      ...(extraProxyEnv || {}),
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
      entry.reject(
        new UpstreamRpcError(
          msg.error.message || `MCP error ${msg.error.code ?? ""}`,
          msg.error.code ?? null,
          msg.error.data,
        ),
      );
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
    this.touch();
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return new Promise((resolve, reject) => {
      const doneResolve = (val) => {
        this.touch();
        resolve(val);
      };
      const doneReject = (err) => {
        this.touch();
        reject(err);
      };
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        doneReject(new Error(`stdio MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve: doneResolve, reject: doneReject, timer });
      try {
        this.proc.stdin.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        doneReject(err instanceof Error ? err : new Error(String(err)));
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
  constructor(upstream, getOAuthToken, runtimeEnv = process.env, fetchImpl = fetch) {
    this.upstream = upstream;
    this.getOAuthToken = getOAuthToken;
    this.runtimeEnv = runtimeEnv || process.env;
    this.fetchImpl = typeof fetchImpl === "function" ? fetchImpl : fetch;
    this.fingerprint = configFingerprint(upstream);
    this.sessionId = null;
    this.initialized = false;
    this.initPromise = null;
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
    if (!this.initPromise) {
      this.initPromise = (async () => {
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
      })().finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async notify(method, params, timeoutMs = 5000) {
    const url = this.#resolvedUrl();
    if (!url) return;
    try {
      const res = await this.fetchImpl(url, {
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
    const res = await this.fetchImpl(url, {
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

    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (res.ok && contentType.includes("text/event-stream")) {
      const msg = await readSseUntilRpcMatch(res, id, { maxBytes: MAX_HTTP_MCP_RESPONSE_BYTES });
      if (!msg) {
        throw new Error(`Empty MCP SSE response from ${url}`);
      }
      if (msg.error) {
        throw new UpstreamRpcError(
          msg.error.message || `MCP error ${msg.error.code ?? ""}`,
          msg.error.code ?? null,
          msg.error.data,
        );
      }
      return msg.result;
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
        const getRes = await this.fetchImpl(url, {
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

    let msg = null;
    if (text.trim()) {
      const parsed = JSON.parse(text);
      msg = Array.isArray(parsed)
        ? parsed.find((e) => e && String(e.id) === String(id)) ?? parsed[0]
        : parsed;
    }

    if (!msg) {
      throw new Error(`Empty MCP response from ${url}`);
    }
    if (msg.error) {
      throw new UpstreamRpcError(
        msg.error.message || `MCP error ${msg.error.code ?? ""}`,
        msg.error.code ?? null,
        msg.error.data,
      );
    }
    return msg.result;
  }

  dispose() {
    this.initialized = false;
    this.initPromise = null;
    this.sessionId = null;
  }
}

class LegacySseMcpConnection {
  constructor(upstream, getOAuthToken, runtimeEnv = process.env, fetchImpl = fetch) {
    this.upstream = upstream;
    this.getOAuthToken = getOAuthToken;
    this.runtimeEnv = runtimeEnv || process.env;
    this.fetchImpl = typeof fetchImpl === "function" ? fetchImpl : fetch;
    this.fingerprint = configFingerprint(upstream);
    this.messageEndpoint = null;
    this.sseAbort = null;
    this.sseReader = null;
    this.pending = new Map();
    this.nextId = 1;
    this.initialized = false;
    this.initPromise = null;
    this.closed = false;
    this.fallbackHttpConn = null;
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

  async #headers({ includeJsonContentType = false, forceRefresh = false } = {}) {
    const configured = this.#resolvedConfiguredHeaders();
    const out = {
      ...(includeJsonContentType ? { "Content-Type": "application/json" } : {}),
      Accept: includeJsonContentType ? "application/json, text/event-stream" : "text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...configured,
    };
    if (!hasExplicitAuthHeader(configured) && typeof this.getOAuthToken === "function") {
      const token = await this.getOAuthToken(this.upstream.id, { forceRefresh });
      if (token) {
        for (const k of Object.keys(out)) {
          if (k.toLowerCase() === "authorization") delete out[k];
        }
        out.Authorization = `Bearer ${token}`;
      }
    }
    return out;
  }

  #dispatchRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const entry = this.pending.get(String(msg.id));
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(String(msg.id));
    if (msg.error) {
      entry.reject(
        new UpstreamRpcError(
          msg.error.message || `MCP error ${msg.error.code ?? ""}`,
          msg.error.code ?? null,
          msg.error.data,
        ),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  #rejectAll(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  #stopSseStream() {
    if (this.sseReader) {
      const reader = this.sseReader;
      this.sseReader = null;
      reader.cancel().catch(() => {});
    }
    if (this.sseAbort) {
      const ctrl = this.sseAbort;
      this.sseAbort = null;
      try {
        ctrl.abort();
      } catch {
        // Ignore
      }
    }
    this.messageEndpoint = null;
  }

  async #connectSse(timeoutMs, allowRetryOn401 = true) {
    const sseUrl = this.#resolvedUrl();
    if (!sseUrl) throw new Error("Missing SSE MCP URL");
    this.#stopSseStream();

    const abortCtrl = new AbortController();
    this.sseAbort = abortCtrl;
    const headers = await this.#headers({ includeJsonContentType: false, forceRefresh: false });

    let handshakeTimer = null;
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        handshakeTimer = setTimeout(() => {
          abortCtrl.abort();
          reject(new Error(`SSE connection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.fetchImpl(sseUrl, {
          method: "GET",
          headers,
          signal: abortCtrl.signal,
        }).then(resolve, reject);
      });
    } finally {
      if (handshakeTimer) clearTimeout(handshakeTimer);
    }

    if (res.status === 401) {
      await res.body?.cancel?.().catch(() => {});
      this.#stopSseStream();
      if (
        allowRetryOn401 &&
        !hasExplicitAuthHeader(this.#resolvedConfiguredHeaders()) &&
        typeof this.getOAuthToken === "function"
      ) {
        const refreshed = await this.getOAuthToken(this.upstream.id, { forceRefresh: true });
        if (refreshed) {
          return this.#connectSse(timeoutMs, false);
        }
      }
      const wwwAuth = res.headers.get("www-authenticate") || "";
      throw new UpstreamAuthRequiredError(
        `Upstream MCP "${this.upstream.name}" requires OAuth authorization (HTTP 401). Please sign in via MCP Unified Gateway.`,
        wwwAuth,
      );
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    // If endpoint explicitly rejects GET with 405, fall back to Streamable HTTP POST
    if (res.status === 405) {
      await res.body?.cancel?.().catch(() => {});
      this.#stopSseStream();
      this.fallbackHttpConn = new HttpMcpConnection(this.upstream, this.getOAuthToken, this.runtimeEnv, this.fetchImpl);
      return;
    }

    if (!res.ok) {
      const { text } = await readBoundedText(res, { maxBytes: 16 * 1024, throwOnOverflow: false }).catch(() => ({
        text: "",
      }));
      this.#stopSseStream();
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 240)}`);
    }

    if (!contentType.includes("text/event-stream") || !res.body || typeof res.body.getReader !== "function") {
      await res.body?.cancel?.().catch(() => {});
      this.#stopSseStream();
      throw new Error(`Expected text/event-stream from SSE endpoint ${sseUrl}, got "${contentType || "unknown"}"`);
    }

    await new Promise((resolveEndpoint, rejectEndpoint) => {
      let endpointSettled = false;
      const epTimer = setTimeout(() => {
        if (!endpointSettled) {
          endpointSettled = true;
          this.#stopSseStream();
          rejectEndpoint(new Error(`Legacy SSE endpoint did not emit "endpoint" event within ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const finishEndpoint = (endpointHref) => {
        if (!endpointSettled) {
          endpointSettled = true;
          clearTimeout(epTimer);
          resolveEndpoint(endpointHref);
        }
      };

      const failEndpoint = (err) => {
        if (!endpointSettled) {
          endpointSettled = true;
          clearTimeout(epTimer);
          rejectEndpoint(err);
        }
      };

      void this.#pumpSseStream(res, sseUrl, finishEndpoint, failEndpoint);
    });
  }

  async #pumpSseStream(res, sseUrl, onEndpoint, onFatalBeforeEndpoint) {
    const reader = res.body.getReader();
    this.sseReader = reader;
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";

    const handleBlock = (block) => {
      const { eventType, data } = parseSseBlock(block);
      const payload = data.trim();
      if (!payload || payload === "[DONE]") return;

      if (
        eventType === "endpoint" ||
        (!this.messageEndpoint && !payload.startsWith("{") && !payload.startsWith("["))
      ) {
        try {
          const resolved = new URL(payload, sseUrl);
          if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
            throw new Error(`Unsupported SSE message endpoint protocol: ${resolved.protocol}`);
          }
          this.messageEndpoint = resolved.href;
          onEndpoint(resolved.href);
        } catch (err) {
          onFatalBeforeEndpoint(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }

      try {
        const parsed = JSON.parse(payload);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          this.#dispatchRpcMessage(item);
        }
      } catch {
        // Ignore non-JSON SSE keepalives/comments
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (!done && value && value.byteLength > 0) {
          buffer += decoder.decode(value, { stream: true });
        } else if (done) {
          buffer += decoder.decode();
        }
        if (buffer.length > MAX_HTTP_MCP_RESPONSE_BYTES) {
          throw new Error(`SSE event buffer exceeded ${MAX_HTTP_MCP_RESPONSE_BYTES} byte limit`);
        }
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = done ? "" : parts.pop() ?? "";
        for (const block of parts) {
          handleBlock(block);
        }
        if (done) break;
      }
      const closeErr = new Error("Legacy SSE stream closed");
      onFatalBeforeEndpoint(closeErr);
      this.initialized = false;
      this.messageEndpoint = null;
      this.#rejectAll(closeErr);
    } catch (err) {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      onFatalBeforeEndpoint(wrapped);
      this.initialized = false;
      this.messageEndpoint = null;
      this.#rejectAll(wrapped);
    } finally {
      if (this.sseReader === reader) this.sseReader = null;
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  }

  async ensureReady(timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.closed) throw new Error("Connection closed");
    if (this.fallbackHttpConn) {
      await this.fallbackHttpConn.ensureReady(timeoutMs);
      this.initialized = this.fallbackHttpConn.initialized;
      return;
    }
    if (this.initialized && this.messageEndpoint) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.#connectSse(timeoutMs);
        if (this.fallbackHttpConn) {
          await this.fallbackHttpConn.ensureReady(timeoutMs);
          this.initialized = this.fallbackHttpConn.initialized;
          return;
        }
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
      })().finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async notify(method, params, timeoutMs = 5000) {
    if (this.fallbackHttpConn) {
      return this.fallbackHttpConn.notify(method, params, timeoutMs);
    }
    if (!this.messageEndpoint) return;
    try {
      const res = await this.fetchImpl(this.messageEndpoint, {
        method: "POST",
        headers: await this.#headers({ includeJsonContentType: true, forceRefresh: false }),
        body: JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel?.().catch(() => {});
    } catch {
      // Best-effort notification
    }
  }

  async request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.fallbackHttpConn) {
      return this.fallbackHttpConn.request(method, params, timeoutMs);
    }
    if (!this.messageEndpoint) {
      throw new Error("Legacy SSE message endpoint is not connected");
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Legacy SSE MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
    });
    // Prevent transient unhandled rejection if SSE stream closes while POST fetch is in flight
    responsePromise.catch(() => {});

    let postRes;
    try {
      postRes = await this.fetchImpl(this.messageEndpoint, {
        method: "POST",
        headers: await this.#headers({ includeJsonContentType: true, forceRefresh: false }),
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const entry = this.pending.get(String(id));
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(String(id));
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
      return responsePromise;
    }

    if (postRes.status === 401) {
      const wwwAuth = postRes.headers.get("www-authenticate") || "";
      await postRes.body?.cancel?.().catch(() => {});
      const entry = this.pending.get(String(id));
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(String(id));
        entry.reject(
          new UpstreamAuthRequiredError(
            `Upstream MCP "${this.upstream.name}" requires OAuth authorization (HTTP 401). Please sign in via MCP Unified Gateway.`,
            wwwAuth,
          ),
        );
      }
      return responsePromise;
    }

    if (!postRes.ok) {
      const { text } = await readBoundedText(postRes, { maxBytes: 16 * 1024, throwOnOverflow: false }).catch(() => ({
        text: "",
      }));
      const entry = this.pending.get(String(id));
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(String(id));
        entry.reject(new Error(`HTTP ${postRes.status} ${postRes.statusText}: ${text.slice(0, 240)}`));
      }
      return responsePromise;
    }

    // Hybrid SSE servers occasionally return synchronous JSON in POST 200 response
    const postCt = (postRes.headers.get("content-type") || "").toLowerCase();
    if (postRes.status === 200 && postCt.includes("application/json")) {
      const { text } = await readBoundedText(postRes, {
        maxBytes: MAX_HTTP_MCP_RESPONSE_BYTES,
        throwOnOverflow: true,
      });
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of items) this.#dispatchRpcMessage(item);
        } catch {
          // Wait for SSE message if POST body wasn't JSON-RPC
        }
      }
    } else {
      await postRes.body?.cancel?.().catch(() => {});
    }

    return responsePromise;
  }

  dispose() {
    this.closed = true;
    this.initialized = false;
    this.initPromise = null;
    this.#stopSseStream();
    this.#rejectAll(new Error("Legacy SSE MCP connection disposed"));
    if (this.fallbackHttpConn) {
      this.fallbackHttpConn.dispose();
      this.fallbackHttpConn = null;
    }
  }
}

export class UpstreamMcpManager {
  constructor({
    getOAuthToken,
    runtimeEnv = process.env,
    stdioIdleTimeoutSec = 600,
    fetchImpl = fetch,
    getProxyEnv = null,
  } = {}) {
    this.getOAuthToken = getOAuthToken;
    this.runtimeEnv = runtimeEnv || process.env;
    this.fetchImpl = typeof fetchImpl === "function" ? fetchImpl : fetch;
    this.getProxyEnv = typeof getProxyEnv === "function" ? getProxyEnv : null;
    this.connections = new Map();
    this.pendingProbes = new WeakMap();
    this.stdioIdleTimeoutMs = 0;
    this.idleReaperTimer = null;
    this.setStdioIdleTimeoutSec(stdioIdleTimeoutSec);
  }

  setStdioIdleTimeoutSec(sec) {
    const num = Number(sec);
    const nextMs = Number.isFinite(num) && num > 0 ? Math.min(Math.max(Math.round(num), 1), 86_400) * 1000 : 0;
    this.stdioIdleTimeoutMs = nextMs;
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
    if (this.stdioIdleTimeoutMs > 0) {
      const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(this.stdioIdleTimeoutMs / 2)));
      this.idleReaperTimer = setInterval(() => {
        this.reapIdleStdioConnections();
      }, intervalMs);
      this.idleReaperTimer.unref?.();
    }
  }

  reapIdleStdioConnections(now = Date.now()) {
    if (!(this.stdioIdleTimeoutMs > 0)) return 0;
    let reaped = 0;
    for (const [id, conn] of this.connections.entries()) {
      if (!(conn instanceof StdioMcpConnection)) continue;
      if (conn.hasInFlight()) continue;
      if (!conn.isAlive() || now - conn.lastUsedAt >= this.stdioIdleTimeoutMs) {
        conn.dispose();
        this.connections.delete(id);
        reaped += 1;
      }
    }
    return reaped;
  }

  getRuntimeStats() {
    let activeStdioConnections = 0;
    for (const conn of this.connections.values()) {
      if (conn instanceof StdioMcpConnection && conn.isAlive()) {
        activeStdioConnections += 1;
      }
    }
    return {
      activeStdioConnections,
      totalConnections: this.connections.size,
      stdioIdleTimeoutSec: Math.round(this.stdioIdleTimeoutMs / 1000),
    };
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
        ? new StdioMcpConnection(upstream, this.runtimeEnv, this.getProxyEnv)
        : upstream.transport === "sse"
          ? new LegacySseMcpConnection(upstream, this.getOAuthToken, this.runtimeEnv, this.fetchImpl)
          : new HttpMcpConnection(upstream, this.getOAuthToken, this.runtimeEnv, this.fetchImpl);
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
    const conn = this.#getConnection(upstream);
    if (!this.pendingProbes.has(conn)) {
      const probe = this.#listTools(upstream, conn).finally(() => this.pendingProbes.delete(conn));
      this.pendingProbes.set(conn, probe);
    }
    return this.pendingProbes.get(conn);
  }

  async #listTools(upstream, conn) {
    const timeoutMs = Math.ceil(Number(upstream.timeoutMs) > 0 ? Number(upstream.timeoutMs) : DEFAULT_TIMEOUT_MS);
    try {
      await conn.ensureReady(timeoutMs);
      const deadline = performance.now() + timeoutMs;
      const tools = new Map();
      const cursors = new Set();
      let cursor;
      let bytes = 0;
      for (let page = 1; page <= MAX_TOOL_PAGES; page += 1) {
        if (this.connections.get(upstream.id) !== conn) throw new Error("MCP connection changed during probe");
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw new Error(`tools/list timed out after ${timeoutMs}ms`);
        const result = await conn.request("tools/list", cursor === undefined ? {} : { cursor }, remaining);
        if (this.connections.get(upstream.id) !== conn) throw new Error("MCP connection changed during probe");
        if (!Array.isArray(result?.tools)) throw new UpstreamRpcError(`Invalid tools/list response on page ${page}`);
        bytes += Buffer.byteLength(JSON.stringify(result));
        if (bytes > MAX_TOOL_LIST_BYTES) throw new UpstreamRpcError("tools/list exceeds 16 MiB");
        for (const item of result.tools) {
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          if (!name) throw new UpstreamRpcError(`Missing tool name in tools/list on page ${page}`);
          if (tools.has(name)) continue;
          if (tools.size >= MAX_DISCOVERED_TOOLS) throw new UpstreamRpcError(`tools/list exceeds ${MAX_DISCOVERED_TOOLS} tools`);
          const annotations = sanitizeToolAnnotations(item.annotations);
          tools.set(name, {
            name,
            description: typeof item.description === "string" ? item.description : "",
            inputSchema: item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
              ? item.inputSchema
              : { type: "object", properties: {} },
            ...(annotations ? { annotations } : {}),
          });
        }
        cursor = result.nextCursor;
        if (cursor == null || cursor === "") return [...tools.values()];
        if (typeof cursor !== "string" || cursors.has(cursor)) {
          throw new UpstreamRpcError(`Invalid or repeated tools/list cursor on page ${page}`);
        }
        cursors.add(cursor);
      }
      throw new UpstreamRpcError(`tools/list exceeds ${MAX_TOOL_PAGES} pages`);
    } catch (err) {
      if (this.connections.get(upstream.id) !== conn) {
        throw Object.assign(new Error("MCP connection changed during probe"), { code: "PROBE_SUPERSEDED" });
      }
      // Only evict on transport/connection failure; preserve healthy connections on JSON-RPC business errors
      if (!(err instanceof UpstreamRpcError && conn.initialized)) {
        this.evict(upstream.id);
      }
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
      // Never kill an initialized connection (or sibling concurrent requests) due to a JSON-RPC business/param error
      if (this.connections.get(upstream.id) === conn && !(err instanceof UpstreamRpcError && conn.initialized)) {
        this.evict(upstream.id);
      }
      throw err;
    }
  }

  dispose() {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
    for (const conn of this.connections.values()) {
      conn.dispose();
    }
    this.connections.clear();
  }
}
