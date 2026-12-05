/**
 * Arbitrary HTTP API -> MCP Tool execution engine (zero external dependencies).
 *
 * Supports path parameter interpolation (`{param}`), query parameters, JSON or custom body
 * templates, Bearer / API-Key / Basic / Custom Header auth, timeouts, and bounded output.
 */

import { extractPathParams } from "../shared/models.mjs";

const DEFAULT_API_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_CHARS = 120_000;

function applyTemplate(template, args) {
  return String(template).replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_, key) => {
    const val = args[key];
    return val === undefined || val === null ? "" : String(val);
  });
}

export async function executeCustomApi(apiDef, rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const method = String(apiDef.method || "GET").toUpperCase();
  const timeoutMs = Number(apiDef.timeoutMs) > 0 ? Number(apiDef.timeoutMs) : DEFAULT_API_TIMEOUT_MS;

  let rawUrl = String(apiDef.url ?? "").trim();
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
        headers[k] = applyTemplate(String(v), args);
      }
    }
  }

  const auth = apiDef.auth && typeof apiDef.auth === "object" ? apiDef.auth : { type: "none" };
  if (auth.type === "bearer" && auth.token) {
    headers.Authorization = `Bearer ${String(auth.token).trim()}`;
  } else if (auth.type === "apikey" && auth.token) {
    const hdrName = String(auth.headerName || "X-API-Key").trim() || "X-API-Key";
    headers[hdrName] = String(auth.token).trim();
  } else if (auth.type === "basic" && (auth.username || auth.password)) {
    const encoded = Buffer.from(`${auth.username ?? ""}:${auth.password ?? ""}`, "utf8").toString("base64");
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
      body = applyTemplate(template, args);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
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

  const rawText = await res.text();
  const truncated = rawText.length > MAX_RESPONSE_CHARS;
  let formattedBody = truncated ? `${rawText.slice(0, MAX_RESPONSE_CHARS)}\n...[truncated]` : rawText;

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
