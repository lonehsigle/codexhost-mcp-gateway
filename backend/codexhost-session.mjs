/**
 * Zero-config CodexHost session bridge for Smart Quick Import.
 *
 * Instead of asking users to manually configure a third-party OpenAI-compatible AI gateway
 * (Base URL / API Key / Model), this module automatically discovers the running CodexHost
 * local external listener via `<CODEXHOST_DATA_DIR>/cli-credentials.json` (same-user 0600 file),
 * lists available CodexHost Harnesses (`POST /v1/harness/list`), dispatches a read-only
 * documentation parsing session (`POST /v1/delegate/start`), polls its progress/result
 * (`POST /v1/thread/read`), and supports cancelling in-flight sessions (`POST /v1/thread/cancel`).
 */

import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBoundedText } from "./http-utils.mjs";
import { fetchDocumentContent, parseAndNormalizeAiExtraction } from "./smart-import.mjs";

const MAX_CREDENTIAL_BYTES = 4096;
const MAX_CODEXHOST_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_DOC_CHARS_FOR_SESSION = 36_000;
const HTTP_TIMEOUT_MS = 15_000;
const INFO_CACHE_TTL_MS = 15_000;
const MAX_SESSION_DURATION_MS = 10 * 60_000;
const MAX_SESSION_LIFETIME_MS = 60 * 60_000;
const DISPOSE_CANCEL_TIMEOUT_MS = 450;
const JOB_TTL_MS = 30 * 60_000;
const MAX_STORED_JOBS = 20;
// CodexHost 0.45+ enforces a hard limit of 16 concurrent backend `op: "harness"` IPC requests.
// Keep describeHarness concurrency bounded well below that ceiling even with 27+ built-in harnesses.
const HARNESS_DESCRIBE_CONCURRENCY = 6;

const KNOWN_HARNESS_LABELS = {
  codex: "Codex",
  "codex-usage": "Codex",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  antigravity: "Antigravity CLI",
  "cursor-cli": "Cursor CLI",
  cursor: "Cursor",
  opencode: "OpenCode",
  copilot: "GitHub Copilot CLI",
  deepseek: "DeepSeek Harness",
  "deepseek-harness": "DeepSeek Harness",
  dsh: "DeepSeek Harness",
  grok: "Grok",
  "grok-bot": "Grok Bot",
  pi: "Pi",
  omp: "Oh My Pi",
  codebuddy: "CodeBuddy",
  "qwen-code": "Qwen Code",
  "kiro-cli": "Kiro CLI",
  "kimi-code": "Kimi Code",
  workbuddy: "WorkBuddy",
  "workbuddy-cn": "WorkBuddy CN",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  zcode: "ZCode",
  devin: "Devin CLI",
  gemini: "Gemini CLI",
  hermes: "Hermes",
  "minimax-code": "MiniMax Code",
  doubao: "Doubao",
  "command-code": "Command Code",
  muse: "Muse Code",
  "muse-app": "Meta Muse",
};

