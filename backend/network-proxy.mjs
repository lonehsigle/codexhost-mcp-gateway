/**
 * CodexHost v0.71.0+ App-Level Network Proxy Adapter (zero external dependencies).
 *
 * CodexHost v0.71.0 (PR #3486) persists application-level proxy settings at
 * `<CODEXHOST_DATA_DIR>/network-proxy-v1.json` and injects `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`
 * into Host and Harness processes. However, `ExtensionBackendProcess` launches extension
 * backends with a strict environment allowlist that omits proxy variables.
 *
 * This module reads `<CODEXHOST_DATA_DIR>/network-proxy-v1.json` (with fallback to process env),
 * applies the exact same bypass & loopback rules, provides:
 * 1. `createProxyAwareFetch()` — transparent zero-dependency HTTP proxy & HTTPS CONNECT tunnel
 *    `fetch` wrapper for outbound MCP/API/RSS/OAuth/Skills requests (passing through straight
 *    to native `fetch` whenever direct or bypassed).
 * 2. `buildChildProxyEnv()` — propagates `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` to spawned
 *    upstream stdio MCP / CLI child processes when not explicitly overridden.
 */

import { readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";

const SETTINGS_FILE = "network-proxy-v1.json";
const MAX_SETTINGS_BYTES = 32 * 1024;
const CACHE_TTL_MS = 2_000;
const ALWAYS_BYPASS_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

export function resolveCodexHostDataDir(dataDir = "", explicitHostDataDir = "", env = process.env) {
  if (typeof explicitHostDataDir === "string" && explicitHostDataDir.trim()) {
    return path.resolve(explicitHostDataDir.trim());
  }
  const envDir = typeof env?.CODEXHOST_DATA_DIR === "string" ? env.CODEXHOST_DATA_DIR.trim() : "";
  if (envDir) return path.resolve(envDir);
  if (typeof dataDir === "string" && dataDir.trim()) {
    const resolved = path.resolve(dataDir.trim());
    if (path.basename(path.dirname(resolved)) === "host-extension-data") {
      return path.resolve(resolved, "..", "..");
    }
  }
  return "";
}

/**
 * Normalize an `http(s)://host[:port]` proxy URL (matches CodexHost `networkProxyUrlSchema`).
 * Rejects SOCKS, embedded credentials, paths, or invalid ports.
 */
export function normalizeProxyUrl(raw, { allowCredentials = false } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (!allowCredentials && (parsed.username || parsed.password)) return null;
  if (parsed.port === "0") return null;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const auth =
    allowCredentials && (parsed.username || parsed.password)
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
      : "";
  const host = parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  return `${parsed.protocol}//${auth}${host}:${port}`;
}

export function redactProxyUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) return null;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const host = parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
      ? `[${parsed.hostname}]`
      : parsed.hostname;
    return `${parsed.protocol}//${host}:${port}`;
  } catch {
    return null;
  }
}

function normalizeHost(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
}

