/**
 * Shared browser- and Node-safe models, parsers (mcpServers JSON, cURL, OpenAPI),
 * catalog projection, and one-click client snippet generators.
 */

export const CATEGORY_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#dc2626",
  "#0891b2",
  "#db2777",
  "#4f46e5",
];

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

export const AUTH_TYPES = ["none", "bearer", "apikey", "basic"];

export const FORBIDDEN_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Format hostnames for URLs, wrapping bare IPv6 literals (e.g. `::1`) in brackets.
 */
export function formatHostForUrl(host) {
  const clean = String(host ?? "127.0.0.1").trim() || "127.0.0.1";
  if (clean.includes(":") && !clean.startsWith("[") && !clean.endsWith("]")) {
    return `[${clean}]`;
  }
  return clean;
}

export function buildGatewayBaseUrl(host = "127.0.0.1", port = 4399) {
  return `http://${formatHostForUrl(host)}:${port || 4399}/mcp`;
}

export function slugify(raw, fallback = "item") {
  const text = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return text || fallback;
}

export function sanitizeToolName(raw, fallback = "tool") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  if (!cleaned) return fallback;
  return /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : `t_${cleaned}`.slice(0, 64);
}

export function makeUniqueName(base, usedSet, nextSuffix) {
  const clean = sanitizeToolName(base, "tool");
  if (!usedSet.has(clean)) {
    usedSet.add(clean);
    return clean;
  }
  let idx = nextSuffix?.get(clean) ?? 2;
  while (true) {
    const suffix = `_${idx}`;
    const candidate = `${clean.slice(0, 64 - suffix.length)}${suffix}`;
    if (!usedSet.has(candidate)) {
      usedSet.add(candidate);
      nextSuffix?.set(clean, idx + 1);
      return candidate;
    }
    idx += 1;
  }
}

export function parseKeyValueLines(raw, separator = "=") {
  const result = {};
  const lines = String(raw ?? "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key && !FORBIDDEN_OBJ_KEYS.has(key)) result[key] = val;
  }
  return result;
}

export function formatKeyValueLines(obj, separator = "=") {
  if (!obj || typeof obj !== "object") return "";
  return Object.entries(obj)
    .filter(([k]) => Boolean(k))
    .map(([k, v]) => `${k}${separator === ":" ? ": " : "="}${String(v ?? "")}`)
    .join("\n");
}

export function parseArgsInput(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  const text = String(raw ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      // Fall through to line splitting
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseCliArgs(raw) {
  if (Array.isArray(raw)) return raw;
  const text = String(raw ?? "").trim();
  return text.startsWith("[") ? JSON.parse(text) : parseArgsInput(text);
}

export function cliArgName(template) {
  const match = /^(?:--[\w.-]+=)?\{([A-Za-z_][\w.-]*)\}$/.exec(template);
  return match?.[1] ?? null;
}

export function buildCliInputSchema(args) {
  if (!Array.isArray(args)) throw new Error("CLI arguments must be an array");
  const properties = {};
  for (const template of args) {
    if (typeof template !== "string" || template.includes("\0")) throw new Error("Invalid CLI argument");
    const name = cliArgName(template);
    if (name && !FORBIDDEN_OBJ_KEYS.has(name)) {
      properties[name] = { type: "string" };
    } else if (name || /(?<!\$)\{[\w.-]+\}/.test(template)) {
      throw new Error("Use {name} or --option={name} for each CLI input");
    }
  }
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

export function normalizeCliConfig(raw) {
  const name = String(raw?.name ?? "").trim();
  const command = String(raw?.command ?? "").trim();
  const cwd = String(raw?.cwd ?? "").trim();
  if (!name) throw new Error("CLI tool name is required");
  if (!command || /[\r\n\0]|(?<!\$)\{/.test(command) || (/\s/.test(command) && !/[\\/]/.test(command))) {
    throw new Error("Specify a fixed executable name or path and put arguments in the separate field");
  }
  if (/[\r\n\0]|(?<!\$)\{/.test(cwd)) throw new Error("Invalid CLI working directory");
  const args = raw.args ?? [];
  buildCliInputSchema(args);
  if (raw.env != null && (typeof raw.env !== "object" || Array.isArray(raw.env))) {
    throw new Error("CLI environment must be an object");
  }
  const env = {};
  for (const [key, value] of Object.entries(raw.env ?? {})) {
    if (FORBIDDEN_OBJ_KEYS.has(key) || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) || typeof value !== "string" || /[\0\r\n]/.test(value)) {
      throw new Error("Invalid CLI environment variable");
    }
    env[key] = value;
  }
  return {
    name,
    description: String(raw.description ?? "").trim(),
    command,
    args: [...args],
    cwd,
    env,
    timeoutMs: Math.min(Math.max(Math.round(Number(raw.timeoutMs) || 20_000), 1000), 120_000),
    enabled: raw.enabled === true,
  };
}

export function extractPathParams(urlTemplate) {
  const found = [];
  const seen = new Set();
  const str = String(urlTemplate ?? "");
  const matches = str.matchAll(/\{([a-zA-Z0-9_.-]+)\}/g);
  for (const match of matches) {
    // Skip `${ENV_VAR}` placeholders so runtime env references are never treated as path params
    if (match.index > 0 && str[match.index - 1] === "$") continue;
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
  }
  return found;
}

export function ensureObjectSchema(schema, { preserveKeywords = false } = {}) {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const { properties, required, additionalProperties, ...keywords } = schema;
    return {
      ...(preserveKeywords ? keywords : {}),
      type: "object",
      properties: properties && typeof properties === "object" && !Array.isArray(properties) ? properties : {},
      ...(Array.isArray(required) ? { required } : {}),
      ...(additionalProperties !== undefined ? { additionalProperties } : {}),
    };
  }
  return { type: "object", properties: {} };
}

function inferSchemaForValue(val) {
  if (val === null) return { type: "string" };
  if (Array.isArray(val)) {
    return {
      type: "array",
      items: val.length > 0 ? inferSchemaForValue(val[0]) : { type: "string" },
    };
  }
  const t = typeof val;
  if (t === "boolean") return { type: "boolean" };
  if (t === "number") return Number.isInteger(val) ? { type: "integer" } : { type: "number" };
  if (t === "object") {
    const props = {};
    for (const [k, v] of Object.entries(val)) {
      props[k] = inferSchemaForValue(v);
    }
    return { type: "object", properties: props };
  }
  return { type: "string" };
}

/**
 * Tokenize a shell command string (handles single quotes, double quotes, backslash escapes,
 * and line continuations `\\\n`).
 */
function tokenizeShell(input) {
  const cleaned = String(input ?? "").replace(/\\\r?\n/g, " ");
  const tokens = [];
  let current = "";
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < cleaned.length) {
        const next = cleaned[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cleaned.length) {
      current += cleaned[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Parse a single-line pasted stdio command (supporting optional leading `KEY=VALUE` env pairs
 * and quoted arguments), e.g. `API_KEY=123 npx -y @playwright/mcp@latest --headless`.
 */
export function parseSingleLineStdioCommand(rawLine) {
  const text = String(rawLine ?? "").trim();
  if (!text || text.includes("\n")) return null;
  const tokens = tokenizeShell(text);
  if (tokens.length < 2) return null;

  const env = {};
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    const eq = tokens[idx].indexOf("=");
    env[tokens[idx].slice(0, eq)] = tokens[idx].slice(eq + 1);
    idx += 1;
  }
  const command = tokens[idx];
  if (!command) return null;
  const args = tokens.slice(idx + 1);
  if (args.length === 0 && Object.keys(env).length === 0) return null;
  return { command, args, env };
}

/**
 * Estimate context token footprint of one exposed MCP tool (name + description + JSON schema).
 */
export function estimateToolTokens(tool) {
  if (!tool || typeof tool !== "object") return 24;
  const nameLen = String(tool.exposedName || tool.name || "").length;
  const descLen = String(tool.description || "").length;
  let schemaLen = 28;
  try {
    schemaLen = JSON.stringify(tool.inputSchema || { type: "object", properties: {} }).length;
  } catch {
    schemaLen = 64;
  }
  return Math.max(24, Math.ceil((nameLen + descLen + schemaLen) / 3.8));
}

const ENV_VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const IGNORED_PLACEHOLDER_VARS = new Set(["userHome", "workspaceFolder", "workspaceFolderBasename", "env"]);

/**
 * Expand `${ENV_VAR}` placeholders using `runtimeEnv` while leaving editor variables
 * (such as `${userHome}`) and undefined variables intact.
 */
export function resolveEnvPlaceholders(value, runtimeEnv = {}) {
  const str = String(value ?? "");
  if (!str.includes("${")) return str;
  return str.replace(ENV_VAR_REF_RE, (full, name) => {
    if (IGNORED_PLACEHOLDER_VARS.has(name)) return full;
    if (!runtimeEnv || !Object.prototype.hasOwnProperty.call(runtimeEnv, name)) return full;
    const resolved = runtimeEnv[name];
    if (resolved === undefined || resolved === null || String(resolved).trim() === "") return full;
    return String(resolved);
  });
}

/**
 * Scan an upstream MCP or HTTP API config for `${ENV_VAR}` references missing in the runtime environment.
 */
export function findMissingEnvVars(resource, runtimeEnv = {}) {
  const missing = new Set();
  const scan = (val) => {
    if (typeof val !== "string" || !val.includes("${")) return;
    ENV_VAR_REF_RE.lastIndex = 0;
    let m;
    while ((m = ENV_VAR_REF_RE.exec(val)) !== null) {
      const name = m[1];
      if (IGNORED_PLACEHOLDER_VARS.has(name)) continue;
      const cur = runtimeEnv?.[name];
      if (cur === undefined || String(cur).trim() === "") {
        missing.add(name);
      }
    }
  };
  if (!resource || typeof resource !== "object") return [];
  scan(resource.url);
  scan(resource.command);
  scan(resource.cwd);
  scan(resource.userAgent);
  if (Array.isArray(resource.args)) resource.args.forEach(scan);
  if (resource.headers && typeof resource.headers === "object") {
    Object.values(resource.headers).forEach(scan);
  }
  if (resource.env && typeof resource.env === "object") {
    Object.values(resource.env).forEach(scan);
  }
  if (resource.auth && typeof resource.auth === "object") {
    scan(resource.auth.token);
    scan(resource.auth.password);
  }
  return [...missing].sort();
}

const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|api[_-]?key|auth|cookie|credential|private[_-]?key)/i;
const SENSITIVE_VAL_RE = /^(?:Bearer\s+\S|Basic\s+\S|ghp_|gho_|github_pat_|sk-|ntn_|xox[baprs]-|eyJ[A-Za-z0-9_-]{10,})/;
const PLACEHOLDER_VAL_RE = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Z0-9_]+>|YOUR_[A-Z0-9_]+)$/;

const OAUTH_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function isSafeOAuthUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? "").trim());
    if (u.protocol === "https:") return true;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return u.protocol === "http:" && OAUTH_LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function isSensitiveSecret(key, value) {
  const val = String(value ?? "").trim();
  if (!val || val.length < 4) return false;
  if (PLACEHOLDER_VAL_RE.test(val)) return false;
  const bearerTail = val.replace(/^Bearer\s+/i, "").trim();
  if (PLACEHOLDER_VAL_RE.test(bearerTail)) return false;
  return SENSITIVE_KEY_RE.test(String(key ?? "")) || SENSITIVE_VAL_RE.test(val);
}