function formatHarnessFallbackLabel(id) {
  const key = String(id ?? "").trim();
  if (!key) return "CodexHost";
  if (KNOWN_HARNESS_LABELS[key.toLowerCase()]) return KNOWN_HARNESS_LABELS[key.toLowerCase()];
  return key
    .split(/[-_/:]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function resolveCandidateCodexHostDirs({ dataDir, home = os.homedir(), codexHostDataDir = "", env = process.env }) {
  const dirs = [];
  const pushUnique = (dir) => {
    const clean = String(dir ?? "").trim();
    if (!clean) return;
    const resolved = path.resolve(clean);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };

  if (codexHostDataDir) {
    pushUnique(codexHostDataDir);
  }
  if (env?.CODEXHOST_DATA_DIR) {
    pushUnique(env.CODEXHOST_DATA_DIR);
  }
  // Standard CodexHost extension layout: `<CODEXHOST_DATA_DIR>/host-extension-data/<extensionId>`
  if (dataDir) {
    const resolvedData = path.resolve(dataDir);
    const parentDir = path.dirname(resolvedData);
    if (path.basename(parentDir) === "host-extension-data") {
      pushUnique(path.dirname(parentDir));
    }
  }
  if (home) {
    pushUnique(path.join(home, ".codexhost"));
  }
  return dirs;
}

function validateLoopbackEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== "string" || !rawEndpoint.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.origin;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    // EPERM means process exists under another privilege context
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

/**
 * Safely reads a CodexHost `cli-credentials.json` file owned by the current user
 * (rejecting symlinks, world/group-readable permissions, remote URLs, and stale PIDs).
 */
export async function readCliCredentialsFile(filePath, { platform = process.platform } = {}) {
  let handle;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, flags);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    return null;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CREDENTIAL_BYTES) return null;
    if (platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid !== null && info.uid !== uid) return null;
      if ((info.mode & 0o077) !== 0) return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.schemaVersion !== 1) return null;
    if (typeof parsed.token !== "string" || !parsed.token.trim()) return null;
    const endpoint = validateLoopbackEndpoint(parsed.endpoint);
    if (!endpoint) return null;
    if (!isProcessAlive(parsed.pid)) return null;

    return {
      endpoint,
      token: parsed.token.trim(),
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      sourcePath: filePath,
    };
  } finally {
    await handle.close();
  }
}

async function readExplicitClientConnection({ candidateDirs, env = process.env }) {
  let token = typeof env?.CODEXHOST_CLIENT_TOKEN === "string" ? env.CODEXHOST_CLIENT_TOKEN.trim() : "";
  if (!token && typeof env?.CODEXHOST_CLIENT_TOKEN_FILE === "string" && env.CODEXHOST_CLIENT_TOKEN_FILE.trim()) {
    try {
      token = (await readFile(env.CODEXHOST_CLIENT_TOKEN_FILE.trim(), "utf8")).trim();
    } catch {
      token = "";
    }
  }
  if (!token) return null;

  for (const dir of candidateDirs) {
    try {
      const raw = await readFile(path.join(dir, "external-client-endpoint.json"), "utf8");
      const doc = JSON.parse(raw);
      const endpoint = validateLoopbackEndpoint(doc?.endpoint);
      if (endpoint && (!doc.pid || isProcessAlive(doc.pid))) {
        return { endpoint, token, pid: doc.pid || 0, sourcePath: path.join(dir, "external-client-endpoint.json") };
      }
    } catch {
      // Try next candidate dir
    }
  }

  const rawPort = String(env?.CODEXHOST_EXTERNAL_CLIENT_PORT ?? "").trim();
  if (rawPort && rawPort.toLowerCase() !== "off") {
    const port = Number(rawPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { endpoint: `http://127.0.0.1:${port}`, token, pid: 0, sourcePath: "env" };
    }
  }
  return { endpoint: "http://127.0.0.1:4398", token, pid: 0, sourcePath: "default" };
}

export async function discoverCodexHostConnection(options = {}) {
  const candidateDirs = resolveCandidateCodexHostDirs(options);
  for (const dir of candidateDirs) {
    const creds = await readCliCredentialsFile(path.join(dir, "cli-credentials.json"), {
      platform: options.platform ?? process.platform,
    });
    if (creds) return creds;
  }
  const explicit = await readExplicitClientConnection({ candidateDirs, env: options.env ?? process.env });
  if (explicit) return explicit;
  return null;
}

async function postCodexHostJson(connection, route, body = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const url = `${connection.endpoint}${route}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${connection.token}`,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { text } = await readBoundedText(res, {
    maxBytes: MAX_CODEXHOST_RESPONSE_BYTES,
    throwOnOverflow: true,
  });
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const code = parsed?.error?.code || `HTTP_${res.status}`;
    const msg = parsed?.error?.message || text.slice(0, 260) || `CodexHost HTTP ${res.status}`;
    const err = new Error(msg);
    err.code = code;
    err.status = res.status;
    throw err;
  }
  return parsed ?? {};
}

