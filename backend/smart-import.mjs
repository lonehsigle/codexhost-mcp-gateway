/**
 * Smart Quick Import engine:
 * 1. Fetches documentation URLs (including GitHub repo README auto-resolution).
 * 2. Local zero-dependency extractor: mines mcpServers JSON, CLI commands
 *    (`claude mcp add`, `codex mcp add`, `npx -y ...`, `uvx ...`), cURL commands,
 *    OpenAPI 3 specs, and remote `/mcp` or `/sse` URLs from raw docs.
 * 3. Placeholder detector: highlights `<YOUR_API_KEY>`, `sk-xxx`, empty env vars, etc.
 *    so beginners only fill the missing secret fields without editing raw JSON.
 * 4. User-configured OpenAI-compatible AI Gateway fallback parser for messy/prose docs.
 */

import {
  AUTH_TYPES,
  ensureObjectSchema,
  HTTP_METHODS,
  parseCurlCommand,
  parseMcpServersJson,
  parseOpenApiSpec,
  sanitizeToolName,
} from "../shared/models.mjs";

const MAX_FETCH_CHARS = 200_000;
const MAX_AI_INPUT_CHARS = 28_000;
const FETCH_TIMEOUT_MS = 15_000;
const AI_TIMEOUT_MS = 45_000;

const PLACEHOLDER_RE =
  /^(?:<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|YOUR_[A-Z0-9_]+|REPLACE_[A-Z0-9_]+|INSERT_[A-Z0-9_]+|ENTER_[A-Z0-9_]+|CHANGE_ME|TODO|sk-x+|xxx+|your[-_ ]?(?:api[-_ ]?key|token|secret)|Bearer\s+(?:<[^>]+>|YOUR_[A-Z0-9_]+|xxx+|sk-x+))$/i;

function isPlaceholderValue(val) {
  const s = String(val ?? "").trim();
  if (!s) return true;
  if (PLACEHOLDER_RE.test(s)) return true;
  if (/<(?:your|api|token|key|secret)[^>]*>/i.test(s)) return true;
  return false;
}

function htmlToReadableText(html) {
  let text = String(html ?? "");
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n");
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `\n\`\`\`\n${inner}\n\`\`\`\n`);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|section|article)>/gi, "\n");
  text = text.replace(/<[^>]+>/g, "");
  text = text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