export function redactSecretMap(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (FORBIDDEN_OBJ_KEYS.has(k)) continue;
    const str = String(v ?? "");
    if (isSensitiveSecret(k, str)) {
      out[k] = /^Bearer\s+/i.test(str) ? "Bearer <REDACTED>" : "<REDACTED>";
    } else {
      out[k] = str;
    }
  }
  return out;
}

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[-_]?key|token|secret|password|passwd|pwd|auth|bearer|access[-_]?token|refresh[-_]?token|private[-_]?key|client[-_]?secret|cookie)$/i;

export function redactUrlCredentials(rawUrl) {
  const str = String(rawUrl ?? "");
  if (!str || !/^[a-z][a-z0-9+.-]*:\/\//i.test(str.trim())) return str;
  let u;
  try {
    u = new URL(str.trim());
  } catch {
    return str;
  }
  let changed = false;
  if (u.password) {
    let decodedPwd = u.password;
    try {
      decodedPwd = decodeURIComponent(u.password);
    } catch {
      // Keep raw
    }
    if (!PLACEHOLDER_VAL_RE.test(decodedPwd.trim())) {
      u.password = "__MGW_REDACTED__";
      changed = true;
    }
  }
  for (const [k, v] of [...u.searchParams.entries()]) {
    if (isSensitiveSecret(k, v)) {
      u.searchParams.set(k, /^Bearer\s+/i.test(v.trim()) ? "Bearer __MGW_REDACTED__" : "__MGW_REDACTED__");
      changed = true;
    }
  }
  if (!changed) return str;
  return u.href.replaceAll("__MGW_REDACTED__", "<REDACTED>");
}

export function redactArgsList(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? "");
    const trimmed = raw.trim();
    const prev = i > 0 ? String(args[i - 1] ?? "").trim() : "";

    if (prev && SENSITIVE_ARG_FLAG_RE.test(prev) && trimmed && !trimmed.startsWith("-")) {
      if (!PLACEHOLDER_VAL_RE.test(trimmed)) {
        out.push(/^Bearer\s+/i.test(trimmed) ? "Bearer <REDACTED>" : "<REDACTED>");
        continue;
      }
    }

    const headerMatch = raw.match(/^([A-Za-z][A-Za-z0-9_-]{1,63})\s*:\s*(.+)$/);
    if (headerMatch && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const [, hKey, hVal] = headerMatch;
      if (isSensitiveSecret(hKey, hVal)) {
        out.push(`${hKey}: ${/^Bearer\s+/i.test(hVal.trim()) ? "Bearer <REDACTED>" : "<REDACTED>"}`);
        continue;
      }
    }

    const eqIdx = raw.indexOf("=");
    if (eqIdx > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const k = raw.slice(0, eqIdx);
      const v = raw.slice(eqIdx + 1);
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v.trim())) {
        out.push(`${k}=${redactUrlCredentials(v)}`);
        continue;
      }
      if (isSensitiveSecret(k, v)) {
        out.push(`${k}=${/^Bearer\s+/i.test(v.trim()) ? "Bearer <REDACTED>" : "<REDACTED>"}`);
        continue;
      }
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      out.push(redactUrlCredentials(raw));
      continue;
    }

    if (isSensitiveSecret("", trimmed)) {
      out.push(/^Bearer\s+/i.test(trimmed) ? "Bearer <REDACTED>" : "<REDACTED>");
      continue;
    }

    out.push(raw);
  }
  return out;
}

export function redactExportBundle(bundle) {
  if (!bundle || typeof bundle !== "object") return bundle;
  const clone = JSON.parse(JSON.stringify(bundle));
  if (Array.isArray(clone.upstreams)) {
    clone.upstreams = clone.upstreams.map((u) => ({
      ...u,
      ...(typeof u.url === "string" && u.url ? { url: redactUrlCredentials(u.url) } : {}),
      ...(Array.isArray(u.args) ? { args: redactArgsList(u.args) } : {}),
      env: redactSecretMap(u.env),
      headers: redactSecretMap(u.headers),
    }));
  }
  if (Array.isArray(clone.apis)) {
    clone.apis = clone.apis.map((a) => ({
      ...a,
      ...(typeof a.url === "string" && a.url ? { url: redactUrlCredentials(a.url) } : {}),
      headers: redactSecretMap(a.headers),
      auth:
        a.auth && typeof a.auth === "object"
          ? {
              ...a.auth,
              ...(a.auth.token && !PLACEHOLDER_VAL_RE.test(String(a.auth.token).trim()) ? { token: "<REDACTED>" } : {}),
              ...(a.auth.password && !PLACEHOLDER_VAL_RE.test(String(a.auth.password).trim())
                ? { password: "<REDACTED>" }
                : {}),
            }
          : { type: "none" },
    }));
  }
  if (Array.isArray(clone.clis)) {
    clone.clis = clone.clis.map((cli) => ({
      ...cli,
      args: redactArgsList(cli.args).map((value, index) => cliArgName(cli.args[index]) ? cli.args[index] : value),
      env: redactSecretMap(cli.env),
    }));
  }
  if (Array.isArray(clone.feeds)) {
    clone.feeds = clone.feeds.map((f) => ({
      ...f,
      ...(typeof f.url === "string" && f.url ? { url: redactUrlCredentials(f.url) } : {}),
      headers: redactSecretMap(f.headers),
    }));
  }
  if (Array.isArray(clone.skillSources)) {
    clone.skillSources = clone.skillSources.map((src) => ({
      ...src,
      ...(typeof src.url === "string" && src.url ? { url: redactUrlCredentials(src.url) } : {}),
      headers: redactSecretMap(src.headers),
    }));
  }
  return clone;
}

/**
 * Parse a cURL command into an HTTP API tool draft.
 */