export function buildDocParserPrompt({ rawText = "", sourceUrl = "", fetchWarning = "" }) {
  const excerpt = String(rawText ?? "").trim().slice(0, MAX_DOC_CHARS_FOR_SESSION);
  const parts = [
    "You are helping the CodexHost MCP Unified Gateway plugin parse integration documentation into structured MCP server, HTTP REST API, and RSS/Atom/JSON/Reddit feed definitions.",
    "",
    "Strict operating constraints:",
    "- Read-only analysis task: do NOT create, edit, or delete any files or run mutating shell commands.",
    "- Do NOT ask the user follow-up questions; infer best-effort schema and keep unknown credentials as placeholders like <YOUR_API_KEY> or <YOUR_TOKEN>.",
    "- Return ONLY a single valid JSON object (no surrounding prose, or inside a single ```json code block) matching this exact schema:",
    "{",
    '  "summary": "1-sentence concise Chinese summary of what was extracted",',
    '  "upstreams": [',
    "    {",
    '      "name": "short_identifier",',
    '      "description": "what this MCP server does",',
    '      "transport": "http" | "sse" | "stdio",',
    '      "url": "https://... (for http/sse)",',
    '      "headers": { "Key": "Value or <YOUR_TOKEN>" },',
    '      "command": "npx/node/uvx (for stdio)",',
    '      "args": ["-y", "pkg"],',
    '      "env": { "API_KEY": "<YOUR_API_KEY>" }',
    "    }",
    "  ],",
    '  "apis": [',
    "    {",
    '      "name": "tool_snake_name",',
    '      "description": "clear description for AI models",',
    '      "method": "GET" | "POST" | "PUT" | "PATCH" | "DELETE",',
    '      "url": "https://api.example.com/v1/items/{id}",',
    '      "auth": { "type": "none" | "bearer" | "apikey" | "basic", "token": "<YOUR_API_KEY>", "headerName": "X-API-Key" },',
    '      "headers": {},',
    '      "queryParams": ["q"],',
    '      "bodyTemplate": "",',
    '      "inputSchema": { "type": "object", "properties": { "id": { "type": "string", "description": "..." } }, "required": ["id"] }',
    "    }",
    "  ],",
    '  "feeds": [',
    "    {",
    '      "name": "feed_title",',
    '      "url": "https://example.com/feed.xml or https://www.reddit.com/r/programming/top/.rss?t=day",',
    '      "description": "what this RSS/Atom/JSON/Reddit feed covers",',
    '      "tags": ["news", "tech"],',
    '      "redditJsonMode": true,',
    '      "headers": {}',
    "    }",
    "  ]",
    "}",
    "",
    "Extraction rules:",
    '- Put MCP servers in "upstreams", regular HTTP REST endpoints in "apis", and RSS/Atom/JSON Feed/Reddit subscriptions in "feeds".',
    '- Preserve unknown secret tokens/keys as "<YOUR_API_KEY>" or "<YOUR_TOKEN>" so the plugin prompts the user to fill them.',
    "- If a remote MCP uses OAuth browser sign-in, omit fake Authorization headers.",
    "- If the user only provided a documentation URL and the pre-fetched text is empty or incomplete, fetch/read that URL if you have web access before producing the JSON.",
  ];

  if (sourceUrl) {
    parts.push("", `Source URL: ${sourceUrl}`);
  }
  if (fetchWarning) {
    parts.push(`Note from plugin pre-fetch: ${fetchWarning}`);
  }
  if (excerpt) {
    parts.push("", "Documentation content:", excerpt);
  }
  return parts.join("\n");
}

