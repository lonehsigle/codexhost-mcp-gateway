/**
 * Arbitrary HTTP API -> MCP Tool execution engine (zero external dependencies).
 *
 * Supports path parameter interpolation (`{param}`), query parameters, JSON or custom body
 * templates, Bearer / API-Key / Basic / Custom Header auth, timeouts, and bounded output.
 */

import { extractPathParams, resolveEnvPlaceholders } from "../shared/models.mjs";

const DEFAULT_API_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_CHARS = 120_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

function applyTemplate(template, args) {
  return String(template).replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_, key) => {
    const val = args[key];
    return val === undefined || val === null ? "" : String(val);
  });
}

/**
 * Interpolates a JSON body template safely:
 * - Inside JSON string literals (`"q": "{query}"`), values are JSON-string-escaped so quotes/newlines never corrupt JSON.
 * - Outside string literals (`"count": {count}`), values are serialized via JSON.stringify (primitives/objects/arrays).
 */
export function applyJsonBodyTemplate(template, args) {
  const src = String(template ?? "");
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "{") {
        const m = src.slice(i).match(/^\{([a-zA-Z0-9_.-]+)\}/);
        if (m) {
          const val = args[m[1]];
          const rawStr = val === undefined || val === null ? "" : typeof val === "object" ? JSON.stringify(val) : String(val);
          out += JSON.stringify(rawStr).slice(1, -1);
          i += m[0].length - 1;
          continue;
        }
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "{") {
      const m = src.slice(i).match(/^\{([a-zA-Z0-9_.-]+)\}/);
      if (m) {
        const val = args[m[1]];
        out += val === undefined ? "null" : JSON.stringify(val);
        i += m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

async function readBoundedApiText(res) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const full = await res.text();
    return { text: full.slice(0, MAX_RESPONSE_CHARS), truncated: full.length > MAX_RESPONSE_CHARS };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  let byteTruncated = false;
  try {
    while (totalBytes < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = MAX_RESPONSE_BYTES - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        totalBytes = MAX_RESPONSE_BYTES;
        byteTruncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const decoded = Buffer.concat(chunks, totalBytes).toString("utf8");
  const charTruncated = decoded.length > MAX_RESPONSE_CHARS;
  return {
    text: charTruncated ? decoded.slice(0, MAX_RESPONSE_CHARS) : decoded,
    truncated: byteTruncated || charTruncated,
  };
}

export async function executeCustomApi(apiDef, rawArgs = {}, { runtimeEnv = process.env } = {}) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const method = String(apiDef.method || "GET").toUpperCase();
  const timeoutMs = Number(apiDef.timeoutMs) > 0 ? Number(apiDef.timeoutMs) : DEFAULT_API_TIMEOUT_MS;
  const resolveEnv = (val) => resolveEnvPlaceholders(String(val ?? ""), runtimeEnv);

  let rawUrl = resolveEnv(String(apiDef.url ?? "").trim());
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    throw new Error(`Invalid HTTP API URL: ${rawUrl}`);
  }

  // 1. Interpolate path params `{id}`
  const pathKeys = extractPathParams(rawUrl);
  const consumedKeys = new Set();
  for (const key of pathKeys) {
    if (args[key] === undefined || args[key] === null || args[key] === "") {
      throw new Error(`Missing required path parameter "${key}"`);
    }
    rawUrl = rawUrl.replaceAll(`{${key}}`, encodeURIComponent(String(args[key])));
    consumedKeys.add(key);
  }

  const parsedUrl = new URL(rawUrl);

  // 2. Append query parameters
  const explicitQuery = Array.isArray(apiDef.queryParams)
    ? apiDef.queryParams.map((k) => String(k).trim()).filter(Boolean)
    : [];

  if (explicitQuery.length > 0) {
    for (const qk of explicitQuery) {
      if (args[qk] !== undefined && args[qk] !== null) {
        parsedUrl.searchParams.set(qk, typeof args[qk] === "object" ? JSON.stringify(args[qk]) : String(args[qk]));
        consumedKeys.add(qk);
      }
    }
  } else if (method === "GET" || method === "HEAD") {
    for (const [k, v] of Object.entries(args)) {
      if (consumedKeys.has(k) || v === undefined || v === null) continue;
      parsedUrl.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      consumedKeys.add(k);
    }
  }

  // 3. Build headers & auth
  const headers = {};
  if (apiDef.headers && typeof apiDef.headers === "object") {
    for (const [k, v] of Object.entries(apiDef.headers)) {
      if (k && v !== undefined && v !== null) {
        headers[k] = applyTemplate(resolveEnv(v), args);
      }
    }
  }

  const auth = apiDef.auth && typeof apiDef.auth === "object" ? apiDef.auth : { type: "none" };
  if (auth.type === "bearer" && auth.token) {
    headers.Authorization = `Bearer ${resolveEnv(auth.token).trim()}`;
  } else if (auth.type === "apikey" && auth.token) {
    const hdrName = String(auth.headerName || "X-API-Key").trim() || "X-API-Key";
    headers[hdrName] = resolveEnv(auth.token).trim();
  } else if (auth.type === "basic" && (auth.username || auth.password)) {
    const user = resolveEnv(auth.username ?? "");
    const pass = resolveEnv(auth.password ?? "");
    const encoded = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
    headers.Authorization = `Basic ${encoded}`;
  }

  // 4. Build request body for non-GET/HEAD methods
  let body;
  if (method !== "GET" && method !== "HEAD") {
    const remaining = {};
    for (const [k, v] of Object.entries(args)) {
      if (!consumedKeys.has(k) && v !== undefined) {
        remaining[k] = v;
      }
    }
    const template = typeof apiDef.bodyTemplate === "string" ? apiDef.bodyTemplate.trim() : "";
    if (template) {
      const looksLikeJson = template.startsWith("{") || template.startsWith("[");
      body = looksLikeJson ? applyJsonBodyTemplate(template, args) : applyTemplate(template, args);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = looksLikeJson ? "application/json" : "text/plain; charset=utf-8";
      }
    } else if (Object.keys(remaining).length > 0) {
      body = JSON.stringify(remaining);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
    }
  }

  const startedAt = Date.now();
  const res = await fetch(parsedUrl.toString(), {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const durationMs = Date.now() - startedAt;

  const { text: rawText, truncated } = await readBoundedApiText(res);
  let formattedBody = truncated ? `${rawText}\n...[truncated]` : rawText;

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!truncated && (contentType.includes("application/json") || /^[\s]*[{[]/.test(rawText))) {
    try {
      formattedBody = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      // Keep raw text
    }
  }

  const headerText = `HTTP ${res.status} ${res.statusText} (${durationMs}ms)`;
  return {
    isError: !res.ok,
    content: [
      {
        type: "text",
        text: formattedBody ? `${headerText}\n\n${formattedBody}` : headerText,
      },
    ],
  };
}