export function parseCurlCommand(curlText) {
  const tokens = tokenizeShell(curlText);
  if (tokens.length === 0) {
    throw new Error("Empty cURL input");
  }
  let idx = tokens[0].toLowerCase() === "curl" ? 1 : 0;
  let method = "";
  let url = "";
  const headers = {};
  const dataParts = [];
  let forceGet = false;
  let auth = { type: "none" };

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "-X" || tok === "--request") {
      method = String(tokens[idx + 1] ?? "").toUpperCase();
      idx += 2;
      continue;
    }
    if (tok === "-H" || tok === "--header") {
      const hdr = String(tokens[idx + 1] ?? "");
      const sep = hdr.indexOf(":");
      if (sep > 0) {
        const k = hdr.slice(0, sep).trim();
        const v = hdr.slice(sep + 1).trim();
        if (k.toLowerCase() === "authorization" && /^bearer\s+/i.test(v)) {
          auth = { type: "bearer", token: v.replace(/^bearer\s+/i, "").trim() };
        } else if (k) {
          headers[k] = v;
        }
      }
      idx += 2;
      continue;
    }
    if (
      tok === "-d" ||
      tok === "--data" ||
      tok === "--data-raw" ||
      tok === "--data-binary" ||
      tok === "--data-urlencode"
    ) {
      dataParts.push(String(tokens[idx + 1] ?? ""));
      idx += 2;
      continue;
    }
    if (tok === "-u" || tok === "--user") {
      const creds = String(tokens[idx + 1] ?? "");
      const sep = creds.indexOf(":");
      auth = {
        type: "basic",
        username: sep >= 0 ? creds.slice(0, sep) : creds,
        password: sep >= 0 ? creds.slice(sep + 1) : "",
      };
      idx += 2;
      continue;
    }
    if (tok === "-G" || tok === "--get") {
      forceGet = true;
      idx += 1;
      continue;
    }
    if (tok === "--url") {
      url = String(tokens[idx + 1] ?? "");
      idx += 2;
      continue;
    }
    if (!tok.startsWith("-") && !url && /^https?:\/\//i.test(tok)) {
      url = tok;
      idx += 1;
      continue;
    }
    // Skip known value flags we don't map directly
    if (["-o", "--output", "-A", "--user-agent", "-e", "--referer", "--connect-timeout", "-m", "--max-time"].includes(tok)) {
      idx += 2;
      continue;
    }
    idx += 1;
  }

  if (!url) {
    throw new Error("No http(s) URL found in cURL command");
  }

  if (forceGet) {
    method = "GET";
  } else if (!method) {
    method = dataParts.length > 0 ? "POST" : "GET";
  }
  if (!HTTP_METHODS.includes(method)) method = "POST";

  let cleanUrl = url;
  const queryParams = [];
  const properties = {};
  const required = [];

  try {
    const parsedUrl = new URL(url);
    const decodedPath = parsedUrl.pathname.replace(/%7B([a-zA-Z0-9_.-]+)%7D/gi, "{$1}");
    cleanUrl = `${parsedUrl.origin}${decodedPath}`;
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      queryParams.push(k);
      properties[k] = { type: "string", description: `Query param ${k}`, default: v };
    }
  } catch {
    // Keep raw URL template if it contains placeholders like {id}
  }

  for (const p of extractPathParams(cleanUrl)) {
    properties[p] = { type: "string", description: `Path param ${p}` };
    required.push(p);
  }

  let bodyTemplate = "";
  const rawBody = dataParts.join("&").trim();
  if (rawBody) {
    try {
      const parsedBody = JSON.parse(rawBody);
      if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        for (const [k, v] of Object.entries(parsedBody)) {
          properties[k] = inferSchemaForValue(v);
        }
        bodyTemplate = "";
      } else {
        bodyTemplate = rawBody;
      }
    } catch {
      // Parse URL-encoded form fields into properties
      const params = new URLSearchParams(rawBody);
      let matchedAny = false;
      for (const [k, v] of params.entries()) {
        if (!k) continue;
        matchedAny = true;
        properties[k] = { type: "string", default: v };
        if (method === "GET" && !queryParams.includes(k)) queryParams.push(k);
      }
      if (!matchedAny) bodyTemplate = rawBody;
    }
  }

  let derivedName = "custom_api";
  try {
    const u = new URL(cleanUrl.replace(/\{[^}]+\}/g, "item"));
    const segments = u.pathname.split("/").filter(Boolean);
    const tail = segments.slice(-2).join("_") || u.hostname.replace(/\./g, "_");
    derivedName = sanitizeToolName(`${method.toLowerCase()}_${tail}`, "custom_api");
  } catch {
    derivedName = sanitizeToolName(`${method.toLowerCase()}_api`, "custom_api");
  }

  return {
    name: derivedName,
    description: `${method} ${cleanUrl}`,
    method,
    url: cleanUrl,
    headers,
    auth,
    queryParams,
    bodyTemplate,
    inputSchema: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  };
}

/**
 * Expand VS Code `${userHome}` placeholders into the local machine's home directory.
 */
export function expandUserHomePlaceholder(value, homeDir) {
  const str = String(value ?? "");
  if (!homeDir || !str.includes("${userHome}")) return str;
  const posixHome = String(homeDir).replaceAll("\\", "/").replace(/\/+$/, "");
  const nativeHome = String(homeDir).replace(/[\\/]+$/, "");
  return str.replace(/\$\{userHome\}([\\/]?)/g, (_m, sep) => {
    if (sep === "/") return `${posixHome}/`;
    if (sep === "\\") return `${nativeHome}\\`;
    return str.includes("/") && !str.includes("\\") ? posixHome : nativeHome;
  });
}

/**
 * Detect legacy SSE URLs ending with `/sse`.
 */
export function isLikelySseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? "").trim());
    return /\/sse\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Normalize a single upstream MCP transport config from heterogeneous client formats
 * (standard mcpServers, OpenCode local/remote, Antigravity serverUrl, Codex TOML, etc.).
 */
export function normalizeUpstreamConfig(name, cfg, { homeDir = "" } = {}) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const rawType = String(cfg.type ?? cfg.transport ?? "").trim().toLowerCase();
  const rawUrl = cfg.url ?? cfg.serverUrl ?? cfg.httpUrl ?? cfg.endpoint;
  const expand = (val) => (homeDir ? expandUserHomePlaceholder(val, homeDir) : String(val ?? ""));

  // OpenCode style: { type: "local", command: ["npx", "-y", "..."], environment: {...} }
  if (Array.isArray(cfg.command) && cfg.command.length > 0) {
    const [cmd, ...rest] = cfg.command.map((item) => expand(item));
    if (!cmd.trim()) return null;
    const rawEnv = cfg.environment ?? cfg.env;
    const env = {};
    if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
      for (const [k, v] of Object.entries(rawEnv)) {
        const key = String(k).trim();
        if (key && !FORBIDDEN_OBJ_KEYS.has(key) && v !== undefined && v !== null) env[key] = expand(v);
      }
    }
    return {
      name: String(name ?? "").trim() || "mcp",
      transport: "stdio",
      command: cmd.trim(),
      args: rest,
      cwd: typeof cfg.cwd === "string" && cfg.cwd.trim() ? expand(cfg.cwd.trim()) : "",
      env,
      headers: {},
      url: "",
      description: typeof cfg.description === "string" ? cfg.description.trim() : "",
    };
  }

  // HTTP / SSE / Streamable HTTP / OpenCode remote
  const urlStr = typeof rawUrl === "string" ? expand(rawUrl.trim()) : "";
  if (
    urlStr &&
    (!cfg.command ||
      rawType === "http" ||
      rawType === "sse" ||
      rawType === "remote" ||
      rawType === "streamable_http" ||
      rawType === "streamable-http")
  ) {
    const transport =
      rawType === "sse" || ((!rawType || rawType === "remote") && isLikelySseUrl(urlStr)) ? "sse" : "http";
    const rawHeaders = cfg.headers ?? cfg.http_headers;
    const headers = {};
    if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        const key = String(k).trim();
        if (key && !FORBIDDEN_OBJ_KEYS.has(key) && v !== undefined && v !== null) headers[key] = expand(v);
      }
    }
    if (typeof cfg.bearerToken === "string" && cfg.bearerToken.trim() && !headers.Authorization) {
      headers.Authorization = `Bearer ${cfg.bearerToken.trim()}`;
    }
    return {
      name: String(name ?? "").trim() || "mcp",
      transport,
      url: urlStr,
      headers,
      command: "",
      args: [],
      cwd: "",
      env: {},
      description: typeof cfg.description === "string" ? cfg.description.trim() : "",
    };
  }

  // Standard stdio: { command: "npx", args: [...], env: {...}, cwd?: "..." }
  if (typeof cfg.command === "string" && cfg.command.trim()) {
    const rawEnv = cfg.env ?? cfg.environment;
    const env = {};
    if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
      for (const [k, v] of Object.entries(rawEnv)) {
        const key = String(k).trim();
        if (key && !FORBIDDEN_OBJ_KEYS.has(key) && v !== undefined && v !== null) env[key] = expand(v);
      }
    }
    return {
      name: String(name ?? "").trim() || "mcp",
      transport: "stdio",
      command: expand(cfg.command.trim()),
      args: Array.isArray(cfg.args) ? cfg.args.map((a) => expand(a)) : [],
      cwd: typeof cfg.cwd === "string" && cfg.cwd.trim() ? expand(cfg.cwd.trim()) : "",
      env,
      headers: {},
      url: "",
      description: typeof cfg.description === "string" ? cfg.description.trim() : "",
    };
  }

  return null;
}