export async function fetchDocumentContent(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }

  // If user pasted a GitHub repository homepage, try raw README.md first
  const ghRepoMatch = parsed.hostname === "github.com"
    ? parsed.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
    : null;
  if (ghRepoMatch) {
    const [, owner, repo] = ghRepoMatch;
    for (const branch of ["main", "master"]) {
      for (const readmeName of ["README.md", "readme.md"]) {
        try {
          const rawRes = await fetch(
            `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${readmeName}`,
            { signal: AbortSignal.timeout(8_000) },
          );
          if (rawRes.ok) {
            const md = await rawRes.text();
            return {
              text: md.slice(0, MAX_FETCH_CHARS),
              resolvedUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${readmeName}`,
            };
          }
        } catch {
          // Try next branch/file
        }
      }
    }
  }

  const res = await fetch(parsed.href, {
    headers: { Accept: "text/markdown, text/plain, application/json, text/html;q=0.9" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch document (HTTP ${res.status} ${res.statusText})`);
  }
  const body = (await res.text()).slice(0, MAX_FETCH_CHARS);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const text = ct.includes("text/html") || /^\s*<!doctype\s+html/i.test(body)
    ? htmlToReadableText(body)
    : body;
  return { text, resolvedUrl: res.url || parsed.href };
}

function extractCodeBlocks(text) {
  const blocks = [];
  const re = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  for (const m of String(text ?? "").matchAll(re)) {
    blocks.push({ lang: (m[1] || "").toLowerCase(), content: m[2].trim() });
  }
  return blocks;
}

function parseCliMcpLines(text) {
  const results = [];
  const joined = String(text ?? "").replace(/\\\r?\n/g, " ");
  const lines = joined.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^\$\s+/, "");
    if (!line) continue;

    // 1. `claude mcp add [--transport http|sse|stdio] <name> <target> [--header "K: V"] ...`
    if (/^claude\s+mcp\s+add\b/i.test(line)) {
      const transportMatch = line.match(/(?:--transport|-t)\s+(http|sse|stdio)/i);
      const headers = {};
      for (const hm of line.matchAll(/(?:--header|-H)\s+["']([^"']+)["']/gi)) {
        const sep = hm[1].indexOf(":");
        if (sep > 0) headers[hm[1].slice(0, sep).trim()] = hm[1].slice(sep + 1).trim();
      }
      const env = {};
      for (const em of line.matchAll(/(?:--env|-e)\s+["']?([A-Za-z0-9_]+)=([^"'\s]+)["']?/gi)) {
        env[em[1]] = em[2];
      }
      const stripped = line
        .replace(/^claude\s+mcp\s+add\b/i, "")
        .replace(/(?:--transport|-t)\s+\S+/gi, "")
        .replace(/(?:--scope|-s)\s+\S+/gi, "")
        .replace(/(?:--header|-H)\s+["'][^"']+["']/gi, "")
        .replace(/(?:--env|-e)\s+["']?[A-Za-z0-9_]+=[^"'\s]+["']?/gi, "")
        .trim();
      const ddIdx = stripped.indexOf(" -- ");
      if (ddIdx > 0) {
        const name = stripped.slice(0, ddIdx).trim().split(/\s+/)[0];
        const cmdParts = stripped.slice(ddIdx + 4).trim().split(/\s+/);
        if (name && cmdParts[0]) {
          results.push({
            name,
            transport: "stdio",
            command: cmdParts[0],
            args: cmdParts.slice(1),
            env,
            headers: {},
            url: "",
            cwd: "",
            description: `Extracted from claude mcp add (${name})`,
          });
          continue;
        }
      }
      const parts = stripped.split(/\s+/).filter(Boolean);
      const urlPart = parts.find((p) => /^https?:\/\//i.test(p));
      if (urlPart) {
        const name = parts.find((p) => p !== urlPart && !p.startsWith("-")) || "remote_mcp";
        const t = transportMatch?.[1]?.toLowerCase() === "sse" ? "sse" : "http";
        results.push({
          name,
          transport: t,
          url: urlPart.replace(/^["']|["']$/g, ""),
          headers,
          command: "",
          args: [],
          cwd: "",
          env: {},
          description: `Extracted from claude mcp add (${name})`,
        });
        continue;
      }
    }

    // 2. `codex mcp add <name> --url <url>` or `codex mcp add <name> -- npx ...`
    if (/^codex\s+mcp\s+add\b/i.test(line)) {
      const rest = line.replace(/^codex\s+mcp\s+add\b/i, "").trim();
      const urlMatch = rest.match(/--url\s+["']?(https?:\/\/[^\s"']+)["']?/i);
      const nameMatch = rest.match(/^([a-zA-Z0-9._-]+)/);
      if (urlMatch && nameMatch) {
        results.push({
          name: nameMatch[1],
          transport: "http",
          url: urlMatch[1],
          headers: {},
          command: "",
          args: [],
          cwd: "",
          env: {},
          description: `Extracted from codex mcp add (${nameMatch[1]})`,
        });
        continue;
      }
      const ddIdx = rest.indexOf(" -- ");
      if (ddIdx > 0 && nameMatch) {
        const cmdParts = rest.slice(ddIdx + 4).trim().split(/\s+/);
        if (cmdParts[0]) {
          results.push({
            name: nameMatch[1],
            transport: "stdio",
            command: cmdParts[0],
            args: cmdParts.slice(1),
            env: {},
            headers: {},
            url: "",
            cwd: "",
            description: `Extracted from codex mcp add (${nameMatch[1]})`,
          });
          continue;
        }
      }
    }

    // 3. Standalone `npx -y @scope/mcp-server...` or `uvx mcp-server-...`
    const pkgMatch = line.match(/^(npx|uvx)\s+((?:-y\s+)?(?:@?[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]*mcp[a-zA-Z0-9._-]*)(?:\s+(.*))?$/i);
    if (pkgMatch) {
      const cmd = pkgMatch[1];
      const args = line.slice(cmd.length).trim().split(/\s+/).filter(Boolean);
      const pkgName = pkgMatch[2].replace(/^-y\s+/, "");
      const shortName = sanitizeToolName(pkgName.split("/").pop() || "mcp_server", "mcp_server");
      results.push({
        name: shortName,
        transport: "stdio",
        command: cmd,
        args,
        env: {},
        headers: {},
        url: "",
        cwd: "",
        description: `Extracted from ${cmd} command`,
      });
    }
  }
  return results;
}

function extractCurlSnippets(text) {
  const apis = [];
  const blocks = extractCodeBlocks(text);
  const candidates = blocks.map((b) => b.content);
  candidates.push(String(text ?? ""));

  const seenRaw = new Set();
  for (const chunk of candidates) {
    const normalized = chunk.replace(/\\\r?\n/g, " ");
    for (const line of normalized.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/^\$\s+/, "");
      if (!/^curl\s+/i.test(trimmed)) continue;
      if (seenRaw.has(trimmed)) continue;
      seenRaw.add(trimmed);
      try {
        apis.push(parseCurlCommand(trimmed));
      } catch {
        // Ignore unparseable curl fragments
      }
    }
  }
  return apis;
}

export function detectPlaceholders(upstreams, apis) {
  const placeholders = [];
  upstreams.forEach((up, idx) => {
    if (up.env && typeof up.env === "object") {
      for (const [k, v] of Object.entries(up.env)) {
        if (isPlaceholderValue(v)) {
          placeholders.push({
            id: `up:${idx}:env:${k}`,
            targetType: "mcp",
            targetIndex: idx,
            targetName: up.name,
            fieldGroup: "env",
            fieldKey: k,
            label: `${up.name} · 环境变量 ${k}`,
            currentValue: String(v ?? ""),
          });
        }
      }
    }
    if (up.headers && typeof up.headers === "object") {
      for (const [k, v] of Object.entries(up.headers)) {
        if (isPlaceholderValue(v)) {
          placeholders.push({
            id: `up:${idx}:header:${k}`,
            targetType: "mcp",
            targetIndex: idx,
            targetName: up.name,
            fieldGroup: "headers",
            fieldKey: k,
            label: `${up.name} · 请求头 ${k}`,
            currentValue: String(v ?? ""),
          });
        }
      }
    }
  });

  apis.forEach((api, idx) => {
    if (api.auth?.type === "bearer" && isPlaceholderValue(api.auth.token)) {
      placeholders.push({
        id: `api:${idx}:auth:token`,
        targetType: "api",
        targetIndex: idx,
        targetName: api.name,
        fieldGroup: "authToken",
        fieldKey: "token",
        label: `${api.name} · Bearer Token`,
        currentValue: String(api.auth.token ?? ""),
      });
    } else if (api.auth?.type === "apikey" && isPlaceholderValue(api.auth.token)) {
      placeholders.push({
        id: `api:${idx}:auth:token`,
        targetType: "api",
        targetIndex: idx,
        targetName: api.name,
        fieldGroup: "authToken",
        fieldKey: api.auth.headerName || "X-API-Key",
        label: `${api.name} · API Key (${api.auth.headerName || "X-API-Key"})`,
        currentValue: String(api.auth.token ?? ""),
      });
    }
    if (api.headers && typeof api.headers === "object") {
      for (const [k, v] of Object.entries(api.headers)) {
        if (isPlaceholderValue(v)) {
          placeholders.push({
            id: `api:${idx}:header:${k}`,
            targetType: "api",
            targetIndex: idx,
            targetName: api.name,
            fieldGroup: "headers",
            fieldKey: k,
            label: `${api.name} · 请求头 ${k}`,
            currentValue: String(v ?? ""),
          });
        }
      }
    }
  });

  return placeholders;
}

function dedupeUpstreams(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key =
      item.transport === "stdio"
        ? `stdio:${item.command}:${(item.args || []).join(" ")}`
        : `${item.transport}:${item.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function dedupeApis(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = `${item.method}:${item.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Local zero-dependency document extractor.
 */
export function extractFromDocumentLocal(rawText, sourceUrl = "") {
  const text = String(rawText ?? "").trim();
  const upstreams = [];
  const apis = [];

  // 1. Try whole text as JSON first (mcpServers or OpenAPI)
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed.paths) {
        apis.push(...parseOpenApiSpec(text, sourceUrl));
      } else {
        upstreams.push(...parseMcpServersJson(text));
      }
    } catch {
      // Not pure JSON
    }
  }

  // 2. Inspect fenced code blocks for JSON / OpenAPI
  const blocks = extractCodeBlocks(text);
  for (const block of blocks) {
    if (block.content.startsWith("{")) {
      try {
        const parsed = JSON.parse(block.content);
        if (parsed.paths) {
          apis.push(...parseOpenApiSpec(block.content, sourceUrl));
        } else {
          upstreams.push(...parseMcpServersJson(block.content));
        }
      } catch {
        // Ignore non-MCP JSON examples
      }
    }
  }

  // 3. CLI commands (`claude mcp add`, `codex mcp add`, `npx -y ...mcp...`, `uvx ...`)
  upstreams.push(...parseCliMcpLines(text));

  // 4. cURL examples
  apis.push(...extractCurlSnippets(text));

  // 5. Fallback: detect explicit remote MCP endpoints (`https://.../mcp` or `/sse`)
  if (upstreams.length === 0) {
    const urlMatches = text.matchAll(/https?:\/\/[^\s"'`)<>]+?(?:\/mcp|\/sse)(?:\/|\b)/gi);
    for (const m of urlMatches) {
      const foundUrl = m[0].replace(/[.,;]+$/, "");
      try {
        const u = new URL(foundUrl);
        const name = sanitizeToolName(u.hostname.replace(/^www\./, "").split(".")[0] + "_mcp", "remote_mcp");
        upstreams.push({
          name,
          transport: /\/sse\/?$/i.test(u.pathname) ? "sse" : "http",
          url: foundUrl,
          headers: {},
          command: "",
          args: [],
          cwd: "",
          env: {},
          description: `Detected MCP endpoint from documentation`,
        });
      } catch {
        // Ignore invalid URL
      }
    }
  }

  const finalUpstreams = dedupeUpstreams(upstreams);
  const finalApis = dedupeApis(apis);
  const placeholders = detectPlaceholders(finalUpstreams, finalApis);

  return {
    mode: "local",
    summary:
      finalUpstreams.length + finalApis.length > 0
        ? `本地规则共识别出 ${finalUpstreams.length} 个 MCP 服务、${finalApis.length} 个 HTTP API 工具（含 ${placeholders.length} 项待填密钥/占位符）。`
        : "本地规则未从文档中识别出标准 JSON / 命令 / cURL；你可以配置并使用「AI 辅助解析」提取纯文本接口文档。",
    upstreams: finalUpstreams,
    apis: finalApis,
    placeholders,
  };
}

function buildChatCompletionsUrl(rawBaseUrl) {
  const clean = String(rawBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(clean)) {
    throw new Error("Invalid AI gateway Base URL (must start with http:// or https://)");
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export async function testAiGatewayConfig(aiConfig) {
  const url = buildChatCompletionsUrl(aiConfig?.baseUrl);
  const model = String(aiConfig?.model ?? "").trim();
  if (!model) throw new Error("AI model name is required");

  const headers = { "Content-Type": "application/json" };
  if (aiConfig?.apiKey) headers.Authorization = `Bearer ${String(aiConfig.apiKey).trim()}`;

  const startedAt = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 16,
      messages: [{ role: "user", content: "Reply with OK" }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`AI gateway HTTP ${res.status}: ${text.slice(0, 220)}`);
  }
  const data = JSON.parse(text);
  const reply = data?.choices?.[0]?.message?.content || "OK";
  return { ok: true, durationMs: Date.now() - startedAt, reply: String(reply).trim().slice(0, 80) };
}

/**
 * Use the user's own OpenAI-compatible AI gateway to extract structured MCPs & HTTP APIs
 * from arbitrary prose documentation.
 */
export async function extractWithUserAiGateway({ rawText, sourceUrl = "", aiConfig }) {
  const url = buildChatCompletionsUrl(aiConfig?.baseUrl);
  const model = String(aiConfig?.model ?? "").trim();
  if (!model) throw new Error("Please configure AI model name in Gateway & Storage settings first");

  const headers = { "Content-Type": "application/json" };
  if (aiConfig?.apiKey) headers.Authorization = `Bearer ${String(aiConfig.apiKey).trim()}`;

  const docExcerpt = String(rawText ?? "").slice(0, MAX_AI_INPUT_CHARS);
  const systemPrompt = `You extract MCP server configurations and HTTP REST API endpoints from user-provided documentation into strict JSON.
Return ONLY valid JSON with no markdown prose outside JSON, matching this exact schema:
{
  "summary": "1-sentence summary in Chinese",
  "upstreams": [
    {
      "name": "short_identifier",
      "description": "what this MCP does",
      "transport": "http" | "sse" | "stdio",
      "url": "https://... (for http/sse)",
      "headers": { "Key": "Value or <YOUR_TOKEN>" },
      "command": "npx/node/uvx (for stdio)",
      "args": ["-y", "pkg"],
      "env": { "API_KEY": "<YOUR_API_KEY>" }
    }
  ],
  "apis": [
    {
      "name": "tool_snake_name",
      "description": "clear description for AI models",
      "method": "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      "url": "https://api.example.com/v1/items/{id}",
      "auth": { "type": "none" | "bearer" | "apikey" | "basic", "token": "<YOUR_API_KEY>", "headerName": "X-API-Key" },
      "headers": {},
      "queryParams": ["q"],
      "bodyTemplate": "",
      "inputSchema": { "type": "object", "properties": { "id": { "type": "string", "description": "..." } }, "required": ["id"] }
    }
  ]
}
Rules:
- Put MCP servers in "upstreams" and ordinary HTTP REST endpoints in "apis".
- Keep unknown secret values as "<YOUR_API_KEY>" or "<YOUR_TOKEN>" so the UI prompts the user to fill them.
- If a remote MCP uses OAuth browser sign-in, omit fake Authorization headers.`;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `${sourceUrl ? `Source URL: ${sourceUrl}\n\n` : ""}Documentation:\n${docExcerpt}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`AI gateway HTTP ${res.status}: ${bodyText.slice(0, 260)}`);
  }

  const parsedResp = JSON.parse(bodyText);
  let content = String(parsedResp?.choices?.[0]?.message?.content ?? "").trim();
  if (!content) throw new Error("AI gateway returned empty content");

  // Strip optional ```json ... ``` wrapper
  const fenced = content.match(/```(?:json)?\r?\n([\s\S]*?)```/i);
  if (fenced) content = fenced[1].trim();
  const firstBrace = content.indexOf("{");
  const lastBrace = content.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    content = content.slice(firstBrace, lastBrace + 1);
  }

  const extracted = JSON.parse(content);
  const rawUpstreams = Array.isArray(extracted.upstreams) ? extracted.upstreams : [];
  const rawApis = Array.isArray(extracted.apis) ? extracted.apis : [];

  const upstreams = rawUpstreams
    .filter((u) => u && typeof u === "object" && (u.command || u.url))
    .map((u, idx) => {
      const transport = ["stdio", "http", "sse"].includes(u.transport)
        ? u.transport
        : u.command
          ? "stdio"
          : "http";
      return {
        name: sanitizeToolName(u.name || `mcp_${idx + 1}`, `mcp_${idx + 1}`),
        description: String(u.description || "").trim(),
        transport,
        url: transport !== "stdio" ? String(u.url || "").trim() : "",
        headers: u.headers && typeof u.headers === "object" ? u.headers : {},
        command: transport === "stdio" ? String(u.command || "").trim() : "",
        args: transport === "stdio" && Array.isArray(u.args) ? u.args.map(String) : [],
        cwd: "",
        env: transport === "stdio" && u.env && typeof u.env === "object" ? u.env : {},
      };
    });

  const apis = rawApis
    .filter((a) => a && typeof a === "object" && typeof a.url === "string" && /^https?:\/\//i.test(a.url.trim()))
    .map((a, idx) => {
      const method = HTTP_METHODS.includes(String(a.method || "GET").toUpperCase())
        ? String(a.method || "GET").toUpperCase()
        : "GET";
      const rawAuth = a.auth && typeof a.auth === "object" ? a.auth : { type: "none" };
      const authType = AUTH_TYPES.includes(rawAuth.type) ? rawAuth.type : "none";
      return {
        name: sanitizeToolName(a.name || `api_${idx + 1}`, `api_${idx + 1}`),
        description: String(a.description || `${method} ${a.url}`).trim(),
        method,
        url: a.url.trim(),
        auth: {
          type: authType,
          ...(rawAuth.token ? { token: String(rawAuth.token) } : {}),
          ...(rawAuth.headerName ? { headerName: String(rawAuth.headerName) } : {}),
          ...(rawAuth.username ? { username: String(rawAuth.username) } : {}),
          ...(rawAuth.password ? { password: String(rawAuth.password) } : {}),
        },
        headers: a.headers && typeof a.headers === "object" ? a.headers : {},
        queryParams: Array.isArray(a.queryParams) ? a.queryParams.map(String) : [],
        bodyTemplate: typeof a.bodyTemplate === "string" ? a.bodyTemplate : "",
        inputSchema: ensureObjectSchema(a.inputSchema),
      };
    });

  const finalUpstreams = dedupeUpstreams(upstreams);
  const finalApis = dedupeApis(apis);
  const placeholders = detectPlaceholders(finalUpstreams, finalApis);

  return {
    mode: "ai",
    summary: String(extracted.summary || "").trim() || `AI 已解析出 ${finalUpstreams.length} 个 MCP 与 ${finalApis.length} 个 HTTP API。`,
    upstreams: finalUpstreams,
    apis: finalApis,
    placeholders,
  };
}
