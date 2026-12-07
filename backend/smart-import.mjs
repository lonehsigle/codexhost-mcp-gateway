/**
 * Smart Quick Import engine:
 * 1. Fetches documentation URLs (including GitHub repo README auto-resolution).
 * 2. Local zero-dependency extractor: mines mcpServers JSON, CLI commands
 *    (`claude mcp add`, `codex mcp add`, `npx -y ...`, `uvx ...`), cURL commands,
 *    OpenAPI 3 specs, and remote `/mcp` or `/sse` URLs from raw docs.
 * 3. Placeholder detector: highlights `<YOUR_API_KEY>`, `sk-xxx`, empty env vars, etc.
 *    so beginners only fill the missing secret fields without editing raw JSON.
 * 4. Shared structured-JSON normalizer used by CodexHost session parsing (`codexhost-session.mjs`).
 */

import {
  AUTH_TYPES,
  ensureObjectSchema,
  HTTP_METHODS,
  normalizeFeedUrlInput,
  parseCurlCommand,
  parseMcpServersJson,
  parseOpenApiSpec,
  parseOpmlXml,
  sanitizeToolName,
} from "../shared/models.mjs";

const MAX_FETCH_CHARS = 200_000;
const MAX_FETCH_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const BINARY_CONTENT_TYPE_RE =
  /^(?:image\/|video\/|audio\/|font\/|application\/(?:octet-stream|zip|gzip|x-tar|pdf|wasm))/i;

const PLACEHOLDER_RE =
  /^(?:<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|YOUR_[A-Z0-9_]+|REPLACE_[A-Z0-9_]+|INSERT_[A-Z0-9_]+|ENTER_[A-Z0-9_]+|CHANGE_ME|TODO|sk-x+|xxx+|your[-_ ]?(?:api[-_ ]?key|token|secret)|Bearer\s+(?:<[^>]+>|YOUR_[A-Z0-9_]+|xxx+|sk-x+))$/i;

function isNonEmptyPlaceholderValue(val) {
  const s = String(val ?? "").trim();
  if (!s) return false;
  if (PLACEHOLDER_RE.test(s)) return true;
  if (/<(?:your|api|token|key|secret)[^>]*>/i.test(s)) return true;
  return false;
}

function isPlaceholderValue(val) {
  const s = String(val ?? "").trim();
  if (!s) return true;
  return isNonEmptyPlaceholderValue(s);
}