/**
 * Deterministic transport fingerprint for deduplicating discovered/imported upstream MCPs.
 */
export function upstreamSignature(up) {
  if (!up || typeof up !== "object") return "";
  const sortMap = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
    const keys = Object.keys(obj).sort();
    if (keys.length === 0) return undefined;
    const out = {};
    for (const k of keys) out[k] = String(obj[k]);
    return out;
  };
  if (up.transport === "stdio") {
    return JSON.stringify({
      transport: "stdio",
      command: String(up.command || "").trim(),
      args: Array.isArray(up.args) ? up.args.map(String) : [],
      cwd: String(up.cwd || "").trim() || undefined,
      env: sortMap(up.env),
    });
  }
  return JSON.stringify({
    transport: up.transport === "sse" ? "sse" : "http",
    url: String(up.url || "").trim().replace(/\/+$/, ""),
    headers: sortMap(up.headers),
  });
}

/**
 * Detect vendor-bundled internal MCPs (e.g. Codex `node_repl`, Claude plugin cache, Antigravity builtin)
 * that should be skipped when scanning local clients for gateway aggregation.
 */
export function detectVendorBuiltinMcp(name, upstream) {
  const lowerName = String(name ?? "").trim().toLowerCase();
  const cmd = String(upstream?.command ?? "");
  const args = Array.isArray(upstream?.args) ? upstream.args.map(String) : [];
  const joined = [cmd, ...args].join(" ");

  if (
    /WindowsApps[\\/]+OpenAI\.Codex_/i.test(joined) ||
    /Codex\.app[\\/]+Contents[\\/]+Resources/i.test(joined) ||
    /\.codex[\\/]+plugins[\\/]+cache[\\/]+openai-bundled/i.test(joined) ||
    /cua_node[\\/]+bin[\\/]+node_repl/i.test(joined) ||
    (lowerName === "node_repl" && /node_repl(?:\.exe)?$/i.test(cmd.trim()))
  ) {
    return { isBuiltin: true, vendor: "Codex" };
  }
  if (/\.claude[\\/]+plugins[\\/]+cache[\\/]/i.test(joined)) {
    return { isBuiltin: true, vendor: "Claude" };
  }
  if (/\.gemini[\\/]+antigravity(?:-cli)?[\\/]+builtin[\\/]/i.test(joined)) {
    return { isBuiltin: true, vendor: "Antigravity" };
  }
  return { isBuiltin: false, vendor: null };
}

/**
 * Detect loopback endpoints pointing either to this local MCP gateway itself
 * or to CodexHost's own loopback MCP server (`:4398/mcp`), preventing self-referential loops.
 */
export function detectLoopbackMcp(name, upstream, { gatewayPort = 4399, gatewayHost = "127.0.0.1", gatewayServerName = "mcp-gateway" } = {}) {
  const lowerName = String(name ?? "").trim().toLowerCase();
  const portNum = Number(gatewayPort) || 4399;
  const hostPattern = gatewayHost && !["127.0.0.1", "localhost", "::1"].includes(gatewayHost)
    ? `(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|${gatewayHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`
    : `(?:127\\.0\\.0\\.1|localhost|\\[::1\\])`;
  const selfRe = new RegExp(`^https?:\\/\\/${hostPattern}:${portNum}\\/mcp(?:\\b|\\/)`, "i");
  const codexHostRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):4398\/mcp(?:\b|\/)/i;

  const inspectUrl = (candidate) => {
    const s = String(candidate ?? "").trim();
    if (!s) return null;
    if (selfRe.test(s)) return "self-gateway";
    if (codexHostRe.test(s)) return "codexhost";
    return null;
  };

  if (upstream?.transport !== "stdio") {
    const hit = inspectUrl(upstream?.url);
    if (hit) return { isLoopback: true, reason: hit };
  } else {
    const joined = [upstream?.command, ...(Array.isArray(upstream?.args) ? upstream.args : [])].join(" ");
    for (const token of [upstream?.command, ...(Array.isArray(upstream?.args) ? upstream.args : [])]) {
      const hit = inspectUrl(token);
      if (hit) return { isLoopback: true, reason: hit };
    }
    if (new RegExp(`(?:127\\.0\\.0\\.1|localhost):${portNum}\\/mcp`, "i").test(joined)) {
      return { isLoopback: true, reason: "self-gateway" };
    }
    if (/(?:127\.0\.0\.1|localhost):4398\/mcp/i.test(joined)) {
      return { isLoopback: true, reason: "codexhost" };
    }
  }

  if (lowerName === "codexhost" && String(upstream?.url || "").includes(":4398")) {
    return { isLoopback: true, reason: "codexhost" };
  }
  const safeGwName = sanitizeToolName(gatewayServerName || "mcp-gateway", "mcp-gateway").toLowerCase();
  if (
    (lowerName === safeGwName || lowerName.startsWith(`${safeGwName}-`)) &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/mcp(?:\b|\/)/i.test(String(upstream?.url || "").trim())
  ) {
    return { isLoopback: true, reason: "self-gateway" };
  }

  return { isLoopback: false, reason: null };
}

/**
 * Parse standard mcpServers / servers / mcp / mcp_servers JSON into an array of normalized upstream MCP drafts.
 */
export function parseMcpServersJson(rawText) {
  const parsed = JSON.parse(String(rawText ?? ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object containing mcpServers or server entries");
  }

  // Support single-entry object with explicit name + command/url
  if (
    typeof parsed.name === "string" &&
    parsed.name.trim() &&
    (parsed.command || parsed.url || parsed.serverUrl || parsed.httpUrl || parsed.endpoint)
  ) {
    const single = normalizeUpstreamConfig(parsed.name, parsed);
    if (single) return [single];
  }

  const sourceMap =
    parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers
      : parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)
        ? parsed.servers
        : parsed.mcp_servers && typeof parsed.mcp_servers === "object" && !Array.isArray(parsed.mcp_servers)
          ? parsed.mcp_servers
          : parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp)
            ? parsed.mcp.servers && typeof parsed.mcp.servers === "object" && !Array.isArray(parsed.mcp.servers)
              ? parsed.mcp.servers
              : parsed.mcp
            : parsed.command || parsed.url || parsed.serverUrl || parsed.httpUrl || parsed.endpoint
              ? { imported_mcp: parsed }
              : parsed;

  const entries = [];
  for (const [name, cfg] of Object.entries(sourceMap)) {
    const normalized = normalizeUpstreamConfig(name, cfg);
    if (normalized) entries.push(normalized);
  }
  if (entries.length === 0) {
    throw new Error("No valid MCP server definitions found in JSON");
  }
  return entries;
}

/**
 * Lightweight zero-dependency OpenAPI 3.x / Swagger 2.0 JSON importer -> HTTP API tool drafts.
 */