function extractAgentTextFromMessagesSnapshot(snapshot) {
  const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
  for (const turn of turns) {
    const msgs = Array.isArray(turn?.messages) ? turn.messages : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i];
      if (msg?.role === "agent" && typeof msg.text === "string" && msg.text.trim()) {
        return msg.text.trim();
      }
    }
  }
  return "";
}

function latestProgressText(snapshot) {
  const list = Array.isArray(snapshot?.progress) ? snapshot.progress : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const txt = String(list[i]?.text ?? "").trim();
    if (txt) return txt.slice(0, 240);
  }
  return "";
}

function summarizePendingQuestions(snapshot) {
  const list = Array.isArray(snapshot?.pendingQuestions) ? snapshot.pendingQuestions : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.question || item.prompt || item.title || item.message || "").trim();
    if (text) out.push(text.slice(0, 200));
  }
  return out.slice(0, 5);
}

export class SmartImportSessionManager {
  constructor({
    dataDir,
    home = os.homedir(),
    platform = process.platform,
    codexHostDataDir = "",
    env = process.env,
    describeHarness = null,
    getPreferredHarnessId = () => "",
    setPreferredHarnessId = null,
    parserWorkDir = "",
    docFetchImpl = fetch,
  }) {
    this.dataDir = dataDir;
    this.home = home;
    this.platform = platform;
    this.codexHostDataDir = codexHostDataDir;
    this.env = env;
    this.docFetchImpl = typeof docFetchImpl === "function" ? docFetchImpl : fetch;
    this.describeHarness = typeof describeHarness === "function" ? describeHarness : null;
    this.getPreferredHarnessId = typeof getPreferredHarnessId === "function" ? getPreferredHarnessId : () => "";
    this.setPreferredHarnessId = typeof setPreferredHarnessId === "function" ? setPreferredHarnessId : null;
    this.customParserWorkDir = parserWorkDir || "";
    this.ephemeralWorkDir = "";
    this.workDirPromise = null;
    this.infoCache = null;
    this.infoInFlight = null;
    this.jobs = new Map();
  }

