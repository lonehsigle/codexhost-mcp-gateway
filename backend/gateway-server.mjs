/**
 * Local unified Streamable HTTP MCP Server (zero external dependencies).
 *
 * Exposes:
 * - `GET  /health`            — non-secret status probe
 * - `POST /mcp`               — root unified MCP endpoint (progressive meta-tools OR direct flatten)
 * - `POST /mcp/c/<slug>`      — per-category direct MCP endpoint (exposes native tools of that category)
 * - `GET/DELETE/OPTIONS /mcp*` — Streamable HTTP handshake & CORS preflight compliance
 */

import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { buildCatalogSnapshot, buildGatewayBaseUrl, formatHostForUrl } from "../shared/models.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "codexhost-mcp-gateway", version: PLUGIN_VERSION };
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const PROGRESSIVE_META_TOOLS = [
  {
    name: "hub_list_categories",
    description:
      "List all enabled categories in the local MCP Unified Gateway with their slugs, descriptions, and active tool counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hub_search_tools",
    description:
      "Search enabled MCP, HTTP API, local CLI, RSS, and Skills Hub tools in the gateway by optional category slug and keyword query.",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: "Optional category slug (e.g. 'search', 'ops', or 'uncategorized').",
        },
        query: {
          type: "string",
          description: "Optional keyword matching toolId, name, source, or description.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of results to return (default 30, max 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Start at zero or use nextOffset from the previous result with the same filters. Stop when nextOffset is null.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_describe_tool",
    description:
      "Inspect the full parameter JSON Schema and metadata for a specific toolId (or exposedName) before calling it.",
    inputSchema: {
      type: "object",
      properties: {
        toolId: {
          type: "string",
          description: "Tool identifier returned by hub_search_tools (either toolId or exposedName).",
        },
      },
      required: ["toolId"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_call_tool",
    description:
      "Execute an enabled MCP, HTTP API, local CLI, RSS, or Skills Hub tool through the local unified gateway.",
    inputSchema: {
      type: "object",
      properties: {
        toolId: {
          type: "string",
          description: "Tool identifier returned by hub_search_tools (either toolId or exposedName).",
        },
        arguments: {
          type: "object",
          description: "JSON arguments object matching the tool's inputSchema.",
        },
      },
      required: ["toolId"],
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function textToolResult(value, isError = false) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text }],
  };
}

const SENSITIVE_KEY_RE = /(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;

function redactSensitiveValue(val, depth = 0) {
  if (depth > 4 || val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.slice(0, 20).map((item) => redactSensitiveValue(item, depth + 1));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSensitiveValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

export function safeArgsPreview(args) {
  try {
    const raw = JSON.stringify(redactSensitiveValue(args ?? {}));
    return raw.length > 240 ? `${raw.slice(0, 240)}...` : raw;
  } catch {
    return "{}";
  }
}

function resolveAllowedCorsOrigin(req) {
  const origin = String(req?.headers?.origin ?? "").trim();
  if (!origin) return null;
  if (origin === "app://-") return origin;
  try {
    const u = new URL(origin);
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")
    ) {
      return origin;
    }
  } catch {
    // Untrusted origin
  }
  return null;
}

function buildCorsHeaders(req) {
  const allowed = resolveAllowedCorsOrigin(req);
  if (!allowed) return {};
  return {
    "Access-Control-Allow-Origin": allowed,
    Vary: "Origin",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  };
}

function timingSafeTokenMatch(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(actual), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readRequestBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 4 MiB limit");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function probePortAvailable(host, port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.unref?.();
    tester.once("error", () => {
      try {
        tester.close();
      } catch {
        // Ignore
      }
      resolve(null);
    });
    tester.listen(port, host, () => {
      const addr = tester.address();
      const freePort = typeof addr === "object" && addr ? addr.port : port;
      tester.close(() => resolve(freePort));
    });
  });
}

async function findAvailablePort(host, preferredPort, maxOffset = 20) {
  const base = Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort < 65535 ? preferredPort : 4399;
  const upper = Math.min(65535, base + maxOffset);
  for (let p = base + 1; p <= upper; p += 1) {
    const ok = await probePortAvailable(host, p);
    if (ok) return ok;
  }
  return await probePortAvailable(host, 0);
}

function extractListenErrorCode(err, message) {
  const rawCode = err && typeof err === "object" && typeof err.code === "string" ? err.code.trim() : "";
  if (rawCode) return rawCode;
  if (/\bEADDRINUSE\b/i.test(message)) return "EADDRINUSE";
  if (/\bEACCES\b/i.test(message)) return "EACCES";
  if (/\bEADDRNOTAVAIL\b/i.test(message)) return "EADDRNOTAVAIL";
  return null;
}

export class LocalMcpGatewayServer {
  constructor({ getState, executeCatalogTool, listScopedPrompts = null, getScopedPrompt = null, onCallLogged }) {
    this.getState = getState;
    this.executeCatalogTool = executeCatalogTool;
    this.listScopedPrompts = listScopedPrompts;
    this.getScopedPrompt = getScopedPrompt;
    this.onCallLogged = onCallLogged;
    this.server = null;
    this.sockets = new Set();
    this.status = {
      running: false,
      host: "127.0.0.1",
      port: 4399,
      endpointUrl: "http://127.0.0.1:4399/mcp",
      error: null,
      errorCode: null,
      suggestedPort: null,
      startedAt: null,
    };
  }

  getStatus() {
    return { ...this.status };
  }

  getEndpointUrl(categorySlug = null) {
    const base = buildGatewayBaseUrl(this.status.host, this.status.port);
    if (categorySlug) return `${base}/c/${encodeURIComponent(categorySlug)}`;
    return base;
  }

  async start() {
    const gw = this.getState().gateway;
    await this.stop();
    if (!gw.enabled) {
      this.status = {
        running: false,
        host: gw.host,
        port: gw.port,
        endpointUrl: buildGatewayBaseUrl(gw.host, gw.port),
        error: null,
        errorCode: null,
        suggestedPort: null,
        startedAt: null,
      };
      return this.getStatus();
    }

    const server = http.createServer((req, res) => {
      void this.#handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.#sendJson(
            req,
            res,
            500,
            jsonRpcError(null, -32603, err instanceof Error ? err.message : "Internal gateway error"),
          );
        } else {
          res.end();
        }
      });
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });

    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
        server.once("error", onErr);
        server.listen(gw.port, gw.host, () => {
          server.off("error", onErr);
          resolve();
        });
      });
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : gw.port;
      this.server = server;
      this.status = {
        running: true,
        host: gw.host,
        port: boundPort,
        endpointUrl: buildGatewayBaseUrl(gw.host, boundPort),
        error: null,
        errorCode: null,
        suggestedPort: null,
        startedAt: new Date().toISOString(),
      };
      return this.getStatus();
    } catch (err) {
      try {
        server.close();
      } catch {
        // Ignore
      }
      this.server = null;
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorCode = extractListenErrorCode(err, errMsg);
      const suggestedPort = errorCode === "EADDRINUSE" ? await findAvailablePort(gw.host, gw.port) : null;
      this.status = {
        running: false,
        host: gw.host,
        port: gw.port,
        endpointUrl: buildGatewayBaseUrl(gw.host, gw.port),
        error: errMsg,
        errorCode,
        suggestedPort,
        startedAt: null,
      };
      return this.getStatus();
    }
  }

  async stop() {
    const server = this.server;
    this.server = null;
    if (server) {
      for (const socket of this.sockets) {
        try {
          socket.destroy();
        } catch {
          // Ignore
        }
      }
      this.sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
    this.status = {
      ...this.status,
      running: false,
      startedAt: null,
    };
  }

  #sendJson(req, res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...buildCorsHeaders(req),
      ...extraHeaders,
    });
    res.end(body);
  }

  #checkAuth(req, parsedUrl) {
    const gw = this.getState().gateway;
    if (!gw.authEnabled) return true;
    const authHeader = String(req.headers.authorization || "").trim();
    if (/^bearer\s+/i.test(authHeader)) {
      const provided = authHeader.replace(/^bearer\s+/i, "").trim();
      if (timingSafeTokenMatch(gw.token, provided)) return true;
    }
    const queryToken = parsedUrl.searchParams.get("token");
    if (queryToken && timingSafeTokenMatch(gw.token, queryToken)) return true;
    return false;
  }

  async #handleHttpRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", `http://${formatHostForUrl(this.status.host)}:${this.status.port}`);
    } catch {
      this.#sendJson(req, res, 400, jsonRpcError(null, -32600, "Malformed request URL"));
      return;
    }
    const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") {
      res.writeHead(204, buildCorsHeaders(req));
      res.end();
      return;
    }

    if (pathname === "/health" && req.method === "GET") {
      const catalog = buildCatalogSnapshot(this.getState());
      this.#sendJson(req, res, 200, {
        ok: true,
        name: SERVER_INFO.name,
        version: SERVER_INFO.version,
        rootMode: this.getState().gateway.rootMode,
        enabledTools: catalog.enabledTools.length,
        totalTools: catalog.tools.length,
        enabledFeeds: catalog.activeFeedCount || 0,
        enabledSkills: catalog.activeSkillCount || 0,
        totalSkills: Array.isArray(this.getState().skills) ? this.getState().skills.length : 0,
        categories: catalog.categoryStats.length,
      });
      return;
    }

    let categorySlug = null;
    if (pathname === "/mcp") {
      categorySlug = null;
    } else if (pathname.startsWith("/mcp/c/")) {
      try {
        categorySlug = decodeURIComponent(pathname.slice("/mcp/c/".length)).trim();
      } catch {
        this.#sendJson(req, res, 400, jsonRpcError(null, -32600, "Malformed category slug encoding"));
        return;
      }
      if (!categorySlug) {
        this.#sendJson(req, res, 404, jsonRpcError(null, -32004, "Category slug is required"));
        return;
      }
    } else {
      this.#sendJson(req, res, 404, { error: "Not Found. Use /mcp or /mcp/c/<category-slug>" });
      return;
    }

    if (!this.#checkAuth(req, parsedUrl)) {
      this.#sendJson(
        req,
        res,
        401,
        jsonRpcError(null, -32001, "Unauthorized: invalid or missing Bearer token"),
        { "WWW-Authenticate": 'Bearer realm="mcp-gateway"' },
      );
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204, buildCorsHeaders(req));
      res.end();
      return;
    }

    if (req.method === "GET") {
      this.#sendJson(req, res, 405, jsonRpcError(null, -32000, "Use HTTP POST for JSON-RPC MCP requests"));
      return;
    }

    if (req.method !== "POST") {
      this.#sendJson(req, res, 405, jsonRpcError(null, -32000, "Method Not Allowed"));
      return;
    }

    let rawBody = "";
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      this.#sendJson(req, res, 413, jsonRpcError(null, -32000, err instanceof Error ? err.message : String(err)));
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.#sendJson(req, res, 400, jsonRpcError(null, -32700, "Parse error: invalid JSON"));
      return;
    }

    const sessionId = String(req.headers["mcp-session-id"] || "").trim() || `mgw-sess-${crypto.randomBytes(6).toString("hex")}`;

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        this.#sendJson(req, res, 400, jsonRpcError(null, -32600, "Invalid Request: empty batch"));
        return;
      }
      const responses = [];
      for (const msg of parsed) {
        const resp = await this.#handleRpcMessage(msg, categorySlug);
        if (resp !== null) responses.push(resp);
      }
      if (responses.length === 0) {
        res.writeHead(202, {
          ...buildCorsHeaders(req),
          "mcp-session-id": sessionId,
        });
        res.end();
        return;
      }
      this.#sendJson(req, res, 200, responses, { "mcp-session-id": sessionId });
      return;
    }

    const response = await this.#handleRpcMessage(parsed, categorySlug);
    if (response === null) {
      res.writeHead(202, {
        ...buildCorsHeaders(req),
        "mcp-session-id": sessionId,
      });
      res.end();
      return;
    }
    this.#sendJson(req, res, 200, response, { "mcp-session-id": sessionId });
  }

  async #handleRpcMessage(msg, categorySlug) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      const reqId = msg && typeof msg === "object" && Object.hasOwn(msg, "id") && msg.id !== undefined ? msg.id : null;
      return jsonRpcError(reqId, -32600, "Invalid Request");
    }
    // JSON-RPC 2.0: a notification omits `id` (explicit `id: null` is a valid request, not a notification)
    const isNotification = !Object.hasOwn(msg, "id") || msg.id === undefined;
    const id = msg.id;
    const method = msg.method;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === "ping") {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === "initialize") {
      if (isNotification) return null;
      const state = this.getState();
      const isUncategorized = categorySlug === "uncategorized";
      const cat =
        categorySlug && !isUncategorized
          ? state.categories.find((c) => c.slug === categorySlug && c.enabled !== false)
          : null;
      const instructions = categorySlug
        ? isUncategorized
          ? 'Category direct MCP endpoint for uncategorized tools ("uncategorized"). Call tools directly.'
          : cat
            ? `Category direct MCP endpoint for "${cat.name}" (${cat.slug}). Call tools directly.`
            : `Unknown or disabled category "${categorySlug}".`
        : state.gateway.rootMode === "progressive"
          ? "Local MCP Unified Gateway in progressive discovery mode. Use hub_list_categories or hub_search_tools to find tools, hub_describe_tool to inspect parameters, and hub_call_tool to execute."
          : "Local MCP Unified Gateway in direct mode. Call aggregated tools directly.";
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
        },
        serverInfo: {
          ...SERVER_INFO,
          name: categorySlug ? `${state.gateway.serverName}-${categorySlug}` : state.gateway.serverName,
        },
        instructions,
      });
    }

    if (method === "tools/list") {
      if (isNotification) return null;
      return jsonRpcResult(id, { tools: this.#listExposedTools(categorySlug) });
    }

    if (method === "tools/call") {
      const name = String(params.name ?? "").trim();
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
      if (!name) {
        return isNotification ? null : jsonRpcError(id, -32602, "Missing tool name");
      }
      const result = await this.#invokeExposedTool(name, toolArgs, categorySlug);
      return isNotification ? null : jsonRpcResult(id, result);
    }

    if (method === "prompts/list") {
      const prompts = await this.#listExposedPrompts(categorySlug);
      return jsonRpcResult(id, { prompts });
    }

    if (method === "prompts/get") {
      const name = String(params.name ?? "").trim();
      const promptArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
      if (!name) {
        return jsonRpcError(id, -32602, "Missing prompt name");
      }
      try {
        const result = await this.#getExposedPrompt(name, promptArgs, categorySlug);
        return jsonRpcResult(id, result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonRpcError(id, -32602, msg);
      }
    }

    return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  #resolveTargetCategory(state, categorySlug) {
    if (!categorySlug) return null;
    if (categorySlug === "uncategorized") {
      return { id: null, slug: "uncategorized", enabled: true };
    }
    return state.categories.find((c) => c.slug === categorySlug && c.enabled !== false) || null;
  }

  async #listExposedPrompts(categorySlug) {
    if (typeof this.listScopedPrompts !== "function") return [];
    const state = this.getState();
    let execContext = {};
    if (categorySlug) {
      const targetCat = this.#resolveTargetCategory(state, categorySlug);
      if (!targetCat) return [];
      execContext = { pinnedCategorySlug: targetCat.slug, pinnedCategoryId: targetCat.id };
    }
    return (await this.listScopedPrompts(execContext)) || [];
  }

  async #getExposedPrompt(name, promptArgs, categorySlug) {
    if (typeof this.getScopedPrompt !== "function") {
      throw new Error(`Prompt not found: ${name}`);
    }
    const state = this.getState();
    const scopeLabel = categorySlug ? `/mcp/c/${categorySlug}` : "/mcp";
    let execContext = {};
    if (categorySlug) {
      const targetCat = this.#resolveTargetCategory(state, categorySlug);
      if (!targetCat) {
        throw new Error(`Unknown or disabled category: ${categorySlug}`);
      }
      execContext = { pinnedCategorySlug: targetCat.slug, pinnedCategoryId: targetCat.id };
    }
    const startedAt = Date.now();
    try {
      const res = await this.getScopedPrompt(name, promptArgs, execContext);
      await this.onCallLogged?.({
        scope: scopeLabel,
        toolId: `prompt:${name}`,
        toolName: name,
        sourceType: "skills",
        sourceName: "Skills Prompts",
        categorySlug: execContext.pinnedCategorySlug || "skills",
        argsPreview: safeArgsPreview(promptArgs),
        ok: true,
        durationMs: Date.now() - startedAt,
        error: null,
      });
      return res;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.onCallLogged?.({
        scope: scopeLabel,
        toolId: `prompt:${name}`,
        toolName: name,
        sourceType: "skills",
        sourceName: "Skills Prompts",
        categorySlug: execContext.pinnedCategorySlug || "skills",
        argsPreview: safeArgsPreview(promptArgs),
        ok: false,
        durationMs: Date.now() - startedAt,
        error: errMsg.slice(0, 300),
      });
      throw err;
    }
  }

  #getCategoryScopedTools(state, catalog, targetCat) {
    const directTools = catalog.enabledTools.filter(
      (t) =>
        t.sourceType !== "rss" &&
        t.sourceType !== "skills" &&
        (targetCat.id === null ? t.categoryId === null : t.categoryId === targetCat.id),
    );
    const feeds = Array.isArray(state.feeds) ? state.feeds : [];
    const activeCatFeeds = feeds.filter(
      (f) => f.enabled !== false && (targetCat.id === null ? !f.categoryId : f.categoryId === targetCat.id),
    );
    const skills = Array.isArray(state.skills) ? state.skills : [];
    const activeCatSkills = skills.filter(
      (s) => s.enabled !== false && (targetCat.id === null ? !s.categoryId : s.categoryId === targetCat.id),
    );
    const rssTools = activeCatFeeds.length > 0 ? catalog.enabledTools.filter((t) => t.sourceType === "rss") : [];
    const skillsTools = activeCatSkills.length > 0 ? catalog.enabledTools.filter((t) => t.sourceType === "skills") : [];
    return {
      tools: [...directTools, ...rssTools, ...skillsTools],
      activeCatFeeds,
      activeCatSkills,
    };
  }

  #listExposedTools(categorySlug) {
    const state = this.getState();
    if (!categorySlug && state.gateway.rootMode === "progressive") return PROGRESSIVE_META_TOOLS;
    const catalog = buildCatalogSnapshot(state);

    if (categorySlug) {
      const targetCat = this.#resolveTargetCategory(state, categorySlug);
      if (!targetCat) return [];
      const { tools, activeCatFeeds, activeCatSkills } = this.#getCategoryScopedTools(state, catalog, targetCat);
      return tools.map((t) => {
        if (t.sourceType === "rss") {
          const scopedHint = `Scoped exclusively to ${activeCatFeeds.length} enabled RSS feed(s) in category "${targetCat.slug}".`;
          return {
            name: t.exposedName,
            description: `[RSS:${targetCat.slug}] ${t.description} (${scopedHint})`,
            inputSchema: t.inputSchema,
          };
        }
        if (t.sourceType === "skills") {
          const scopedHint = `Scoped exclusively to ${activeCatSkills.length} enabled skill(s) in category "${targetCat.slug}".`;
          return {
            name: t.exposedName,
            description: `[SKILLS:${targetCat.slug}] ${t.description} (${scopedHint})`,
            inputSchema: t.inputSchema,
          };
        }
        return {
          name: t.exposedName,
          description: `[${t.sourceType.toUpperCase()}:${t.sourceName}] ${t.description}`,
          inputSchema: t.inputSchema,
        };
      });
    }

    return catalog.enabledTools.map((t) => ({
      name: t.exposedName,
      description: `[${t.categorySlug}/${t.sourceName}] ${t.description}`,
      inputSchema: t.inputSchema,
    }));
  }

  async #invokeExposedTool(name, args, categorySlug) {
    const state = this.getState();
    const catalog = buildCatalogSnapshot(state);
    const scopeLabel = categorySlug ? `/mcp/c/${categorySlug}` : "/mcp";

    // Progressive meta-tools at root endpoint
    if (!categorySlug && state.gateway.rootMode === "progressive") {
      if (name === "hub_list_categories") {
        const uncategorizedDirect = catalog.enabledTools.filter(
          (t) => t.sourceType !== "rss" && t.sourceType !== "skills" && t.categoryId === null,
        ).length;
        const uncategorizedFeeds = (state.feeds || []).filter((f) => f.enabled !== false && !f.categoryId).length;
        const uncategorizedSkills = (state.skills || []).filter((s) => s.enabled !== false && !s.categoryId).length;
        const enabledRssCount = (catalog.rssTools || []).filter((t) => t.enabled).length;
        const enabledSkillsToolsCount = (catalog.skillsTools || []).filter((t) => t.enabled).length;
        const uncategorizedCount =
          uncategorizedDirect +
          (uncategorizedFeeds > 0 ? enabledRssCount : 0) +
          (uncategorizedSkills > 0 ? enabledSkillsToolsCount : 0);
        const list = catalog.categoryStats
          .filter((c) => c.enabled !== false)
          .map((c) => ({
            slug: c.slug,
            name: c.name,
            description: c.description || "",
            enabledTools: c.enabledTools,
            ...(c.enabledFeeds > 0 ? { enabledFeeds: c.enabledFeeds } : {}),
            ...(c.enabledSkills > 0 ? { enabledSkills: c.enabledSkills } : {}),
            directEndpoint: this.getEndpointUrl(c.slug),
          }));
        if (uncategorizedCount > 0) {
          list.push({
            slug: "uncategorized",
            name: "Uncategorized",
            description: "Tools, feeds, and skills without an assigned category",
            enabledTools: uncategorizedCount,
            ...(uncategorizedFeeds > 0 ? { enabledFeeds: uncategorizedFeeds } : {}),
            ...(uncategorizedSkills > 0 ? { enabledSkills: uncategorizedSkills } : {}),
            directEndpoint: this.getEndpointUrl("uncategorized"),
          });
        }
        return textToolResult({
          totalEnabledTools: catalog.enabledTools.length,
          ...(catalog.activeFeedCount > 0 ? { totalEnabledFeeds: catalog.activeFeedCount } : {}),
          ...(catalog.activeSkillCount > 0 ? { totalEnabledSkills: catalog.activeSkillCount } : {}),
          categories: list,
        });
      }

      if (name === "hub_search_tools") {
        const catFilter = String(args.category ?? "").trim().toLowerCase();
        const query = String(args.query ?? "").trim().toLowerCase();
        const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || 30, 1), 100);
        const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
        const matches = catalog.enabledTools
          .filter((t) => {
            if (catFilter) {
              if (t.sourceType === "rss") {
                const slugs = (t.rssCategorySlugs || []).map((s) => String(s).toLowerCase());
                if (catFilter !== "rss" && !slugs.includes(catFilter)) return false;
              } else if (t.sourceType === "skills") {
                const slugs = (t.skillsCategorySlugs || []).map((s) => String(s).toLowerCase());
                if (catFilter !== "skills" && !slugs.includes(catFilter)) return false;
              } else if (t.categorySlug.toLowerCase() !== catFilter) {
                return false;
              }
            }
            if (!query) return true;
            const rssSlugs = Array.isArray(t.rssCategorySlugs) ? t.rssCategorySlugs.join(" ") : "";
            const skillsSlugs = Array.isArray(t.skillsCategorySlugs) ? t.skillsCategorySlugs.join(" ") : "";
            const haystack = `${t.toolId} ${t.exposedName} ${t.originalName} ${t.sourceName} ${t.categoryName} ${rssSlugs} ${skillsSlugs} ${t.description}`.toLowerCase();
            return haystack.includes(query);
          });
        const tools = matches
          .slice(offset, offset + limit)
          .map((t) => ({
            toolId: t.toolId,
            exposedName: t.exposedName,
            sourceType: t.sourceType,
            sourceName: t.sourceName,
            category: t.categorySlug,
            ...(t.sourceType === "rss" ? { rssCategories: t.rssCategorySlugs || [] } : {}),
            ...(t.sourceType === "skills" ? { skillCategories: t.skillsCategorySlugs || [] } : {}),
            description: t.description,
          }));
        const end = offset + tools.length;
        return textToolResult({ count: tools.length, total: matches.length, nextOffset: end < matches.length ? end : null, tools });
      }

      if (name === "hub_describe_tool") {
        const key = String(args.toolId ?? "").trim();
        const tool = catalog.enabledTools.find((t) => t.toolId === key || t.exposedName === key);
        if (!tool) {
          return textToolResult({ error: `Tool not found or disabled: ${key}` }, true);
        }
        return textToolResult({
          toolId: tool.toolId,
          exposedName: tool.exposedName,
          sourceType: tool.sourceType,
          sourceName: tool.sourceName,
          category: tool.categorySlug,
          ...(tool.sourceType === "rss" ? { rssCategories: tool.rssCategorySlugs || [] } : {}),
          ...(tool.sourceType === "skills" ? { skillCategories: tool.skillsCategorySlugs || [] } : {}),
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }

      if (name === "hub_call_tool") {
        const key = String(args.toolId ?? "").trim();
        const toolArgs =
          args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
            ? args.arguments
            : {};
        const tool = catalog.enabledTools.find((t) => t.toolId === key || t.exposedName === key);
        if (!tool) {
          return textToolResult({ error: `Tool not found or disabled: ${key}` }, true);
        }
        return await this.#runAndLog(tool, toolArgs, scopeLabel, {});
      }

      // Also allow calling an exposedName directly if a client already cached it
      const directFallback = catalog.enabledTools.find((t) => t.exposedName === name || t.toolId === name);
      if (directFallback) {
        return await this.#runAndLog(directFallback, args, scopeLabel, {});
      }
      return textToolResult({ error: `Unknown tool: ${name}` }, true);
    }

    // Category direct endpoint OR root direct mode
    let pool = catalog.enabledTools;
    let execContext = {};
    if (categorySlug) {
      const targetCat =
        categorySlug === "uncategorized"
          ? { id: null, slug: "uncategorized", enabled: true }
          : state.categories.find((c) => c.slug === categorySlug && c.enabled !== false);
      if (!targetCat) {
        return textToolResult({ error: `Unknown or disabled category: ${categorySlug}` }, true);
      }
      const scoped = this.#getCategoryScopedTools(state, catalog, targetCat);
      pool = scoped.tools;
      execContext = {
        pinnedCategorySlug: targetCat.slug,
        pinnedCategoryId: targetCat.id,
      };
    }

    const tool = pool.find((t) => t.exposedName === name || t.toolId === name);
    if (!tool) {
      return textToolResult({ error: `Tool not found or disabled in ${scopeLabel}: ${name}` }, true);
    }
    return await this.#runAndLog(tool, args, scopeLabel, execContext);
  }

  async #runAndLog(tool, toolArgs, scopeLabel, execContext = {}) {
    const startedAt = Date.now();
    try {
      const result = await this.executeCatalogTool(tool, toolArgs, execContext);
      const durationMs = Date.now() - startedAt;
      await this.onCallLogged?.({
        scope: scopeLabel,
        toolId: tool.toolId,
        toolName: tool.exposedName,
        sourceType: tool.sourceType,
        sourceName: tool.sourceName,
        categorySlug: execContext.pinnedCategorySlug || tool.categorySlug,
        argsPreview: safeArgsPreview(toolArgs),
        ok: !result?.isError,
        durationMs,
        error: result?.isError ? String(result?.content?.[0]?.text || "").slice(0, 200) : null,
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.onCallLogged?.({
        scope: scopeLabel,
        toolId: tool.toolId,
        toolName: tool.exposedName,
        sourceType: tool.sourceType,
        sourceName: tool.sourceName,
        categorySlug: execContext.pinnedCategorySlug || tool.categorySlug,
        argsPreview: safeArgsPreview(toolArgs),
        ok: false,
        durationMs,
        error: errMsg.slice(0, 300),
      });
      return textToolResult({ error: errMsg }, true);
    }
  }
}