async function readBoundedResponseText(res, maxBytes = MAX_FETCH_BYTES) {
  const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (ct && BINARY_CONTENT_TYPE_RE.test(ct)) {
    throw new Error(`Unsupported binary document content-type: ${ct}`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text()).slice(0, MAX_FETCH_CHARS);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        totalBytes = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8").slice(0, MAX_FETCH_CHARS);
}

function splitShellCommandLine(raw) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let escaped = false;
  for (const ch of String(raw ?? "")) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function normalizeStdioCommandAndArgs(rawCommand, rawArgs) {
  let command = String(rawCommand ?? "").trim();
  let args = Array.isArray(rawArgs) ? rawArgs.map((item) => String(item ?? "")).filter((s) => s.length > 0) : [];
  if (command && args.length === 0 && /\s/.test(command)) {
    const tokens = splitShellCommandLine(command);
    const first = (tokens[0] || "").toLowerCase();
    const looksLikeInlineInvocation =
      tokens.length > 1 &&
      (/^(?:npx|uvx|uv|node|nodejs|python|python3|deno|bun|bunx|docker|podman|pipx|npx\.cmd)$/.test(first) ||
        tokens.slice(1).some((t) => t.startsWith("-")));
    if (looksLikeInlineInvocation) {
      command = tokens[0];
      args = tokens.slice(1);
    }
  }
  return { command, args };
}

function extractBalancedJsonObjects(text) {
  const s = String(text ?? "");
  const objects = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const slice = s.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              objects.push(parsed);
            }
          } catch {
            // Not a valid JSON object (e.g. prose `{id}` placeholder)
          }
          start = -1;
        }
      }
    }
  }
  return objects;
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
            const md = await readBoundedResponseText(rawRes);
            return {
              text: md,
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
  const body = await readBoundedResponseText(res);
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

export function detectPlaceholders(upstreams, apis, feeds = []) {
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
    if (up.transport === "stdio" && Array.isArray(up.args)) {
      up.args.forEach((rawArg, aIdx) => {
        const argStr = String(rawArg ?? "");
        const prev = aIdx > 0 ? String(up.args[aIdx - 1] ?? "").trim() : "";
        const prevLabel = prev.startsWith("-") ? prev : `#${aIdx + 1}`;
        // Check `KEY=<PLACEHOLDER>` / `--token=<PLACEHOLDER>` first so the flag prefix is preserved
        const eqIdx = argStr.indexOf("=");
        if (eqIdx > 0) {
          const rhs = argStr.slice(eqIdx + 1);
          if (isNonEmptyPlaceholderValue(rhs)) {
            const lhs = argStr.slice(0, eqIdx + 1);
            placeholders.push({
              id: `up:${idx}:arg:${aIdx}`,
              targetType: "mcp",
              targetIndex: idx,
              targetName: up.name,
              fieldGroup: "arg",
              fieldKey: String(aIdx),
              argIndex: aIdx,
              argPrefix: lhs,
              label: `${up.name} · 启动参数 ${argStr.slice(0, eqIdx)}`,
              currentValue: rhs,
            });
            return;
          }
        }
        // Check `Header: Bearer <PLACEHOLDER>` or `Header: <PLACEHOLDER>` style args
        const colonIdx = argStr.indexOf(":");
        if (colonIdx > 0 && !argStr.startsWith("http://") && !argStr.startsWith("https://")) {
          const afterColon = argStr.slice(colonIdx + 1);
          const bearerMatch = afterColon.match(/^(\s*Bearer\s+)(.+)$/i);
          if (bearerMatch && isNonEmptyPlaceholderValue(bearerMatch[2])) {
            placeholders.push({
              id: `up:${idx}:arg:${aIdx}`,
              targetType: "mcp",
              targetIndex: idx,
              targetName: up.name,
              fieldGroup: "arg",
              fieldKey: String(aIdx),
              argIndex: aIdx,
              argPrefix: `${argStr.slice(0, colonIdx + 1)}${bearerMatch[1]}`,
              label: `${up.name} · 启动参数 ${argStr.slice(0, colonIdx).trim()}`,
              currentValue: bearerMatch[2].trim(),
            });
            return;
          }
        }
        if (isNonEmptyPlaceholderValue(argStr)) {
          placeholders.push({
            id: `up:${idx}:arg:${aIdx}`,
            targetType: "mcp",
            targetIndex: idx,
            targetName: up.name,
            fieldGroup: "arg",
            fieldKey: String(aIdx),
            argIndex: aIdx,
            argPrefix: "",
            label: `${up.name} · 启动参数 ${prevLabel}`,
            currentValue: argStr,
          });
        }
      });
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

  (Array.isArray(feeds) ? feeds : []).forEach((feed, idx) => {
    if (feed?.headers && typeof feed.headers === "object") {
      for (const [k, v] of Object.entries(feed.headers)) {
        if (isPlaceholderValue(v)) {
          placeholders.push({
            id: `rss:${idx}:header:${k}`,
            targetType: "rss",
            targetIndex: idx,
            targetName: feed.name,
            fieldGroup: "headers",
            fieldKey: k,
            label: `${feed.name} · 请求头 ${k}`,
            currentValue: String(v ?? ""),
          });
        }
      }
    }
  });

  return placeholders;
}

function dedupeFeeds(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = String(item?.url ?? "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function deriveFeedNameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const redditMatch = u.pathname.match(/^\/(r\/[^/]+)/i);
    if ((u.hostname === "reddit.com" || u.hostname.endsWith(".reddit.com")) && redditMatch) {
      return `Reddit ${redditMatch[1]}`;
    }
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "RSS Feed";
  }
}

function extractFeedDraftsFromText(text, sourceUrl = "") {
  const feeds = [];

  // 1. OPML document
  if (/<opml\b/i.test(text) || (/<outline\b/i.test(text) && /xmlurl\s*=/i.test(text))) {
    try {
      const parsed = parseOpmlXml(text);
      for (const d of parsed) {
        feeds.push({
          name: d.name,
          url: d.url,
          description: d.description || "",
          tags: Array.isArray(d.tags) ? d.tags : [],
          headers: {},
          redditJsonMode: /reddit\.com/i.test(d.url),
        });
      }
      if (feeds.length > 0) return feeds;
    } catch {
      // Fall through
    }
  }

  // 2. Fetched raw RSS / Atom XML or JSON Feed document from sourceUrl
  if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
    const looksLikeXmlFeed =
      /<rss(?:\s[^>]*)?>/i.test(text) ||
      (/<feed(?:\s[^>]*)?>/i.test(text) && (/<entry(?:\s[^>]*)?>/i.test(text) || /atom/i.test(text)));
    let jsonFeedTitle = "";
    if (!looksLikeXmlFeed && text.startsWith("{")) {
      try {
        const j = JSON.parse(text);
        if (typeof j?.version === "string" && j.version.includes("jsonfeed.org") && Array.isArray(j.items)) {
          jsonFeedTitle = String(j.title || "").trim();
        }
      } catch {
        // Ignore
      }
    }
    if (looksLikeXmlFeed || jsonFeedTitle) {
      const titleMatch = looksLikeXmlFeed ? text.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i) : null;
      const rawTitle = jsonFeedTitle || (titleMatch ? titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim() : "");
      feeds.push({
        name: rawTitle || deriveFeedNameFromUrl(sourceUrl),
        url: normalizeFeedUrlInput(sourceUrl, { convertReddit: true }),
        description: `Detected RSS/Atom feed from ${sourceUrl}`,
        tags: /reddit\.com/i.test(sourceUrl) ? ["reddit"] : [],
        headers: {},
        redditJsonMode: /reddit\.com/i.test(sourceUrl),
      });
      return feeds;
    }
  }

  // 3. Explicit RSS/Atom/JSON Feed URLs or Reddit subreddit URLs in raw text
  const urlMatches = String(text ?? "").matchAll(/https?:\/\/[^\s"'`)<>]+/gi);
  for (const m of urlMatches) {
    const rawUrl = m[0].replace(/[.,;]+$/, "");
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname;
    const isRedditSub =
      (host === "reddit.com" || host.endsWith(".reddit.com")) &&
      /^\/r\/[^/]+/i.test(pathname) &&
      !/\/comments\//i.test(pathname);
    const isExplicitFeed =
      /\.(?:rss|atom)(?:$|\?)/i.test(pathname) ||
      /\/(?:rss|atom|feed|index)\.xml$/i.test(pathname) ||
      /\/feed\.json$/i.test(pathname) ||
      /\/feed\/?$/i.test(pathname) ||
      host === "hnrss.org";

    if (isRedditSub || isExplicitFeed) {
      const normalized = normalizeFeedUrlInput(rawUrl, { convertReddit: true });
      feeds.push({
        name: deriveFeedNameFromUrl(normalized),
        url: normalized,
        description: isRedditSub ? `Reddit subreddit RSS feed (${normalized})` : `RSS/Atom feed (${normalized})`,
        tags: isRedditSub ? ["reddit"] : [],
        headers: {},
        redditJsonMode: isRedditSub,
      });
    }
  }

  return feeds;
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
  const feeds = extractFeedDraftsFromText(text, sourceUrl);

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
  const finalFeeds = dedupeFeeds(feeds);
  const placeholders = detectPlaceholders(finalUpstreams, finalApis, finalFeeds);

  const summaryParts = [];
  if (finalUpstreams.length > 0) summaryParts.push(`${finalUpstreams.length} 个 MCP 服务`);
  if (finalApis.length > 0) summaryParts.push(`${finalApis.length} 个 HTTP API 工具`);
  if (finalFeeds.length > 0) summaryParts.push(`${finalFeeds.length} 个 RSS 订阅源`);

  return {
    mode: "local",
    summary:
      summaryParts.length > 0
        ? `本地规则共识别出 ${summaryParts.join("、")}（含 ${placeholders.length} 项待填密钥/占位符）。`
        : "本地规则未从文档中识别出标准 JSON / 命令 / cURL / RSS；你可以直接点击「调用 CodexHost 会话解析」智能提取。",
    upstreams: finalUpstreams,
    apis: finalApis,
    feeds: finalFeeds,
    placeholders,
  };
}

/**
 * Extracts and normalizes structured `{ summary, upstreams, apis }` JSON produced by
 * a CodexHost parsing session into ready-to-import drafts with placeholder detection.
 */
export function parseAndNormalizeAiExtraction(
  rawContent,
  { mode = "codexhost-session", sourceLabel = "CodexHost 会话" } = {},
) {
  const content = String(rawContent ?? "").trim();
  if (!content) throw new Error("Empty response content");

  const hasExtractionShape = (obj) =>
    obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    (Array.isArray(obj.upstreams) || Array.isArray(obj.apis) || Array.isArray(obj.feeds));

  let extracted = null;

  // 1. Prefer fenced code blocks (reversed so the final answer wins over earlier examples)
  const fencedMatches = [...content.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)].reverse();
  for (const m of fencedMatches) {
    const candidates = extractBalancedJsonObjects(m[1]);
    const shaped = [...candidates].reverse().find(hasExtractionShape);
    if (shaped) {
      extracted = shaped;
      break;
    }
    if (!extracted && candidates.length > 0) {
      extracted = candidates[candidates.length - 1];
    }
  }

  // 2. Fallback: scan entire response using string/escape-aware balanced brace scanner
  //    (avoids crashing on prose path placeholders like `/v1/items/{id}` before the JSON).
  if (!hasExtractionShape(extracted)) {
    const allObjects = extractBalancedJsonObjects(content);
    const shaped = [...allObjects].reverse().find(hasExtractionShape);
    if (shaped) {
      extracted = shaped;
    } else if (!extracted && allObjects.length > 0) {
      extracted = allObjects[allObjects.length - 1];
    }
  }

  if (!extracted || typeof extracted !== "object" || Array.isArray(extracted)) {
    throw new Error("Expected a valid JSON object containing upstreams or apis");
  }

  const rawUpstreams = Array.isArray(extracted.upstreams) ? extracted.upstreams : [];
  const rawApis = Array.isArray(extracted.apis) ? extracted.apis : [];
  const rawFeeds = Array.isArray(extracted.feeds) ? extracted.feeds : [];

  const upstreams = rawUpstreams
    .filter((u) => u && typeof u === "object")
    .map((u, idx) => {
      const transport = ["stdio", "http", "sse"].includes(u.transport)
        ? u.transport
        : u.command
          ? "stdio"
          : "http";
      const normalizedStdio =
        transport === "stdio" ? normalizeStdioCommandAndArgs(u.command, u.args) : { command: "", args: [] };
      const cleanUrl = transport !== "stdio" ? String(u.url || "").trim() : "";
      return {
        name: sanitizeToolName(u.name || `mcp_${idx + 1}`, `mcp_${idx + 1}`),
        description: String(u.description || "").trim(),
        transport,
        url: cleanUrl,
        headers: u.headers && typeof u.headers === "object" && !Array.isArray(u.headers) ? u.headers : {},
        command: normalizedStdio.command,
        args: normalizedStdio.args,
        cwd: "",
        env: transport === "stdio" && u.env && typeof u.env === "object" && !Array.isArray(u.env) ? u.env : {},
      };
    })
    .filter((u) => (u.transport === "stdio" ? Boolean(u.command) : /^https?:\/\//i.test(u.url)));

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
        headers: a.headers && typeof a.headers === "object" && !Array.isArray(a.headers) ? a.headers : {},
        queryParams: Array.isArray(a.queryParams) ? a.queryParams.map(String) : [],
        bodyTemplate: typeof a.bodyTemplate === "string" ? a.bodyTemplate : "",
        inputSchema: ensureObjectSchema(a.inputSchema),
      };
    });

  const feeds = rawFeeds
    .filter((f) => f && typeof f === "object" && typeof f.url === "string" && /^https?:\/\//i.test(f.url.trim()))
    .map((f, idx) => {
      const normalizedUrl = normalizeFeedUrlInput(f.url.trim(), { convertReddit: true });
      return {
        name: String(f.name || "").trim() || deriveFeedNameFromUrl(normalizedUrl) || `rss_${idx + 1}`,
        url: normalizedUrl,
        description: String(f.description || "").trim(),
        tags: Array.isArray(f.tags) ? f.tags.map((t) => String(t).trim()).filter(Boolean) : [],
        headers: f.headers && typeof f.headers === "object" && !Array.isArray(f.headers) ? f.headers : {},
        redditJsonMode: typeof f.redditJsonMode === "boolean" ? f.redditJsonMode : /reddit\.com/i.test(normalizedUrl),
      };
    });

  const finalUpstreams = dedupeUpstreams(upstreams);
  const finalApis = dedupeApis(apis);
  const finalFeeds = dedupeFeeds(feeds);
  const placeholders = detectPlaceholders(finalUpstreams, finalApis, finalFeeds);

  return {
    mode,
    summary:
      String(extracted.summary || "").trim() ||
      `${sourceLabel} 已解析出 ${finalUpstreams.length} 个 MCP、${finalApis.length} 个 HTTP API 与 ${finalFeeds.length} 个 RSS 订阅源。`,
    upstreams: finalUpstreams,
    apis: finalApis,
    feeds: finalFeeds,
    placeholders,
  };
}