function parseIpv4Int(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function matchIpv4Cidr(hostIp, cidr) {
  const [netIp, prefixRaw] = cidr.split("/");
  const prefix = Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const hostInt = parseIpv4Int(hostIp);
  const netInt = parseIpv4Int(netIp);
  if (hostInt === null || netInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (hostInt & mask) === (netInt & mask);
}

function isLoopbackHost(host) {
  if (!host) return true;
  if (ALWAYS_BYPASS_HOSTS.has(host)) return true;
  if (host.endsWith(".localhost")) return true;
  if (net.isIPv4(host) && host.startsWith("127.")) return true;
  return false;
}

/**
 * Determine whether `targetUrl` must bypass the configured proxy.
 * Always bypasses non-http(s) protocols and loopback addresses (`localhost`, `127.0.0.0/8`, `::1`).
 */
export function shouldBypassProxy(targetUrl, bypassList = []) {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = normalizeHost(parsed.hostname);
  if (isLoopbackHost(host)) return true;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");

  for (const rawEntry of Array.isArray(bypassList) ? bypassList : []) {
    const entry = String(rawEntry ?? "").trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    // IPv4 CIDR (e.g. 10.0.0.0/8, 192.168.0.0/16)
    if (entry.includes("/") && net.isIPv4(host)) {
      if (matchIpv4Cidr(host, entry)) return true;
      continue;
    }

    // Optional host:port rule (non-IPv6)
    let ruleHost = entry;
    let rulePort = null;
    if (!entry.startsWith("[")) {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && entry.indexOf(":") === colonIdx) {
        const candidatePort = entry.slice(colonIdx + 1);
        if (/^\d+$/u.test(candidatePort)) {
          ruleHost = entry.slice(0, colonIdx);
          rulePort = candidatePort;
        }
      }
    } else {
      const bracketEnd = entry.indexOf("]");
      if (bracketEnd > 0) {
        ruleHost = entry.slice(1, bracketEnd);
        if (entry[bracketEnd + 1] === ":") {
          rulePort = entry.slice(bracketEnd + 2);
        }
      }
    }

    if (rulePort && rulePort !== port) continue;
    if (ruleHost.startsWith("*.")) {
      const suffix = ruleHost.slice(2);
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
    } else if (ruleHost.startsWith(".")) {
      const suffix = ruleHost.slice(1);
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
    } else if (host === ruleHost) {
      return true;
    }
  }
  return false;
}

function parseNoProxyEnv(env) {
  const raw = String(env?.no_proxy ?? env?.NO_PROXY ?? "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const fileCache = new Map();

function readProxyFileCached(filePath) {
  const now = Date.now();
  const cached = fileCache.get(filePath);
  if (cached && now - cached.checkedAt < CACHE_TTL_MS) {
    return cached.value;
  }
  let value = null;
  try {
    const info = statSync(filePath);
    if (info.isFile() && info.size > 0 && info.size <= MAX_SETTINGS_BYTES) {
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        cached.checkedAt = now;
        return cached.value;
      }
      const raw = JSON.parse(readFileSync(filePath, "utf8"));
      if (raw && typeof raw === "object") {
        const proxyUrl = typeof raw.proxyUrl === "string" ? normalizeProxyUrl(raw.proxyUrl) : null;
        const bypassList = Array.isArray(raw.bypassList)
          ? raw.bypassList.map((s) => String(s ?? "").trim()).filter(Boolean).slice(0, 100)
          : [];
        value = { proxyUrl, bypassList };
      }
      fileCache.set(filePath, { checkedAt: now, mtimeMs: info.mtimeMs, size: info.size, value });
      return value;
    }
  } catch {
    // Missing or unreadable file means no saved app proxy
  }
  fileCache.set(filePath, { checkedAt: now, mtimeMs: 0, size: 0, value: null });
  return null;
}

export function clearProxyCache() {
  fileCache.clear();
}

/**
 * Resolve effective CodexHost v0.71.0+ network proxy configuration.
 * Priority matches CodexHost Launcher:
 * 1. Explicit env proxy (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`) when present in `env`
 * 2. Saved CodexHost app-level proxy (`<hostDataDir>/network-proxy-v1.json`)
 * 3. Direct connection
 */
export function readCodexHostNetworkProxy({
  hostDataDir = "",
  env = process.env,
  enabled = true,
} = {}) {
  const configPath = hostDataDir ? path.join(hostDataDir, SETTINGS_FILE) : "";

  // Check env first (matches CodexHost v0.71.0 Launcher priority)
  const envProxyRaw =
    env?.https_proxy?.trim() ||
    env?.HTTPS_PROXY?.trim() ||
    env?.http_proxy?.trim() ||
    env?.HTTP_PROXY?.trim() ||
    "";
  const envProxyUrl = envProxyRaw ? normalizeProxyUrl(envProxyRaw, { allowCredentials: true }) : null;
  if (envProxyUrl) {
    const bypassList = parseNoProxyEnv(env);
    return {
      enabled: Boolean(enabled),
      active: Boolean(enabled),
      source: "env",
      proxyUrl: envProxyUrl,
      redactedProxyUrl: redactProxyUrl(envProxyUrl),
      bypassList,
      bypassCount: bypassList.length,
      configPath,
    };
  }

  // Check CodexHost v0.71.0 saved app proxy file
  const saved = configPath ? readProxyFileCached(configPath) : null;
  if (saved?.proxyUrl) {
    return {
      enabled: Boolean(enabled),
      active: Boolean(enabled),
      source: "app",
      proxyUrl: saved.proxyUrl,
      redactedProxyUrl: redactProxyUrl(saved.proxyUrl),
      bypassList: saved.bypassList,
      bypassCount: saved.bypassList.length,
      configPath,
    };
  }

  return {
    enabled: Boolean(enabled),
    active: false,
    source: "direct",
    proxyUrl: null,
    redactedProxyUrl: null,
    bypassList: saved?.bypassList ?? [],
    bypassCount: saved?.bypassList?.length ?? 0,
    configPath,
  };
}

/**
 * Return extra proxy environment variables for spawned stdio MCP / CLI child processes
 * when CodexHost app proxy is active and the target environment has not set its own proxy.
 */
export function buildChildProxyEnv(baseEnv = {}, proxyInfo = null) {
  if (!proxyInfo || !proxyInfo.active || !proxyInfo.proxyUrl) return {};
  const hasExplicit = Boolean(
    baseEnv.HTTP_PROXY ||
      baseEnv.http_proxy ||
      baseEnv.HTTPS_PROXY ||
      baseEnv.https_proxy ||
      baseEnv.ALL_PROXY ||
      baseEnv.all_proxy,
  );
  if (hasExplicit) return {};
  const mergedNoProxy = [
    ...new Set([
      "localhost",
      "127.0.0.1",
      "::1",
      ...parseNoProxyEnv(baseEnv),
      ...(Array.isArray(proxyInfo.bypassList) ? proxyInfo.bypassList : []),
    ]),
  ].join(",");
  return {
    HTTP_PROXY: proxyInfo.proxyUrl,
    HTTPS_PROXY: proxyInfo.proxyUrl,
    NO_PROXY: mergedNoProxy,
  };
}

function toPlainHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (typeof rawHeaders.forEach === "function") {
    rawHeaders.forEach((v, k) => {
      out[k] = String(v);
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const [k, v] of rawHeaders) {
      if (k) out[String(k)] = String(v ?? "");
    }
    return out;
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function proxyAuthHeader(proxyParsed) {
  if (!proxyParsed.username && !proxyParsed.password) return null;
  const user = decodeURIComponent(proxyParsed.username || "");
  const pass = decodeURIComponent(proxyParsed.password || "");
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

async function normalizeBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  return Buffer.from(String(body), "utf8");
}

function buildFetchLikeResponse(nodeRes, finalUrl) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(nodeRes.headers || {})) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item));
    } else {
      headers.set(k, String(v));
    }
  }
  const webBody = Readable.toWeb(nodeRes);
  const status = nodeRes.statusCode || 0;
  const statusText = nodeRes.statusMessage || "";
  let consumed = false;

  const readAllBuffer = async () => {
    if (consumed) throw new TypeError("Body has already been read");
    consumed = true;
    const chunks = [];
    const reader = webBody.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  };

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    url: finalUrl,
    redirected: false,
    headers,
    body: webBody,
    async text() {
      return (await readAllBuffer()).toString("utf8");
    },
    async json() {
      return JSON.parse((await readAllBuffer()).toString("utf8"));
    },
    async arrayBuffer() {
      const buf = await readAllBuffer();
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function openConnectTunnel(proxyParsed, targetParsed, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const targetPort = targetParsed.port || (targetParsed.protocol === "https:" ? "443" : "80");
    const authority = `${targetParsed.hostname}:${targetPort}`;
    const proxyPort = Number(proxyParsed.port || (proxyParsed.protocol === "https:" ? 443 : 80));
    const connectHeaders = {
      Host: authority,
      "Proxy-Connection": "Keep-Alive",
    };
    const auth = proxyAuthHeader(proxyParsed);
    if (auth) connectHeaders["Proxy-Authorization"] = auth;

    const transport = proxyParsed.protocol === "https:" ? https : http;
    const connectReq = transport.request({
      host: proxyParsed.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: connectHeaders,
    });

    const onAbort = () => {
      connectReq.destroy(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    connectReq.once("connect", (res, socket, head) => {
      cleanup();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed (HTTP ${res.statusCode} ${res.statusMessage || ""})`.trim()));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    connectReq.once("error", (err) => {
      cleanup();
      reject(err);
    });
    connectReq.end();
  });
}

async function performSingleProxiedRequest(targetUrl, init, proxyUrl) {
  const targetParsed = new URL(targetUrl);
  const proxyParsed = new URL(proxyUrl);
  const method = String(init?.method || "GET").toUpperCase();
  const headers = toPlainHeaders(init?.headers);
  const signal = init?.signal;
  const bodyBuf = await normalizeBodyBuffer(init?.body);
  if (bodyBuf !== null && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }

  if (targetParsed.protocol === "http:") {
    const proxyPort = Number(proxyParsed.port || (proxyParsed.protocol === "https:" ? 443 : 80));
    const auth = proxyAuthHeader(proxyParsed);
    if (auth && !Object.keys(headers).some((k) => k.toLowerCase() === "proxy-authorization")) {
      headers["Proxy-Authorization"] = auth;
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "host")) {
      headers.Host = targetParsed.host;
    }
    const transport = proxyParsed.protocol === "https:" ? https : http;
    return await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new DOMException("Aborted", "AbortError"));
        return;
      }
      const req = transport.request(
        {
          host: proxyParsed.hostname,
          port: proxyPort,
          method,
          path: targetParsed.href,
          headers,
        },
        (res) => {
          cleanup();
          resolve(buildFetchLikeResponse(res, targetParsed.href));
        },
      );
      const onAbort = () => {
        req.destroy(signal.reason || new DOMException("Aborted", "AbortError"));
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      req.once("error", (err) => {
        cleanup();
        reject(err);
      });
      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
  }

  // HTTPS target through HTTP(S) proxy via CONNECT tunnel
  const tunnelSocket = await openConnectTunnel(proxyParsed, targetParsed, signal);
  const tlsSocket = tls.connect({
    socket: tunnelSocket,
    servername: net.isIP(targetParsed.hostname) ? undefined : targetParsed.hostname,
  });

  return await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      tlsSocket.destroy();
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const targetPort = Number(targetParsed.port || 443);
    const req = https.request(
      {
        host: targetParsed.hostname,
        port: targetPort,
        method,
        path: `${targetParsed.pathname}${targetParsed.search}`,
        headers,
        createConnection: () => tlsSocket,
      },
      (res) => {
        cleanup();
        resolve(buildFetchLikeResponse(res, targetParsed.href));
      },
    );
    const onAbort = () => {
      req.destroy(signal.reason || new DOMException("Aborted", "AbortError"));
      tlsSocket.destroy();
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    req.once("error", (err) => {
      cleanup();
      tlsSocket.destroy();
      reject(err);
    });
    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Create a Fetch-compatible function that transparently routes outbound HTTP(S) traffic through
 * CodexHost v0.71.0+'s app-level network proxy when enabled and not bypassed.
 */
export function createProxyAwareFetch({ getProxyInfo, baseFetch = fetch } = {}) {
  return async function proxyAwareFetch(input, init = {}) {
    const rawUrl = typeof input === "string" ? input : input?.url || String(input);
    const info = typeof getProxyInfo === "function" ? getProxyInfo() : null;
    if (!info || !info.active || !info.proxyUrl || shouldBypassProxy(rawUrl, info.bypassList)) {
      return await baseFetch(input, init);
    }

    const redirectMode = init?.redirect || "follow";
    let currentUrl = rawUrl;
    let currentInit = init;

    for (let hop = 0; hop <= 5; hop += 1) {
      const hopInfo = typeof getProxyInfo === "function" ? getProxyInfo() : info;
      const res =
        !hopInfo || !hopInfo.active || !hopInfo.proxyUrl || shouldBypassProxy(currentUrl, hopInfo.bypassList)
          ? await baseFetch(currentUrl, currentInit)
          : await performSingleProxiedRequest(currentUrl, currentInit, hopInfo.proxyUrl);

      if (
        redirectMode !== "manual" &&
        res.status >= 300 &&
        res.status < 400 &&
        res.headers.get("location")
      ) {
        const nextUrl = new URL(res.headers.get("location"), currentUrl).href;
        await res.body?.cancel?.().catch(() => {});
        const nextMethod =
          res.status === 303 || ((res.status === 301 || res.status === 302) && currentInit?.method === "POST")
            ? "GET"
            : currentInit?.method;
        const nextHeaders = toPlainHeaders(currentInit?.headers);
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          for (const k of Object.keys(nextHeaders)) {
            if (k.toLowerCase() === "authorization" || k.toLowerCase() === "cookie") {
              delete nextHeaders[k];
            }
          }
        }
        currentUrl = nextUrl;
        currentInit = {
          ...currentInit,
          method: nextMethod,
          headers: nextHeaders,
          ...(nextMethod === "GET" ? { body: undefined } : {}),
        };
        continue;
      }
      return res;
    }
    throw new Error(`Too many redirects fetching ${rawUrl}`);
  };
}