export function parseOpenApiSpec(rawJsonText, baseUrlOverride = "") {
  const spec = JSON.parse(String(rawJsonText ?? ""));
  if (!spec || typeof spec !== "object" || !spec.paths || typeof spec.paths !== "object") {
    throw new Error("Invalid OpenAPI JSON: missing paths object");
  }
  let baseUrl = String(baseUrlOverride ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    if (Array.isArray(spec.servers) && spec.servers[0]?.url) {
      baseUrl = String(spec.servers[0].url).trim().replace(/\/+$/, "");
    } else if (spec.host) {
      const scheme = Array.isArray(spec.schemes) && spec.schemes[0] ? spec.schemes[0] : "https";
      const basePath = spec.basePath ? String(spec.basePath).replace(/\/+$/, "") : "";
      baseUrl = `${scheme}://${spec.host}${basePath}`;
    }
  }
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    throw new Error("Missing base URL: please fill Base URL override (https://...)");
  }

  const drafts = [];
  for (const [rawPath, pathItem] of Object.entries(spec.paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    const sharedParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    for (const methodKey of ["get", "post", "put", "patch", "delete"]) {
      const op = pathItem[methodKey];
      if (!op || typeof op !== "object") continue;
      const method = methodKey.toUpperCase();
      const fullUrl = `${baseUrl}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`;
      const properties = {};
      const required = [];
      const queryParams = [];
      const allParams = [...sharedParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
      for (const param of allParams) {
        if (!param || typeof param !== "object" || !param.name) continue;
        if (param.in === "query" || param.in === "path") {
          const propSchema = param.schema && typeof param.schema === "object"
            ? { ...param.schema }
            : { type: param.type || "string" };
          if (param.description) propSchema.description = String(param.description);
          properties[param.name] = propSchema;
          if (param.in === "query") queryParams.push(param.name);
          if (param.required && !required.includes(param.name)) required.push(param.name);
        }
      }
      const jsonBodySchema = op.requestBody?.content?.["application/json"]?.schema;
      if (jsonBodySchema && typeof jsonBodySchema === "object" && jsonBodySchema.properties) {
        for (const [k, v] of Object.entries(jsonBodySchema.properties)) {
          properties[k] = v && typeof v === "object" ? v : { type: "string" };
        }
        if (Array.isArray(jsonBodySchema.required)) {
          for (const reqKey of jsonBodySchema.required) {
            if (!required.includes(reqKey)) required.push(reqKey);
          }
        }
      }
      const name = sanitizeToolName(
        op.operationId || `${methodKey}_${rawPath.replace(/[^a-zA-Z0-9]+/g, "_")}`,
        `api_${drafts.length + 1}`,
      );
      const desc = String(op.summary || op.description || `${method} ${rawPath}`).trim();
      drafts.push({
        name,
        description: desc,
        method,
        url: fullUrl,
        headers: {},
        auth: { type: "none" },
        queryParams,
        bodyTemplate: "",
        inputSchema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
      });
    }
  }
  if (drafts.length === 0) {
    throw new Error("No supported HTTP operations found in OpenAPI spec");
  }
  return drafts;
}

/**
 * Built-in RSS aggregation tools exposed in Mode A (fixed compact tool surface,
 * regardless of how many RSS/Atom/JSON/Reddit feeds are managed inside the gateway).
 */
export const RSS_BUILTIN_TOOL_DEFS = [
  {
    toolId: "rss:builtin:list_feeds",
    originalName: "rss_list_feeds",
    defaultDescription:
      "List enabled RSS/Atom/JSON/Reddit feeds configured in the gateway with their IDs, categories, tags, and last probe status.",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: "Optional category slug to filter feeds (locked automatically on /mcp/c/<slug> endpoints).",
        },
        tag: {
          type: "string",
          description: "Optional tag keyword to filter feeds.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    toolId: "rss:builtin:fetch_feeds",
    originalName: "rss_fetch_feeds",
    defaultDescription:
      "Concurrently fetch, deduplicate, and clean latest items across enabled RSS/Atom/JSON/Reddit feeds in one call.",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: "Optional category slug to scope feeds (locked automatically on /mcp/c/<slug> endpoints).",
        },
        feedIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of feedIds (from rss_list_feeds) to query.",
        },
        tag: {
          type: "string",
          description: "Optional feed tag filter.",
        },
        query: {
          type: "string",
          description: "Optional keyword matching item title, summary, author, or tags.",
        },
        sinceHours: {
          type: "integer",
          description: "Optional lookback window in hours (e.g. 24 for the last day).",
        },
        limitPerFeed: {
          type: "integer",
          description: "Maximum items taken per feed (default 8, max 30).",
          default: 8,
        },
        maxItems: {
          type: "integer",
          description: "Maximum total items returned after merge and sort (default 30, max 100).",
          default: 30,
        },
        includeSummary: {
          type: "boolean",
          description: "Include cleaned text summaries for each item (default true).",
          default: true,
        },
        summaryMaxChars: {
          type: "integer",
          description: "Max characters per item summary (default 360, max 2000).",
          default: 360,
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass short-lived in-memory TTL cache and fetch live upstream data (default false).",
          default: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    toolId: "rss:builtin:fetch_item",
    originalName: "rss_fetch_item",
    defaultDescription:
      "Fetch cleaned article content (or Reddit post body & top comments) for a specific item URL returned by rss_fetch_feeds.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "HTTP(S) item URL returned by rss_fetch_feeds.",
        },
        includeComments: {
          type: "boolean",
          description: "For Reddit posts, also include top comments (default true).",
          default: true,
        },
        maxComments: {
          type: "integer",
          description: "Maximum top-level comments to include for Reddit posts (default 15, max 40).",
          default: 15,
        },
        maxChars: {
          type: "integer",
          description: "Maximum characters of article/post text to return (default 8000, max 24000).",
          default: 8000,
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

/**
 * Built-in Skills aggregation tools exposed in Mode A (fixed compact 3-tool surface
 * regardless of how many skills are installed in the gateway, with strict category isolation).
 */
export const SKILLS_BUILTIN_TOOL_DEFS = [
  {
    toolId: "skills:builtin:list",
    originalName: "skills_list",
    defaultDescription:
      "List or search enabled Agent Skills installed in the local gateway (L1 index: id, slug, name, description, category, tags, triggers, and supporting file count without loading full instructions).",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: "Optional category slug to filter skills (locked automatically on /mcp/c/<slug> endpoints).",
        },
        tag: {
          type: "string",
          description: "Optional tag keyword to filter skills.",
        },
        query: {
          type: "string",
          description: "Optional keyword matching skill slug, name, description, tags, or triggers.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of skills to return (default 40, max 100).",
          default: 40,
        },
      },
      additionalProperties: false,
    },
  },
  {
    toolId: "skills:builtin:get",
    originalName: "skills_get",
    defaultDescription:
      "Load the full SKILL.md instructions, frontmatter metadata, and supporting file index (L2) for a specific enabled skill.",
    inputSchema: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "Skill identifier (skillId, slug, or exact name returned by skills_list).",
        },
        maxChars: {
          type: "integer",
          description: "Optional max characters of SKILL.md to return (default 24000, max 64000).",
          default: 24000,
        },
      },
      required: ["skill"],
      additionalProperties: false,
    },
  },
  {
    toolId: "skills:builtin:read_file",
    originalName: "skills_read_file",
    defaultDescription:
      "Read a supporting text file (references/, templates/, scripts/, etc.) bundled inside an enabled skill (L3, read-only & sandboxed).",
    inputSchema: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "Skill identifier (skillId, slug, or exact name returned by skills_list).",
        },
        path: {
          type: "string",
          description: "Relative file path listed in skills_get (e.g. 'references/review-checklist.md').",
        },
        maxChars: {
          type: "integer",
          description: "Maximum characters to return (default 16000, max 64000).",
          default: 16000,
        },
      },
      required: ["skill", "path"],
      additionalProperties: false,
    },
  },
];