  async #getConnection() {
    return await discoverCodexHostConnection({
      dataDir: this.dataDir,
      home: this.home,
      platform: this.platform,
      codexHostDataDir: this.codexHostDataDir,
      env: this.env,
    });
  }

  async #ensureParserWorkDir() {
    if (this.customParserWorkDir) {
      await mkdir(this.customParserWorkDir, { recursive: true, mode: 0o700 });
      return this.customParserWorkDir;
    }
    if (this.ephemeralWorkDir) return this.ephemeralWorkDir;
    if (!this.workDirPromise) {
      this.workDirPromise = (async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-parser-"));
        if (this.platform !== "win32") {
          await chmod(dir, 0o700).catch(() => {});
        }
        this.ephemeralWorkDir = dir;
        return dir;
      })().finally(() => {
        this.workDirPromise = null;
      });
    }
    return await this.workDirPromise;
  }

  async #decorateHarnesses(ids) {
    const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!this.describeHarness) {
      return uniqueIds.map((id) => ({ id, name: formatHarnessFallbackLabel(id) }));
    }
    const items = new Array(uniqueIds.length);
    const workerCount = Math.min(HARNESS_DESCRIBE_CONCURRENCY, uniqueIds.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < uniqueIds.length) {
        const index = cursor;
        cursor += 1;
        const id = uniqueIds[index];
        let name = formatHarnessFallbackLabel(id);
        try {
          const meta = await this.describeHarness(id);
          if (meta && typeof meta.name === "string" && meta.name.trim()) {
            name = meta.name.trim();
          }
        } catch {
          // Fall back to formatted id
        }
        items[index] = { id, name };
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return items;
  }

  #pickDefaultHarness(harnesses) {
    if (!harnesses.length) return "";
    const preferred = String(this.getPreferredHarnessId() || "").trim();
    if (preferred && harnesses.some((h) => h.id === preferred)) return preferred;
    const codex = harnesses.find((h) => h.id === "codex");
    return codex ? codex.id : harnesses[0].id;
  }

  #pruneJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (now - job.updatedAt > JOB_TTL_MS && job.state !== "running") {
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size <= MAX_STORED_JOBS) return;
    const ordered = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const job of ordered) {
      if (this.jobs.size <= MAX_STORED_JOBS) break;
      if (job.state !== "running") this.jobs.delete(job.id);
    }
  }

  /**
   * Checks whether CodexHost's local session bridge is currently reachable and returns
   * the list of available Harnesses. Uses a short TTL cache for fast `overview` reads
   * and supports `forceRefresh: true` when opening Smart Import or clicking Re-detect.
   */
  async getInfo({ forceRefresh = false, timeoutMs = 6_000 } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.infoCache && now - this.infoCache.fetchedAt < INFO_CACHE_TTL_MS) {
      const harnesses = this.infoCache.value.harnesses || [];
      const defaultHarnessId = this.#pickDefaultHarness(harnesses);
      return {
        ...this.infoCache.value,
        defaultHarnessId,
        preferredHarnessId: defaultHarnessId || String(this.getPreferredHarnessId() || "").trim(),
      };
    }

    if (!forceRefresh && this.infoInFlight) {
      return await this.infoInFlight;
    }

    const fetchTask = this.#probeInfo(timeoutMs).finally(() => {
      if (this.infoInFlight === fetchTask) this.infoInFlight = null;
    });
    this.infoInFlight = fetchTask;
    return await fetchTask;
  }

  async #probeInfo(timeoutMs) {
    const preferredHarnessId = String(this.getPreferredHarnessId() || "").trim();
    const connection = await this.#getConnection();
    if (!connection) {
      const result = {
        available: false,
        reason: "CREDENTIALS_NOT_FOUND",
        message:
          "未检测到运行中的 CodexHost 本地会话接口（cli-credentials.json）。请确认 CodexHost 正在运行且未禁用外部客户端监听。",
        harnesses: [],
        defaultHarnessId: "",
        preferredHarnessId,
      };
      this.infoCache = { fetchedAt: Date.now(), value: result };
      return result;
    }

    try {
      const listRes = await postCodexHostJson(connection, "/v1/harness/list", {}, timeoutMs);
      const harnesses = await this.#decorateHarnesses(listRes?.harnesses || []);
      const defaultHarnessId = this.#pickDefaultHarness(harnesses);
      const result =
        harnesses.length === 0
          ? {
              available: false,
              reason: "NO_HARNESS_AVAILABLE",
              message: "CodexHost 当前没有可用的会话 Agent（Harness），请先在 CodexHost 中配置至少一个 Agent。",
              harnesses: [],
              defaultHarnessId: "",
              preferredHarnessId,
            }
          : {
              available: true,
              reason: null,
              message: "",
              harnesses,
              defaultHarnessId,
              preferredHarnessId: defaultHarnessId,
            };
      this.infoCache = { fetchedAt: Date.now(), value: result };
      return result;
    } catch (err) {
      const result = {
        available: false,
        reason: err?.code || "HOST_UNREACHABLE",
        message: err instanceof Error ? err.message : String(err),
        harnesses: [],
        defaultHarnessId: "",
        preferredHarnessId,
      };
      this.infoCache = { fetchedAt: Date.now(), value: result };
      return result;
    }
  }

  /**
   * Starts a CodexHost delegation session to parse documentation text or a URL.
   * Returns immediately with `{ jobId, threadId, harnessId, harnessName, deepLink, state }`.
   */
  async start({ inputText = "", docUrl = "", harnessId = "" } = {}) {
    this.#pruneJobs();

    const rawInput = String(inputText ?? "").trim();
    let resolvedUrl = String(docUrl ?? "").trim();
    let docBody = rawInput;
    let fetchWarning = "";

    const singleLineUrl = !resolvedUrl && /^https?:\/\/\S+$/i.test(rawInput) && !rawInput.includes("\n");
    const urlToFetch = resolvedUrl || (singleLineUrl ? rawInput : "");
    if (urlToFetch) {
      resolvedUrl = urlToFetch;
      if (singleLineUrl) docBody = "";
      try {
        const fetched = await fetchDocumentContent(urlToFetch, { fetchImpl: this.docFetchImpl });
        docBody = fetched.text;
        resolvedUrl = fetched.resolvedUrl || urlToFetch;
      } catch (err) {
        // Unlike local-only extraction, a live CodexHost session can still inspect/reason about the URL directly
        fetchWarning = err instanceof Error ? err.message : String(err);
      }
    }

    if (!docBody && !resolvedUrl) {
      throw new Error("Please paste a documentation URL or documentation text");
    }

    const connection = await this.#getConnection();
    if (!connection) {
      this.infoCache = null;
      const err = new Error(
        "未检测到运行中的 CodexHost 本地会话接口（cli-credentials.json）。请确认 CodexHost 正在运行且外部本地监听未关闭。",
      );
      err.code = "CODEXHOST_UNAVAILABLE";
      throw err;
    }

    const listRes = await postCodexHostJson(connection, "/v1/harness/list", {}, 8_000);
    const harnesses = await this.#decorateHarnesses(listRes?.harnesses || []);
    if (harnesses.length === 0) {
      this.infoCache = null;
      const err = new Error("CodexHost 当前没有可用的会话 Agent（Harness），请先在 CodexHost 中启用一个 Agent。");
      err.code = "NO_HARNESS_AVAILABLE";
      throw err;
    }

    const requested = String(harnessId ?? "").trim();
    const chosen =
      (requested && harnesses.find((h) => h.id === requested)) ||
      harnesses.find((h) => h.id === this.#pickDefaultHarness(harnesses)) ||
      harnesses[0];

    if (this.setPreferredHarnessId && chosen.id !== this.getPreferredHarnessId()) {
      try {
        await this.setPreferredHarnessId(chosen.id);
      } catch {
        // Non-fatal preference save error
      }
    }

    const cwd = await this.#ensureParserWorkDir();
    const jobId = `smj_${crypto.randomBytes(6).toString("hex")}`;
    const task = buildDocParserPrompt({ rawText: docBody, sourceUrl: resolvedUrl, fetchWarning });

    let started;
    try {
      started = await postCodexHostJson(
        connection,
        "/v1/delegate/start",
        {
          harnessId: chosen.id,
          cwd,
          taskName: "MCP 网关文档智能解析",
          task,
          requestId: jobId,
        },
        20_000,
      );
    } catch (err) {
      if (err?.code === "PARENT_THREAD_AMBIGUOUS") {
        const wrapped = new Error(
          `无法唯一路由到本机 CodexHost 会话（${err.message}）。请确认本机仅开启一个活跃 CodexHost 运行时后重试，或先使用「本地极速解析」。`,
        );
        wrapped.code = err.code;
        throw wrapped;
      }
      throw err;
    }

    const threadId = String(started?.threadId ?? "").trim();
    if (!threadId) {
      throw new Error("CodexHost session started without returning a threadId");
    }

    const now = Date.now();
    const job = {
      id: jobId,
      state: "running",
      threadStatus: String(started?.status || "running"),
      threadId,
      harnessId: String(started?.harnessId || chosen.id),
      harnessName: chosen.name,
      deepLink: String(started?.deepLink || `codex://threads/${threadId}`),
      resolvedUrl,
      progress: "",
      pendingQuestion: false,
      pendingQuestions: [],
      deadlineAt: now + MAX_SESSION_DURATION_MS,
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      connection,
      pollPromise: null,
    };
    this.jobs.set(jobId, job);
    return this.#serializeJob(job);
  }

  /**
   * Polls a running CodexHost session job once (coalescing concurrent polls and guarding
   * against cancel races) and parses the structured JSON result once completed.
   */
  async poll({ jobId } = {}) {
    const job = this.jobs.get(String(jobId ?? "").trim());
    if (!job) {
      const err = new Error("Smart import session job not found");
      err.code = "JOB_NOT_FOUND";
      throw err;
    }
    if (job.state !== "running") {
      return this.#serializeJob(job);
    }
    if (job.pollPromise) {
      return await job.pollPromise;
    }

    const p = this.#pollRunningJob(job).finally(() => {
      if (job.pollPromise === p) job.pollPromise = null;
    });
    job.pollPromise = p;
    return await p;
  }

  async #pollRunningJob(job) {
    const now = Date.now();
    const deadlineAt = Number.isFinite(job.deadlineAt) ? job.deadlineAt : job.createdAt + MAX_SESSION_DURATION_MS;
    if (now > deadlineAt || now - job.createdAt > MAX_SESSION_LIFETIME_MS) {
      const unanswered = Boolean(job.pendingQuestion);
      await this.cancel({ jobId: job.id });
      job.state = "error";
      job.error = unanswered
        ? "CodexHost 解析会话长时间等待人工回答，已自动取消。请重新发起或在会话中处理。"
        : "CodexHost 解析会话已超时（超过 10 分钟），已自动取消。请尝试精简文档内容或重试。";
      return this.#serializeJob(job);
    }

    const latestConn = await this.#getConnection();
    if (latestConn) {
      job.connection = latestConn;
    }
    const connection = job.connection;
    if (!connection) {
      job.state = "error";
      job.error = "CodexHost 本地会话连接已断开，请确认 CodexHost 仍在运行后重试。";
      return this.#serializeJob(job);
    }

    const snapshot = await postCodexHostJson(
      connection,
      "/v1/thread/read",
      { threadId: job.threadId, view: "result" },
      15_000,
    );

    // Re-check terminal state in case cancel() ran while /v1/thread/read was in flight
    if (job.state !== "running") {
      return this.#serializeJob(job);
    }

    job.updatedAt = Date.now();
    job.threadStatus = String(snapshot?.status || job.threadStatus || "running");
    const prog = latestProgressText(snapshot);
    if (prog) job.progress = prog;
    const rawPending = Array.isArray(snapshot?.pendingQuestions) ? snapshot.pendingQuestions : [];
    job.pendingQuestions = summarizePendingQuestions(snapshot);
    job.pendingQuestion = job.threadStatus === "running" && rawPending.length > 0;
    if (job.pendingQuestion) {
      job.deadlineAt = Math.min(job.updatedAt + MAX_SESSION_DURATION_MS, job.createdAt + MAX_SESSION_LIFETIME_MS);
    }

    if (job.threadStatus === "completed") {
      let rawContent =
        snapshot?.result?.availability === "available" && typeof snapshot.result.text === "string"
          ? snapshot.result.text.trim()
          : "";

      if (!rawContent) {
        try {
          const msgSnap = await postCodexHostJson(
            connection,
            "/v1/thread/read",
            { threadId: job.threadId, view: "messages" },
            15_000,
          );
          if (job.state !== "running") {
            return this.#serializeJob(job);
          }
          rawContent = extractAgentTextFromMessagesSnapshot(msgSnap);
        } catch {
          // Handled below if still empty
        }
      }

      if (job.state !== "running") {
        return this.#serializeJob(job);
      }

      if (!rawContent) {
        job.state = "error";
        job.error = snapshot?.result?.message || "CodexHost 会话已完成，但未返回可解析的文本内容。";
        return this.#serializeJob(job);
      }

      try {
        const parsed = parseAndNormalizeAiExtraction(rawContent, {
          mode: "codexhost-session",
          sourceLabel: job.harnessName,
        });
        job.state = "completed";
        job.result = {
          ...parsed,
          resolvedUrl: job.resolvedUrl,
          harnessId: job.harnessId,
          harnessName: job.harnessName,
          threadId: job.threadId,
          deepLink: job.deepLink,
        };
      } catch (err) {
        job.state = "error";
        const preview = rawContent.replace(/\s+/g, " ").slice(0, 180);
        job.error = `会话返回内容不是有效 JSON：${err instanceof Error ? err.message : String(err)}${preview ? `（回复片段：${preview}）` : ""}`;
      }
      return this.#serializeJob(job);
    }

    if (job.threadStatus === "failed" || job.threadStatus === "interrupted") {
      job.state = "error";
      job.error =
        snapshot?.result?.message ||
        snapshot?.result?.text ||
        (job.threadStatus === "interrupted" ? "CodexHost 解析会话已中断。" : "CodexHost 解析会话执行失败。");
      return this.#serializeJob(job);
    }

    return this.#serializeJob(job);
  }

  /**
   * Cancels an active CodexHost session job.
   */
  async cancel({ jobId, timeoutMs = 8_000 } = {}) {
    const job = this.jobs.get(String(jobId ?? "").trim());
    if (!job) return { cancelled: true };
    const wasRunning = job.state === "running";
    job.state = "cancelled";
    job.updatedAt = Date.now();

    if (wasRunning && job.threadId) {
      const connection = (await this.#getConnection()) || job.connection;
      if (connection) {
        try {
          await postCodexHostJson(connection, "/v1/thread/cancel", { threadId: job.threadId }, timeoutMs);
        } catch {
          // Ignore cancel error if thread already finished
        }
      }
    }
    return { cancelled: true, job: this.#serializeJob(job) };
  }

  /**
   * Synchronous helper that starts a session and waits until completion (used by fallback RPCs/tests).
   */
  async analyzeAndWait({ inputText = "", docUrl = "", harnessId = "", timeoutMs = 120_000, pollIntervalMs = 500 } = {}) {
    const started = await this.start({ inputText, docUrl, harnessId });
    const deadline = Date.now() + Math.max(2_000, Number(timeoutMs) || 120_000);
    while (Date.now() < deadline) {
      const current = await this.poll({ jobId: started.jobId });
      if (current.state === "completed") return current.result;
      if (current.state === "error") throw new Error(current.error || "CodexHost session analysis failed");
      if (current.state === "cancelled") throw new Error("CodexHost session analysis was cancelled");
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    await this.cancel({ jobId: started.jobId });
    throw new Error("CodexHost session analysis timed out");
  }

  async dispose() {
    const cancellations = [];
    for (const job of this.jobs.values()) {
      if (job.state === "running") {
        cancellations.push(this.cancel({ jobId: job.id, timeoutMs: DISPOSE_CANCEL_TIMEOUT_MS }).catch(() => {}));
      }
    }
    if (cancellations.length > 0) {
      // Keep extension backend shutdown well inside CodexHost's <1s dispose budget
      let timer = null;
      await Promise.race([
        Promise.allSettled(cancellations),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 650);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
    this.jobs.clear();
    this.infoCache = null;
    if (this.ephemeralWorkDir) {
      const dir = this.ephemeralWorkDir;
      this.ephemeralWorkDir = "";
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  #serializeJob(job) {
    return {
      jobId: job.id,
      state: job.state,
      threadStatus: job.threadStatus,
      threadId: job.threadId,
      harnessId: job.harnessId,
      harnessName: job.harnessName,
      deepLink: job.deepLink,
      progress: job.progress,
      pendingQuestion: Boolean(job.pendingQuestion),
      pendingQuestions: Array.isArray(job.pendingQuestions) ? job.pendingQuestions : [],
      elapsedMs: Math.max(0, Date.now() - job.createdAt),
      result: job.result,
      error: job.error,
    };
  }
}