function decodeBasicXmlEntities(str) {
  return String(str ?? "")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function escapeXmlAttr(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Normalize a pasted feed URL (e.g. turning `https://www.reddit.com/r/LocalLLaMA`
 * into `https://www.reddit.com/r/LocalLLaMA/.rss` when `convertReddit` is enabled).
 */
export function normalizeFeedUrlInput(rawUrl, { convertReddit = true } = {}) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return trimmed;
  if (convertReddit) {
    const host = u.hostname.toLowerCase();
    if (host === "reddit.com" || host.endsWith(".reddit.com")) {
      if (
        /^\/(?:r|u|user)\/[^/]+/i.test(u.pathname) &&
        !/\.(?:rss|json|xml)$/i.test(u.pathname) &&
        !/\/comments\//i.test(u.pathname)
      ) {
        u.pathname = `${u.pathname.replace(/\/+$/, "")}/.rss`;
        return u.href;
      }
    }
  }
  return u.href;
}

/**
 * Zero-dependency OPML 1.0/2.0 parser extracting `<outline xmlUrl="...">` feeds
 * along with optional enclosing folder titles.
 */
export function parseOpmlXml(xmlText) {
  const src = String(xmlText ?? "").trim();
  if (!src || !/<opml\b/i.test(src) && !/<outline\b/i.test(src)) {
    throw new Error("Input does not look like an OPML document");
  }
  const clean = src.replace(/<!--[\s\S]*?-->/g, "");
  const tokenRe = /<(\/?)outline\b([^>]*?)(\/?)>/gi;
  const folderStack = [];
  const drafts = [];
  const seenUrls = new Set();

  const parseAttrs = (raw) => {
    const out = {};
    for (const m of String(raw ?? "").matchAll(/([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      out[m[1].toLowerCase()] = decodeBasicXmlEntities(m[2] ?? m[3] ?? "").trim();
    }
    return out;
  };

  for (const m of clean.matchAll(tokenRe)) {
    const isClosing = m[1] === "/";
    const attrStr = m[2] || "";
    const selfClosing = m[3] === "/";
    if (isClosing) {
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }
    const attrs = parseAttrs(attrStr);
    const xmlUrl = attrs.xmlurl || attrs.url || "";
    const title = attrs.title || attrs.text || "";
    if (xmlUrl && /^https?:\/\//i.test(xmlUrl)) {
      const dedupeKey = xmlUrl.toLowerCase();
      if (!seenUrls.has(dedupeKey)) {
        seenUrls.add(dedupeKey);
        const folder = folderStack.filter(Boolean).slice(-1)[0] || "";
        let fallbackName = "RSS Feed";
        try {
          fallbackName = new URL(xmlUrl).hostname.replace(/^www\./, "");
        } catch {
          // Keep default
        }
        drafts.push({
          name: title || fallbackName,
          url: xmlUrl,
          description: attrs.description || "",
          folder,
          tags: folder ? [folder] : [],
        });
      }
      if (!selfClosing) {
        folderStack.push("");
      }
    } else if (!selfClosing) {
      folderStack.push(title);
    }
  }

  if (drafts.length === 0) {
    throw new Error("No valid RSS feed URLs (xmlUrl) found in OPML");
  }
  return drafts;
}

/**
 * Serialize gateway RSS feeds into a standard OPML 2.0 XML document grouped by category.
 */
export function buildOpmlXml(feeds = [], categories = []) {
  const catById = new Map((Array.isArray(categories) ? categories : []).map((c) => [c.id, c]));
  const groups = new Map();
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    if (!feed || !feed.url) continue;
    const cat = feed.categoryId ? catById.get(feed.categoryId) || null : null;
    const key = cat ? cat.name : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(feed);
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    "  <head>",
    "    <title>MCP Unified Gateway RSS Subscriptions</title>",
    `    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
    "  </head>",
    "  <body>",
  ];

  const renderFeedOutline = (feed, indent) => {
    const attrs = [
      'type="rss"',
      `text="${escapeXmlAttr(feed.name || feed.url)}"`,
      `title="${escapeXmlAttr(feed.name || feed.url)}"`,
      `xmlUrl="${escapeXmlAttr(feed.url)}"`,
    ];
    if (feed.description) attrs.push(`description="${escapeXmlAttr(feed.description)}"`);
    lines.push(`${indent}<outline ${attrs.join(" ")} />`);
  };

  for (const [groupName, items] of groups.entries()) {
    if (groupName) {
      lines.push(`    <outline text="${escapeXmlAttr(groupName)}" title="${escapeXmlAttr(groupName)}">`);
      for (const feed of items) renderFeedOutline(feed, "      ");
      lines.push("    </outline>");
    } else {
      for (const feed of items) renderFeedOutline(feed, "    ");
    }
  }

  lines.push("  </body>", "</opml>");
  return `${lines.join("\n")}\n`;
}

/**
 * Normalize MCP 2025-03-26 Tool Annotations (`title`, `readOnlyHint`,
 * `destructiveHint`, `idempotentHint`, `openWorldHint`). Returns null when empty.
 */
export function sanitizeToolAnnotations(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.title === "string" && raw.title.trim()) {
    out.title = raw.title.trim().slice(0, 120);
  }
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
    if (typeof raw[key] === "boolean") {
      out[key] = raw[key];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Determine whether a catalog tool is permitted when gateway read-only safety mode is active.
 */
export function isToolAllowedInReadOnlyMode(tool) {
  if (!tool || typeof tool !== "object") return false;
  if (tool.sourceType === "cli") return false;
  if (tool.annotations?.destructiveHint === true) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  if (tool.sourceType === "rss" || tool.sourceType === "skills") return true;
  if (tool.sourceType === "api") {
    const method = String(tool.method || "GET").toUpperCase();
    return method === "GET" || method === "HEAD";
  }
  return false;
}

function compactJsonForBudget(value, { maxArrayItems, maxStringChars, maxDepth }, depth = 0) {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    if (value.length <= maxStringChars) return value;
    const headLen = Math.max(40, Math.floor(maxStringChars * 0.72));
    const tailLen = Math.max(16, maxStringChars - headLen - 28);
    const omitted = value.length - headLen - tailLen;
    if (omitted <= 20) return value;
    return `${value.slice(0, headLen)}...[+${omitted} chars]...${value.slice(value.length - tailLen)}`;
  }
  if (depth >= maxDepth) {
    if (Array.isArray(value)) return `[Array(${value.length}) truncated]`;
    return `{Object(${Object.keys(value).length} keys) truncated}`;
  }
  if (Array.isArray(value)) {
    const kept = value
      .slice(0, maxArrayItems)
      .map((item) => compactJsonForBudget(item, { maxArrayItems, maxStringChars, maxDepth }, depth + 1));
    if (value.length > maxArrayItems) {
      kept.push({
        _truncated: true,
        omittedItems: value.length - maxArrayItems,
        totalItems: value.length,
      });
    }
    return kept;
  }
  if (typeof value === "object") {
    const out = {};
    const entries = Object.entries(value);
    const maxKeys = Math.max(24, maxArrayItems * 2);
    for (const [k, v] of entries.slice(0, maxKeys)) {
      if (FORBIDDEN_OBJ_KEYS.has(k)) continue;
      out[k] = compactJsonForBudget(v, { maxArrayItems, maxStringChars, maxDepth }, depth + 1);
    }
    if (entries.length > maxKeys) {
      out._omittedKeys = entries.length - maxKeys;
    }
    return out;
  }
  return value;
}

function truncatePlainTextHeadTail(text, maxChars) {
  const origLen = text.length;
  if (origLen <= maxChars) return text;
  const noticeReserve = 120;
  const usable = Math.max(400, maxChars - noticeReserve);
  const headLen = Math.floor(usable * 0.65);
  const tailLen = Math.max(100, usable - headLen);
  const omitted = origLen - headLen - tailLen;
  if (omitted <= 40) return text;
  const notice = `\n\n...[MCP Gateway truncated ${omitted} chars (original ${origLen} chars, limit ${maxChars})]...\n\n`;
  return `${text.slice(0, headLen)}${notice}${text.slice(origLen - tailLen)}`;
}

/**
 * Compress oversized tool text/JSON outputs while preserving valid JSON structure whenever possible.
 * Returns `{ result, savedChars, compressed }` without mutating the input object.
 */
export function compressToolResult(result, maxChars = 0) {
  const limit = Number.isFinite(Number(maxChars)) ? Math.trunc(Number(maxChars)) : 0;
  if (!result || typeof result !== "object" || !Array.isArray(result.content) || limit < 2000) {
    return { result, savedChars: 0, compressed: false };
  }

  let savedChars = 0;
  let compressed = false;
  const nextContent = result.content.map((item) => {
    if (!item || typeof item !== "object" || item.type !== "text" || typeof item.text !== "string") {
      return item;
    }
    const rawText = item.text;
    if (rawText.length <= limit) return item;

    let nextText = "";
    const trimmed = rawText.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        const passes = [
          { maxArrayItems: 40, maxStringChars: Math.max(400, Math.floor(limit / 16)), maxDepth: 6 },
          { maxArrayItems: 16, maxStringChars: Math.max(240, Math.floor(limit / 28)), maxDepth: 5 },
          { maxArrayItems: 6, maxStringChars: 160, maxDepth: 4 },
        ];
        for (const pass of passes) {
          const compacted = compactJsonForBudget(parsed, pass, 0);
          const candidate = JSON.stringify(compacted, null, 2);
          if (candidate.length <= limit) {
            nextText = candidate;
            break;
          }
          const dense = JSON.stringify(compacted);
          if (dense.length <= limit) {
            nextText = dense;
            break;
          }
        }
      } catch {
        // Fall through to plain-text head/tail truncation
      }
    }

    if (!nextText) {
      nextText = truncatePlainTextHeadTail(rawText, limit);
    }

    if (nextText.length < rawText.length) {
      savedChars += rawText.length - nextText.length;
      compressed = true;
      return { ...item, text: nextText };
    }
    return item;
  });

  if (!compressed) {
    return { result, savedChars: 0, compressed: false };
  }
  return {
    result: { ...result, content: nextContent },
    savedChars,
    compressed: true,
  };
}

/**
 * Compute unified flattened tool catalog across all upstream MCPs, HTTP APIs, and
 * built-in RSS aggregation tools (Mode A), applying category assignments and per-tool overrides.
 */
export function buildCatalogSnapshot(state) {
  const categories = Array.isArray(state?.categories) ? state.categories : [];
  const upstreams = Array.isArray(state?.upstreams) ? state.upstreams : [];
  const apis = Array.isArray(state?.apis) ? state.apis : [];
  const clis = Array.isArray(state?.clis) ? state.clis : [];
  const feeds = Array.isArray(state?.feeds) ? state.feeds : [];
  const skills = Array.isArray(state?.skills) ? state.skills : [];
  const overrides = state?.toolOverrides && typeof state.toolOverrides === "object" ? state.toolOverrides : {};

  const categoryById = new Map(categories.map((cat) => [cat.id, cat]));
  const usedExposedNames = new Set();
  const nextSuffix = new Map();
  const reserveName = (base) => makeUniqueName(base, usedExposedNames, nextSuffix);
  const tools = [];

  for (const upstream of upstreams) {
    const discovered = Array.isArray(upstream.discoveredTools) ? upstream.discoveredTools : [];
    for (const rawTool of discovered) {
      const toolId = `mcp:${upstream.id}:${rawTool.name}`;
      const ov = overrides[toolId] || {};
      const resolvedCatId = ov.categoryId !== undefined ? ov.categoryId : upstream.categoryId || null;
      const cat = resolvedCatId ? categoryById.get(resolvedCatId) ?? null : null;
      const catEnabled = cat ? cat.enabled !== false : true;
      const toolEnabled = upstream.enabled !== false && catEnabled && ov.enabled !== false;
      const baseExposed = ov.alias?.trim()
        ? sanitizeToolName(ov.alias.trim())
        : sanitizeToolName(`${upstream.name}_${rawTool.name}`);
      const exposedName = reserveName(baseExposed);
      const description = (ov.description?.trim() || rawTool.description || `MCP tool ${rawTool.name} from ${upstream.name}`).trim();
      const inputSchema = ensureObjectSchema(rawTool.inputSchema, { preserveKeywords: true });
      const annotations = sanitizeToolAnnotations(rawTool.annotations);
      tools.push({
        toolId,
        exposedName,
        originalName: rawTool.name,
        sourceType: "mcp",
        sourceId: upstream.id,
        sourceName: upstream.name,
        transport: upstream.transport,
        categoryId: cat ? cat.id : null,
        categorySlug: cat ? cat.slug : "uncategorized",
        categoryName: cat ? cat.name : "Uncategorized",
        description,
        inputSchema,
        ...(annotations ? { annotations } : {}),
        estimatedTokens: estimateToolTokens({ exposedName, description, inputSchema }),
        enabled: toolEnabled,
        upstreamEnabled: upstream.enabled !== false,
        overrideEnabled: ov.enabled !== false,
        hasOverride: Boolean(ov.alias || ov.description || ov.categoryId !== undefined || ov.enabled === false),
      });
    }
  }

  const addCustomTool = (resource, sourceType) => {
    const isCli = sourceType === "cli";
    const toolId = `${sourceType}:${resource.id}`;
    const ov = overrides[toolId] || {};
    const resolvedCatId = ov.categoryId !== undefined ? ov.categoryId : resource.categoryId || null;
    const cat = resolvedCatId ? categoryById.get(resolvedCatId) ?? null : null;
    const catEnabled = cat ? cat.enabled !== false : true;
    const upstreamEnabled = isCli ? resource.enabled === true : resource.enabled !== false;
    const toolEnabled = upstreamEnabled && catEnabled && ov.enabled !== false;
    const baseExposed = sanitizeToolName(ov.alias?.trim() || resource.name);
    const exposedName = reserveName(baseExposed);
    const fallback = isCli ? `Local CLI tool ${resource.name}` : `${resource.method} ${resource.url}`;
    const description = (ov.description?.trim() || resource.description || fallback).trim();
    const inputSchema = isCli ? buildCliInputSchema(resource.args) : ensureObjectSchema(resource.inputSchema);
    const upperMethod = String(resource.method || "GET").toUpperCase();
    const annotations = isCli
      ? { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      : upperMethod === "GET" || upperMethod === "HEAD"
        ? { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
        : upperMethod === "DELETE"
          ? { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
          : upperMethod === "PUT"
            ? { readOnlyHint: false, idempotentHint: true, openWorldHint: true }
            : { readOnlyHint: false, openWorldHint: true };
    tools.push({
      toolId,
      exposedName,
      originalName: resource.name,
      sourceType,
      sourceId: resource.id,
      sourceName: resource.name,
      ...(isCli ? {} : { method: resource.method, url: resource.url }),
      categoryId: cat ? cat.id : null,
      categorySlug: cat ? cat.slug : "uncategorized",
      categoryName: cat ? cat.name : "Uncategorized",
      description,
      inputSchema,
      annotations,
      estimatedTokens: estimateToolTokens({ exposedName, description, inputSchema }),
      enabled: toolEnabled,
      upstreamEnabled,
      overrideEnabled: ov.enabled !== false,
      hasOverride: Boolean(ov.alias || ov.description || ov.categoryId !== undefined || ov.enabled === false),
    });
  };
  for (const api of apis) addCustomTool(api, "api");

  // Mode A: Aggregate RSS feeds into fixed compact built-in tools
  const activeFeeds = [];
  const activeFeedCountsBySlug = new Map();
  const activeFeedCatIds = new Set();
  for (const feed of feeds) {
    const cat = feed.categoryId ? categoryById.get(feed.categoryId) ?? null : null;
    const catEnabled = cat ? cat.enabled !== false : true;
    if (feed.enabled !== false && catEnabled) {
      activeFeeds.push(feed);
      const slug = cat ? cat.slug : "uncategorized";
      activeFeedCountsBySlug.set(slug, (activeFeedCountsBySlug.get(slug) || 0) + 1);
      activeFeedCatIds.add(cat ? cat.id : null);
    }
  }

  const rssTools = [];
  if (feeds.length > 0) {
    const catSummary = [...activeFeedCountsBySlug.entries()]
      .map(([slug, count]) => `${slug} (${count})`)
      .join(", ");
    const scopeHint =
      activeFeeds.length > 0
        ? ` Active feeds: ${activeFeeds.length}${catSummary ? ` across categories: ${catSummary}` : ""}.`
        : " No enabled feeds currently active.";
    for (const def of RSS_BUILTIN_TOOL_DEFS) {
      const ov = overrides[def.toolId] || {};
      const toolEnabled = activeFeeds.length > 0 && ov.enabled !== false;
      const baseExposed = ov.alias?.trim()
        ? sanitizeToolName(ov.alias.trim())
        : sanitizeToolName(def.originalName);
      const exposedName = reserveName(baseExposed);
      const autoDesc =
        def.toolId === "rss:builtin:fetch_item"
          ? def.defaultDescription
          : `${def.defaultDescription}${scopeHint}`;
      const description = (ov.description?.trim() || autoDesc).trim();
      const inputSchema = ensureObjectSchema(def.inputSchema);
      const toolObj = {
        toolId: def.toolId,
        exposedName,
        originalName: def.originalName,
        sourceType: "rss",
        sourceId: "rss-hub",
        sourceName: "RSS Hub",
        categoryId: null,
        categorySlug: "rss",
        categoryName: "RSS Hub",
        rssCategoryIds: [...activeFeedCatIds],
        rssCategorySlugs: [...activeFeedCountsBySlug.keys()],
        activeFeedCount: activeFeeds.length,
        description,
        inputSchema,
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
        estimatedTokens: estimateToolTokens({ exposedName, description, inputSchema }),
        enabled: toolEnabled,
        upstreamEnabled: activeFeeds.length > 0,
        overrideEnabled: ov.enabled !== false,
        hasOverride: Boolean(ov.alias || ov.description || ov.enabled === false),
      };
      tools.push(toolObj);
      rssTools.push(toolObj);
    }
  }

  const enabledRssTools = rssTools.filter((t) => t.enabled);

  // Mode A: Aggregate installed Skills into fixed compact built-in tools (L1/L2/L3 progressive delivery)
  const activeSkills = [];
  const activeSkillCountsBySlug = new Map();
  const activeSkillCatIds = new Set();
  for (const skill of skills) {
    const cat = skill.categoryId ? categoryById.get(skill.categoryId) ?? null : null;
    const catEnabled = cat ? cat.enabled !== false : true;
    if (skill.enabled !== false && catEnabled) {
      activeSkills.push(skill);
      const slug = cat ? cat.slug : "uncategorized";
      activeSkillCountsBySlug.set(slug, (activeSkillCountsBySlug.get(slug) || 0) + 1);
      activeSkillCatIds.add(cat ? cat.id : null);
    }
  }

  const skillsTools = [];
  if (skills.length > 0) {
    const catSummary = [...activeSkillCountsBySlug.entries()]
      .map(([slug, count]) => `${slug} (${count})`)
      .join(", ");
    const scopeHint =
      activeSkills.length > 0
        ? ` Active skills: ${activeSkills.length}${catSummary ? ` across categories: ${catSummary}` : ""}.`
        : " No enabled skills currently active.";
    for (const def of SKILLS_BUILTIN_TOOL_DEFS) {
      const ov = overrides[def.toolId] || {};
      const toolEnabled = activeSkills.length > 0 && ov.enabled !== false;
      const baseExposed = ov.alias?.trim()
        ? sanitizeToolName(ov.alias.trim())
        : sanitizeToolName(def.originalName);
      const exposedName = reserveName(baseExposed);
      const autoDesc =
        def.toolId === "skills:builtin:read_file"
          ? def.defaultDescription
          : `${def.defaultDescription}${scopeHint}`;
      const description = (ov.description?.trim() || autoDesc).trim();
      const inputSchema = ensureObjectSchema(def.inputSchema);
      const toolObj = {
        toolId: def.toolId,
        exposedName,
        originalName: def.originalName,
        sourceType: "skills",
        sourceId: "skills-hub",
        sourceName: "Skills Hub",
        categoryId: null,
        categorySlug: "skills",
        categoryName: "Skills Hub",
        skillsCategoryIds: [...activeSkillCatIds],
        skillsCategorySlugs: [...activeSkillCountsBySlug.keys()],
        activeSkillCount: activeSkills.length,
        description,
        inputSchema,
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        estimatedTokens: estimateToolTokens({ exposedName, description, inputSchema }),
        enabled: toolEnabled,
        upstreamEnabled: activeSkills.length > 0,
        overrideEnabled: ov.enabled !== false,
        hasOverride: Boolean(ov.alias || ov.description || ov.enabled === false),
      };
      tools.push(toolObj);
      skillsTools.push(toolObj);
    }
  }

  const enabledSkillsTools = skillsTools.filter((t) => t.enabled);
  for (const cli of clis) addCustomTool(cli, "cli");

  const categoryStats = categories.map((cat) => {
    const directTools = tools.filter(
      (t) => t.sourceType !== "rss" && t.sourceType !== "skills" && t.categoryId === cat.id,
    );
    const catFeeds = feeds.filter((f) => f.categoryId === cat.id);
    const catEnabledFeeds = cat.enabled !== false ? catFeeds.filter((f) => f.enabled !== false) : [];
    const catSkills = skills.filter((s) => s.categoryId === cat.id);
    const catEnabledSkills = cat.enabled !== false ? catSkills.filter((s) => s.enabled !== false) : [];
    const rssTotalInCat = catFeeds.length > 0 ? rssTools.length : 0;
    const rssEnabledInCat = catEnabledFeeds.length > 0 ? enabledRssTools.length : 0;
    const skillsTotalInCat = catSkills.length > 0 ? skillsTools.length : 0;
    const skillsEnabledInCat = catEnabledSkills.length > 0 ? enabledSkillsTools.length : 0;
    return {
      ...cat,
      totalFeeds: catFeeds.length,
      enabledFeeds: catEnabledFeeds.length,
      totalSkills: catSkills.length,
      enabledSkills: catEnabledSkills.length,
      totalTools: directTools.length + rssTotalInCat + skillsTotalInCat,
      enabledTools: directTools.filter((t) => t.enabled).length + rssEnabledInCat + skillsEnabledInCat,
    };
  });

  const enabledTools = tools.filter((t) => t.enabled);
  const totalTokens = tools.reduce((sum, t) => sum + (t.estimatedTokens || 0), 0);
  const enabledTokens = enabledTools.reduce((sum, t) => sum + (t.estimatedTokens || 0), 0);
  const disabledSavedTokens = Math.max(0, totalTokens - enabledTokens);
  const progressiveMetaTokens = enabledTools.length > 0 ? 420 : 0;
  const isProgressive = (state?.gateway?.rootMode || "progressive") === "progressive";
  const effectiveRootTokens = isProgressive ? Math.min(enabledTokens, progressiveMetaTokens) : enabledTokens;
  const progressiveSavedTokens = isProgressive ? Math.max(0, enabledTokens - effectiveRootTokens) : 0;

  return {
    tools,
    enabledTools,
    rssTools,
    activeFeedCount: activeFeeds.length,
    skillsTools,
    activeSkillCount: activeSkills.length,
    categoryStats,
    tokenBudget: {
      totalTokens,
      enabledTokens,
      disabledSavedTokens,
      progressiveMetaTokens,
      effectiveRootTokens,
      progressiveSavedTokens,
      totalSavedTokens: disabledSavedTokens + progressiveSavedTokens,
    },
  };
}

/**
 * Generate one-click copy snippets for all popular clients & Group Chat.
 */
export function buildClientSnippets({
  endpointUrl,
  token,
  authEnabled,
  serverName = "mcp-gateway",
  category = null,
  upstream = null,
  rootMode = "progressive",
  categories = [],
  enabledToolCount = 0,
}) {
  const upstreamSlug = upstream ? slugify(upstream.name || upstream.id, upstream.id || "upstream") : "";
  const effectiveServerName = upstream
    ? sanitizeToolName(`${serverName}-${upstreamSlug}`, "mcp-gateway")
    : category
      ? sanitizeToolName(`${serverName}-${category.slug}`, "mcp-gateway")
      : sanitizeToolName(serverName, "mcp-gateway");
  const authHeader = authEnabled && token ? `Bearer ${token}` : null;

  const claudeCode = authHeader
    ? `claude mcp add --transport http ${effectiveServerName} ${endpointUrl} \\\n  --header "Authorization: ${authHeader}"`
    : `claude mcp add --transport http ${effectiveServerName} ${endpointUrl}`;

  const codexLines = [
    `[mcp_servers.${effectiveServerName}]`,
    `url = ${JSON.stringify(endpointUrl)}`,
  ];
  if (authHeader) {
    codexLines.push(`http_headers = { Authorization = ${JSON.stringify(authHeader)} }`);
  }
  const codexToml = codexLines.join("\n");

  const httpEntry = {
    type: "http",
    url: endpointUrl,
    ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
  };
  const httpJson = JSON.stringify({ mcpServers: { [effectiveServerName]: httpEntry } }, null, 2);

  const claudeDesktopArgs = ["-y", "mcp-remote", endpointUrl];
  const claudeDesktopEnv = {};
  if (authHeader) {
    claudeDesktopArgs.push("--header", "Authorization:${MCP_GATEWAY_AUTH}");
    claudeDesktopEnv.MCP_GATEWAY_AUTH = authHeader;
  }
  const claudeDesktop = JSON.stringify(
    {
      mcpServers: {
        [effectiveServerName]: {
          command: "npx",
          args: claudeDesktopArgs,
          ...(Object.keys(claudeDesktopEnv).length > 0 ? { env: claudeDesktopEnv } : {}),
        },
      },
    },
    null,
    2,
  );

  const catLines = categories
    .filter((c) => c.enabled !== false)
    .map((c) => `- ${c.name} (\`${c.slug}\`): ${c.description || `${c.enabledTools ?? 0} 个可用工具`}`)
    .join("\n");

  const groupPrompt = upstream
    ? [
        `本群已接入本地聚合 MCP 单上游直连「${upstream.name}」(\`${effectiveServerName}\`)：`,
        `- 端点：\`${endpointUrl}\``,
        `- 说明：${upstream.description || "直接调用该上游 MCP 暴露的原生工具即可，已隔离其他上游。"}`,
        `- 可直接从 \`${effectiveServerName}\` 中选择工具调用，无需询问密钥或自行拼装 curl。`,
      ].join("\n")
    : category
      ? [
          `本群已接入本地聚合 MCP 分类「${category.name}」(\`${effectiveServerName}\`)：`,
          `- 端点：\`${endpointUrl}\``,
          `- 说明：${category.description || "直接调用该分类下的原生 MCP 工具即可。"}`,
          `- 可直接从 \`${effectiveServerName}\` 中选择工具调用，无需询问密钥或自行拼装 curl。`,
        ].join("\n")
      : [
          `本群统一使用本地唯一聚合 MCP 网关 \`${effectiveServerName}\`（当前已聚合 ${enabledToolCount} 个可用工具）：`,
          `- 端点：\`${endpointUrl}\``,
          rootMode === "progressive"
            ? `- 调用方式（省上下文懒加载）：先调 \`hub_list_categories\` 或 \`hub_search_tools\` 找工具，再用 \`hub_describe_tool\` 看参数，最后用 \`hub_call_tool\` 执行。`
            : `- 调用方式：直接调用 \`${effectiveServerName}\` 中暴露的工具。`,
          catLines ? `- 已配置分类：\n${catLines}` : "",
        ]
          .filter(Boolean)
          .join("\n");

  return {
    serverName: effectiveServerName,
    endpointUrl,
    claudeCode,
    codexToml,
    httpJson,
    claudeDesktop,
    groupPrompt,
  };
}
