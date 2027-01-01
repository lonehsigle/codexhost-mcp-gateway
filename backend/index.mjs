/**
 * CodexHost Extension (`manifestVersion: 2`) single-instance Node backend.
 *
 * Hosts the local unified Streamable HTTP MCP gateway, upstream MCP & HTTP API
 * execution engines, full CRUD for categories/MCPs/APIs/tool-overrides/AI-targets,
 * one-click config snippet generation, and user-customizable storage path migration.
 */

import os from "node:os";
import {
  AUTH_TYPES,
  buildCatalogSnapshot,
  buildClientSnippets,
  buildOpmlXml,
  CATEGORY_COLORS,
  compressToolResult,
  ensureObjectSchema,
  findMissingEnvVars,
  FORBIDDEN_OBJ_KEYS,
  HTTP_METHODS,
  isToolAllowedInReadOnlyMode,
  normalizeCliConfig,
  normalizeFeedUrlInput,
  parseCurlCommand,
  parseMcpServersJson,
  parseOpenApiSpec,
  parseOpmlXml,
  redactExportBundle,
  sanitizeToolAnnotations,
  sanitizeToolName,
  slugify,
} from "../shared/models.mjs";
import {
  ALLOWED_TARGET_FORMATS,
  inspectAiTargets,
  listAllTargets,
  PROJECT_MCP_FORMATS,
  readTargetRawConfig,
  scanLocalClientMcps,
  syncGatewayToProjectDir,
  syncGatewayToTarget,
} from "./ai-targets.mjs";
import { SmartImportSessionManager } from "./codexhost-session.mjs";
import { LocalMcpGatewayServer, safeArgsPreview } from "./gateway-server.mjs";
import {
  buildChildProxyEnv,
  createProxyAwareFetch,
  readCodexHostNetworkProxy,
  resolveCodexHostDataDir,
} from "./network-proxy.mjs";
import { OAuthManager } from "./oauth.mjs";
import { clearRegistryCache, MCP_PRESETS, searchMcpCatalog } from "./registry.mjs";
import { extractFromDocumentLocal, fetchDocumentContent } from "./smart-import.mjs";
import { atomicWriteText, GatewayStore, generateGatewayToken, generateId, normalizeState } from "./store.mjs";
import { executeCustomApi } from "./upstream-api.mjs";
import { CliManager } from "./upstream-cli.mjs";
import { configFingerprint, UpstreamAuthRequiredError, UpstreamMcpManager } from "./upstream-mcp.mjs";
import { RSS_PRESETS, RssManager } from "./upstream-rss.mjs";
import {
  BUILTIN_SKILL_PRESETS,
  buildSkillMarkdown,
  DEFAULT_SKILL_SOURCES,
  parseSkillMarkdown,
  resolveSkillInput,
  SkillsHubManager,
} from "./skills-hub.mjs";

function cleanStringRecord(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k).trim();
    if (key && !FORBIDDEN_OBJ_KEYS.has(key)) out[key] = String(v ?? "");
  }
  return out;
}

const REDACTED_MARKER_RE = /^(?:Bearer\s+)?<REDACTED>$/i;

function countRedactedValues(record) {
  if (!record || typeof record !== "object") return 0;
  let count = 0;
  for (const val of Object.values(record)) {
    if (REDACTED_MARKER_RE.test(String(val ?? "").trim())) count += 1;
  }
  return count;
}

function countRedactedInTextOrList(items) {
  let count = 0;
  for (const item of items) {
    const s = String(item ?? "");
    const matches = s.match(/<REDACTED>/gi);
    if (matches) count += matches.length;
  }
  return count;
}

function normalizeCacheTtlSec(raw, fallback = 600) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.min(Math.max(Math.round(num), 0), 86_400) : fallback;
}

function sanitizeImportedUpstream(raw, { id, categoryId }) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name ?? "").trim();
  if (!name) return null;
  const transport = ["stdio", "http", "sse"].includes(raw.transport) ? raw.transport : "http";
  const command = transport === "stdio" ? String(raw.command ?? "").trim() : "";
  const url = transport !== "stdio" ? String(raw.url ?? "").trim() : "";
  if (transport === "stdio" && !command) return null;
  if (transport !== "stdio" && !/^https?:\/\//i.test(url)) return null;
  const env = transport === "stdio" ? cleanStringRecord(raw.env) : {};
  const headers = transport !== "stdio" ? cleanStringRecord(raw.headers) : {};
  const discoveredTools = Array.isArray(raw.discoveredTools)
    ? raw.discoveredTools
        .filter((item) => item && typeof item.name === "string" && item.name.trim())
        .map((item) => {
          const annotations = sanitizeToolAnnotations(item.annotations);
          return {
            name: item.name.trim(),
            description: typeof item.description === "string" ? item.description : "",
            inputSchema: ensureObjectSchema(item.inputSchema, { preserveKeywords: true }),
            ...(annotations ? { annotations } : {}),
          };
        })
    : [];
  const nowIso = new Date().toISOString();
  return {
    record: {
      id,
      name,
      description: String(raw.description ?? "").trim(),
      categoryId,
      transport,
      command,
      args: transport === "stdio" && Array.isArray(raw.args) ? raw.args.map(String) : [],
      cwd: transport === "stdio" ? String(raw.cwd ?? "").trim() : "",
      env,
      url,
      headers,
      timeoutMs: Math.min(Math.max(Number(raw.timeoutMs) || 20_000, 1000), 120_000),
      enabled: raw.enabled !== false,
      discoveredTools,
      lastProbedAt: typeof raw.lastProbedAt === "string" ? raw.lastProbedAt : null,
      lastProbeError: null,
      authRequired: false,
      lastWwwAuthenticate: "",
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
      updatedAt: nowIso,
    },
    redactedCount:
      countRedactedValues(env) +
      countRedactedValues(headers) +
      countRedactedInTextOrList([url, ...(transport === "stdio" && Array.isArray(raw.args) ? raw.args : [])]),
  };
}

function sanitizeImportedApi(raw, { id, categoryId }) {
  if (!raw || typeof raw !== "object") return null;
  const name = sanitizeToolName(raw.name, "");
  const url = String(raw.url ?? "").trim();
  if (!name || !/^https?:\/\//i.test(url)) return null;
  const method = HTTP_METHODS.includes(String(raw.method || "GET").toUpperCase())
    ? String(raw.method || "GET").toUpperCase()
    : "GET";
  const rawAuth = raw.auth && typeof raw.auth === "object" ? raw.auth : { type: "none" };
  const authType = AUTH_TYPES.includes(rawAuth.type) ? rawAuth.type : "none";
  const auth =
    authType === "bearer"
      ? { type: "bearer", token: String(rawAuth.token ?? "").trim() }
      : authType === "apikey"
        ? {
            type: "apikey",
            headerName: String(rawAuth.headerName || "X-API-Key").trim() || "X-API-Key",
            token: String(rawAuth.token ?? "").trim(),
          }
        : authType === "basic"
          ? {
              type: "basic",
              username: String(rawAuth.username ?? ""),
              password: String(rawAuth.password ?? ""),
            }
          : { type: "none" };
  const headers = cleanStringRecord(raw.headers);
  let redactedCount = countRedactedValues(headers) + countRedactedInTextOrList([url]);
  if (auth.token && REDACTED_MARKER_RE.test(auth.token)) redactedCount += 1;
  if (auth.password && REDACTED_MARKER_RE.test(auth.password)) redactedCount += 1;
  const nowIso = new Date().toISOString();
  return {
    record: {
      id,
      name,
      description: String(raw.description ?? "").trim() || `${method} ${url}`,
      categoryId,
      method,
      url,
      headers,
      auth,
      queryParams: Array.isArray(raw.queryParams)
        ? raw.queryParams.map((k) => String(k).trim()).filter(Boolean)
        : [],
      bodyTemplate: String(raw.bodyTemplate ?? ""),
      inputSchema: ensureObjectSchema(raw.inputSchema),
      timeoutMs: Math.min(Math.max(Number(raw.timeoutMs) || 25_000, 1000), 120_000),
      enabled: raw.enabled !== false,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
      updatedAt: nowIso,
    },
    redactedCount,
  };
}

function parseTagsInput(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw ?? "")
        .split(/[,，\n]/)
        .map((s) => s.trim());
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item ?? "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean.slice(0, 40));
  }
  return out.slice(0, 20);
}

function sanitizeImportedFeed(raw, { id, categoryId }) {
  if (!raw || typeof raw !== "object") return null;
  const url = String(raw.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return null;
  let fallbackName = "RSS Feed";
  try {
    fallbackName = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    // Ignore
  }
  const name = String(raw.name ?? "").trim() || fallbackName;
  const headers = cleanStringRecord(raw.headers);
  const redactedCount = countRedactedValues(headers) + countRedactedInTextOrList([url]);
  const nowIso = new Date().toISOString();
  return {
    record: {
      id,
      name,
      description: String(raw.description ?? "").trim(),
      url,
      categoryId,
      tags: parseTagsInput(raw.tags),
      headers,
      userAgent: String(raw.userAgent ?? "").trim(),
      timeoutMs: Math.min(Math.max(Number(raw.timeoutMs) || 15_000, 1_000), 120_000),
      cacheTtlSec: normalizeCacheTtlSec(raw.cacheTtlSec, 600),
      redditJsonMode: typeof raw.redditJsonMode === "boolean" ? raw.redditJsonMode : /reddit\.com/i.test(url),
      enabled: raw.enabled !== false,
      detectedFormat: typeof raw.detectedFormat === "string" ? raw.detectedFormat : "",
      detectedTitle: typeof raw.detectedTitle === "string" ? raw.detectedTitle : "",
      lastProbedAt: typeof raw.lastProbedAt === "string" ? raw.lastProbedAt : null,
      lastProbeError: null,
      lastItemCount: Number.isFinite(Number(raw.lastItemCount)) ? Number(raw.lastItemCount) : 0,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
      updatedAt: nowIso,
    },
    redactedCount,
  };
}

export function createGatewayController({
  dataDir,
  home = os.homedir(),
  platform = process.platform,
  codexHostDataDir = "",
  codexHostEnv = process.env,
  describeHarness = null,
  openHostRoute = null,
  parserWorkDir = "",
  skillsFetchImpl = fetch,
  skillsAllowLoopback = false,
}) {
  const store = new GatewayStore(dataDir, { home });
  const resolvedHostDataDir = resolveCodexHostDataDir(dataDir, codexHostDataDir, codexHostEnv || process.env);
  const getProxyInfo = () =>
    readCodexHostNetworkProxy({
      hostDataDir: resolvedHostDataDir,
      env: codexHostEnv || process.env,
      enabled: store.state?.gateway?.followHostProxy !== false,
    });
  const proxyAwareFetch = createProxyAwareFetch({ getProxyInfo, baseFetch: fetch });
  const getChildProxyEnv = () => buildChildProxyEnv(codexHostEnv || process.env, getProxyInfo());
  const effectiveSkillsFetch = skillsFetchImpl === fetch ? proxyAwareFetch : skillsFetchImpl;

  const oauthManager = new OAuthManager({
    getStorageDir: () => store.activeDataDir,
    fetchImpl: proxyAwareFetch,
  });
  const mcpManager = new UpstreamMcpManager({
    getOAuthToken: (upstreamId, opts) => oauthManager.getValidAccessToken(upstreamId, opts),
    runtimeEnv: codexHostEnv || process.env,
    fetchImpl: proxyAwareFetch,
    getProxyEnv: getChildProxyEnv,
  });
  const rssManager = new RssManager({
    runtimeEnv: codexHostEnv || process.env,
    fetchImpl: proxyAwareFetch,
    getProxyInfo,
  });
  const cliManager = new CliManager({
    home,
    runtimeEnv: codexHostEnv || process.env,
    getProxyEnv: getChildProxyEnv,
  });
  const skillsManager = new SkillsHubManager({
    getStorageDir: () => store.activeDataDir,
    home,
    platform,
    runtimeEnv: codexHostEnv || process.env,
    fetchImpl: effectiveSkillsFetch,
    allowLoopback: Boolean(skillsAllowLoopback),
  });
  let mutex = Promise.resolve();
  const serialize = (fn) => {
    const next = mutex.then(fn, fn);
    mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const smartSessionManager = new SmartImportSessionManager({
    dataDir,
    home,
    platform,
    codexHostDataDir,
    env: codexHostEnv,
    describeHarness,
    parserWorkDir,
    docFetchImpl: proxyAwareFetch,
    getPreferredHarnessId: () => store.state?.sessionParser?.preferredHarnessId || "",
    setPreferredHarnessId: (harnessId) =>
      serialize(async () => {
        if (!store.state) return;
        store.state.sessionParser = {
          ...(store.state.sessionParser || {}),
          preferredHarnessId: String(harnessId ?? "").trim(),
        };
        await store.saveState();
      }),
  });

  function resolveActiveRssFeeds({ pinnedCategorySlug = null, pinnedCategoryId = undefined } = {}) {
    const categories = store.state.categories || [];
    const catById = new Map(categories.map((c) => [c.id, c]));
    const feeds = Array.isArray(store.state.feeds) ? store.state.feeds : [];

    const active = feeds.filter((f) => {
      if (f.enabled === false) return false;
      const cat = f.categoryId ? catById.get(f.categoryId) || null : null;
      if (cat && cat.enabled === false) return false;
      if (pinnedCategorySlug) {
        return pinnedCategoryId === null ? !f.categoryId : f.categoryId === pinnedCategoryId;
      }
      return true;
    });
    return { active, catById };
  }

  async function executeRssTool(tool, rawArgs = {}, execContext = {}) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const pinnedSlug = execContext.pinnedCategorySlug || null;
    const pinnedCatId = pinnedSlug ? execContext.pinnedCategoryId ?? null : undefined;
    const { active, catById } = resolveActiveRssFeeds({
      pinnedCategorySlug: pinnedSlug,
      pinnedCategoryId: pinnedCatId,
    });

    const filterFeedsByArgs = () => {
      const requestedCategory = String(args.category ?? "").trim().toLowerCase();
      if (pinnedSlug && requestedCategory && requestedCategory !== pinnedSlug.toLowerCase()) {
        throw new Error(
          `Category endpoint "/mcp/c/${pinnedSlug}" is isolated to category "${pinnedSlug}" and cannot query "${requestedCategory}".`,
        );
      }

      let scoped = active;
      if (!pinnedSlug && requestedCategory && requestedCategory !== "all" && requestedCategory !== "rss") {
        if (requestedCategory === "uncategorized") {
          scoped = scoped.filter((f) => !f.categoryId);
        } else {
          const matchedCat = (store.state.categories || []).find(
            (c) => c.slug.toLowerCase() === requestedCategory || c.id === args.category,
          );
          if (!matchedCat) {
            return [];
          }
          scoped = scoped.filter((f) => f.categoryId === matchedCat.id);
        }
      }

      const tagFilter = String(args.tag ?? "").trim().toLowerCase();
      if (tagFilter) {
        scoped = scoped.filter((f) =>
          (f.tags || []).some((tg) => String(tg).toLowerCase().includes(tagFilter)),
        );
      }

      if (Array.isArray(args.feedIds) && args.feedIds.length > 0) {
        const wanted = new Set(args.feedIds.map((id) => String(id).trim()).filter(Boolean));
        const matched = scoped.filter((f) => wanted.has(f.id) || wanted.has(f.name));
        if (pinnedSlug && matched.length === 0) {
          throw new Error(
            `None of the requested feedIds belong to category "${pinnedSlug}".`,
          );
        }
        scoped = matched;
      }

      return scoped;
    };

    const wrapJson = (payload) => ({
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    });

    if (tool.toolId === "rss:builtin:list_feeds") {
      const scoped = filterFeedsByArgs();
      const catCounts = new Map();
      const items = scoped.map((f) => {
        const cat = f.categoryId ? catById.get(f.categoryId) || null : null;
        const catSlug = cat ? cat.slug : "uncategorized";
        catCounts.set(catSlug, (catCounts.get(catSlug) || 0) + 1);
        return {
          feedId: f.id,
          name: f.name,
          category: catSlug,
          categoryName: cat ? cat.name : "Uncategorized",
          url: f.url,
          description: f.description || "",
          tags: f.tags || [],
          format: f.detectedFormat || null,
          cacheTtlSec: f.cacheTtlSec ?? 600,
          redditJsonMode: Boolean(f.redditJsonMode),
          lastProbedAt: f.lastProbedAt || null,
          lastItemCount: f.lastItemCount || 0,
        };
      });
      return wrapJson({
        scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
        count: items.length,
        categories: [...catCounts.entries()].map(([slug, count]) => ({ slug, count })),
        feeds: items,
      });
    }

    if (tool.toolId === "rss:builtin:fetch_feeds") {
      const scoped = filterFeedsByArgs();
      if (scoped.length === 0) {
        return wrapJson({
          scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
          feedsQueried: 0,
          succeeded: 0,
          failed: 0,
          returned: 0,
          items: [],
          message: "No enabled RSS feeds matched the current filter/scope.",
        });
      }
      const digest = await rssManager.fetchDigest(scoped, catById, {
        query: args.query,
        sinceHours: args.sinceHours,
        limitPerFeed: args.limitPerFeed,
        maxItems: args.maxItems,
        summaryMaxChars: args.summaryMaxChars,
        includeSummary: args.includeSummary !== false,
        forceRefresh: Boolean(args.forceRefresh),
      });
      return wrapJson({
        scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
        ...digest,
      });
    }

    if (tool.toolId === "rss:builtin:fetch_item") {
      const detail = await rssManager.fetchItemDetail(args.url, active, {
        includeComments: args.includeComments !== false,
        maxComments: args.maxComments,
        maxChars: args.maxChars,
        pinnedCategoryId: pinnedCatId,
      });
      return wrapJson(detail);
    }

    throw new Error(`Unsupported RSS tool: ${tool.toolId}`);
  }

  async function executeCatalogTool(tool, args, execContext = {}) {
    if (tool.sourceType === "mcp") {
      const upstream = store.state.upstreams.find((u) => u.id === tool.sourceId);
      if (!upstream) throw new Error(`Upstream MCP not found: ${tool.sourceId}`);
      return await mcpManager.callTool(upstream, tool.originalName, args);
    }
    if (tool.sourceType === "api") {
      const apiDef = store.state.apis.find((a) => a.id === tool.sourceId);
      if (!apiDef) throw new Error(`HTTP API tool not found: ${tool.sourceId}`);
      return await executeCustomApi(apiDef, args, {
        runtimeEnv: codexHostEnv || process.env,
        fetchImpl: proxyAwareFetch,
      });
    }
    if (tool.sourceType === "cli") {
      const cli = store.state.clis.find((item) => item.id === tool.sourceId);
      if (!cli || !tool.enabled) throw new Error("CLI tool not found or disabled");
      return await cliManager.run(cli, args);
    }
    if (tool.sourceType === "rss") {
      return await executeRssTool(tool, args, execContext);
    }
    if (tool.sourceType === "skills") {
      return await executeSkillsTool(tool, args, execContext);
    }
    throw new Error(`Unsupported tool source: ${tool.sourceType}`);
  }

  function getMergedSkillSources() {
    const saved = Array.isArray(store.state?.skillSources) ? store.state.skillSources : [];
    const savedById = new Map(saved.filter((s) => s && s.id).map((s) => [s.id, s]));
    const merged = [];
    for (const def of DEFAULT_SKILL_SOURCES) {
      const ov = savedById.get(def.id);
      if (ov) {
        merged.push({
          ...def,
          enabled: ov.enabled !== false,
          ...(typeof ov.branch === "string" && ov.branch.trim() ? { branch: ov.branch.trim() } : {}),
          ...(typeof ov.subpath === "string" ? { subpath: ov.subpath.trim() } : {}),
          ...(ov.headers && typeof ov.headers === "object" ? { headers: cleanStringRecord(ov.headers) } : {}),
        });
      } else {
        merged.push({ ...def });
      }
    }
    const builtinIds = new Set(DEFAULT_SKILL_SOURCES.map((d) => d.id));
    for (const src of saved) {
      if (!src || !src.id || builtinIds.has(src.id)) continue;
      merged.push({
        ...src,
        builtin: false,
        enabled: src.enabled !== false,
      });
    }
    return merged;
  }

  function resolveActiveSkills({ pinnedCategorySlug = null, pinnedCategoryId = undefined } = {}) {
    const categories = store.state.categories || [];
    const catById = new Map(categories.map((c) => [c.id, c]));
    const skills = Array.isArray(store.state.skills) ? store.state.skills : [];

    const active = skills.filter((s) => {
      if (s.enabled === false) return false;
      const cat = s.categoryId ? catById.get(s.categoryId) || null : null;
      if (cat && cat.enabled === false) return false;
      if (pinnedCategorySlug) {
        return pinnedCategoryId === null ? !s.categoryId : s.categoryId === pinnedCategoryId;
      }
      return true;
    });
    return { active, catById };
  }

  function findSkillInScope(activeSkills, rawKey, pinnedSlug) {
    const key = String(rawKey ?? "").trim();
    if (!key) throw new Error("Skill identifier is required");
    const lower = key.toLowerCase();
    const matched =
      activeSkills.find((s) => s.id === key || String(s.slug || "").toLowerCase() === lower) ||
      activeSkills.find((s) => String(s.name || "").toLowerCase() === lower);
    if (!matched) {
      if (pinnedSlug) {
        throw new Error(
          `Skill "${key}" was not found or is disabled in category "/mcp/c/${pinnedSlug}".`,
        );
      }
      throw new Error(`Skill not found or disabled: ${key}`);
    }
    return matched;
  }

  async function executeSkillsTool(tool, rawArgs = {}, execContext = {}) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const pinnedSlug = execContext.pinnedCategorySlug || null;
    const pinnedCatId = pinnedSlug ? execContext.pinnedCategoryId ?? null : undefined;
    const { active, catById } = resolveActiveSkills({
      pinnedCategorySlug: pinnedSlug,
      pinnedCategoryId: pinnedCatId,
    });
    const wrapJson = (payload) => ({
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    });

    if (tool.toolId === "skills:builtin:list") {
      const requestedCategory = String(args.category ?? "").trim().toLowerCase();
      if (pinnedSlug && requestedCategory && requestedCategory !== pinnedSlug.toLowerCase()) {
        throw new Error(
          `Category endpoint "/mcp/c/${pinnedSlug}" is isolated to category "${pinnedSlug}" and cannot query "${requestedCategory}".`,
        );
      }
      let scoped = active;
      if (!pinnedSlug && requestedCategory && requestedCategory !== "all" && requestedCategory !== "skills") {
        if (requestedCategory === "uncategorized") {
          scoped = scoped.filter((s) => !s.categoryId);
        } else {
          const matchedCat = (store.state.categories || []).find(
            (c) => c.slug.toLowerCase() === requestedCategory || c.id === args.category,
          );
          scoped = matchedCat ? scoped.filter((s) => s.categoryId === matchedCat.id) : [];
        }
      }
      const tagFilter = String(args.tag ?? "").trim().toLowerCase();
      if (tagFilter) {
        scoped = scoped.filter((s) =>
          (s.tags || []).some((tg) => String(tg).toLowerCase().includes(tagFilter)),
        );
      }
      const query = String(args.query ?? "").trim().toLowerCase();
      if (query) {
        const tokens = query.split(/\s+/).filter(Boolean);
        scoped = scoped.filter((s) => {
          const hay = [
            s.id,
            s.slug,
            s.name,
            s.description,
            s.author,
            ...(s.tags || []),
            ...(s.triggers || []),
          ]
            .join(" ")
            .toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });
      }
      const limit = Math.min(Math.max(Number(args.limit) || 40, 1), 100);
      const catCounts = new Map();
      const items = scoped.slice(0, limit).map((s) => {
        const cat = s.categoryId ? catById.get(s.categoryId) || null : null;
        const catSlug = cat ? cat.slug : "uncategorized";
        catCounts.set(catSlug, (catCounts.get(catSlug) || 0) + 1);
        return {
          skillId: s.id,
          slug: s.slug,
          name: s.name,
          description: s.description || "",
          category: catSlug,
          categoryName: cat ? cat.name : "Uncategorized",
          tags: s.tags || [],
          triggers: s.triggers || [],
          version: s.version || "",
          author: s.author || "",
          fileCount: s.fileCount || 0,
          promptName: `skill_${sanitizeToolName(s.slug || s.id, "skill")}`,
          sourceType: s.sourceType || "custom",
        };
      });
      return wrapJson({
        scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
        count: items.length,
        totalActive: active.length,
        categories: [...catCounts.entries()].map(([slug, count]) => ({ slug, count })),
        skills: items,
      });
    }

    if (tool.toolId === "skills:builtin:get") {
      const skill = findSkillInScope(active, args.skill, pinnedSlug);
      const doc = await skillsManager.readSkillDocument(skill.id);
      const maxChars = Math.min(Math.max(Number(args.maxChars) || 24_000, 400), 64_000);
      const truncated = doc.raw.length > maxChars;
      const cat = skill.categoryId ? catById.get(skill.categoryId) || null : null;
      return wrapJson({
        scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
        skillId: skill.id,
        slug: skill.slug,
        name: skill.name,
        description: skill.description || doc.parsed.description || "",
        category: cat ? cat.slug : "uncategorized",
        tags: skill.tags || [],
        triggers: skill.triggers || [],
        version: skill.version || "",
        author: skill.author || "",
        sourceUrl: skill.sourceUrl || "",
        files: doc.files,
        truncated,
        instructions: truncated ? `${doc.raw.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]` : doc.raw,
      });
    }

    if (tool.toolId === "skills:builtin:read_file") {
      const skill = findSkillInScope(active, args.skill, pinnedSlug);
      const relPath = String(args.path ?? "").trim();
      if (!relPath) throw new Error("File path is required");
      const fileData = await skillsManager.readSkillFile(skill.id, relPath, {
        maxChars: args.maxChars,
      });
      return wrapJson({
        scope: pinnedSlug ? `/mcp/c/${pinnedSlug}` : "/mcp",
        skillId: skill.id,
        slug: skill.slug,
        ...fileData,
      });
    }

    throw new Error(`Unsupported Skills tool: ${tool.toolId}`);
  }

  function listScopedPrompts(execContext = {}) {
    const pinnedSlug = execContext.pinnedCategorySlug || null;
    const pinnedCatId = pinnedSlug ? execContext.pinnedCategoryId ?? null : undefined;
    const { active, catById } = resolveActiveSkills({
      pinnedCategorySlug: pinnedSlug,
      pinnedCategoryId: pinnedCatId,
    });
    const usedNames = new Set();
    return active.map((s) => {
      const base = `skill_${sanitizeToolName(s.slug || s.id, "skill")}`;
      let promptName = base;
      let idx = 2;
      while (usedNames.has(promptName)) {
        promptName = `${base}_${idx}`;
        idx += 1;
      }
      usedNames.add(promptName);
      const cat = s.categoryId ? catById.get(s.categoryId) || null : null;
      const catPrefix = cat ? `[${cat.name}] ` : "";
      return {
        name: promptName,
        title: s.name,
        description: `${catPrefix}${s.description || s.name}`.trim(),
        arguments: [
          {
            name: "task",
            description: "Specific task or question to apply this skill to (optional).",
            required: false,
          },
          {
            name: "context",
            description: "Additional context, file paths, or constraints (optional).",
            required: false,
          },
        ],
      };
    });
  }

  async function getScopedPrompt(promptName, promptArgs = {}, execContext = {}) {
    const pinnedSlug = execContext.pinnedCategorySlug || null;
    const pinnedCatId = pinnedSlug ? execContext.pinnedCategoryId ?? null : undefined;
    const { active } = resolveActiveSkills({
      pinnedCategorySlug: pinnedSlug,
      pinnedCategoryId: pinnedCatId,
    });
    const prompts = listScopedPrompts(execContext);
    const idx = prompts.findIndex((p) => p.name === promptName);
    if (idx < 0 || !active[idx]) {
      throw new Error(
        pinnedSlug
          ? `Prompt "${promptName}" not found in category "/mcp/c/${pinnedSlug}".`
          : `Prompt not found: ${promptName}`,
      );
    }
    const skill = active[idx];
    const doc = await skillsManager.readSkillDocument(skill.id);
    const fileHint =
      doc.files.length > 0
        ? `\n\n## Bundled Supporting Files\nUse \`skills_read_file\` with \`skill: "${skill.slug}"\` to read any of:\n${doc.files.map((f) => `- \`${f.path}\` (${f.bytes} bytes)`).join("\n")}`
        : "";
    const parts = [
      `Follow the Agent Skill "${skill.name}" (\`${skill.slug}\`) strictly:\n\n${doc.raw.trim()}${fileHint}`,
    ];
    const task = typeof promptArgs?.task === "string" ? promptArgs.task.trim() : "";
    const extraCtx = typeof promptArgs?.context === "string" ? promptArgs.context.trim() : "";
    if (task) parts.push(`\n\n---\n## User Task\n${task}`);
    if (extraCtx) parts.push(`\n\n## Additional Context\n${extraCtx}`);
    return {
      description: skill.description || skill.name,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: parts.join(""),
          },
        },
      ],
    };
  }

  function computeObservabilityStats() {
    const entries = Array.isArray(store.logs) ? store.logs : [];
    const totalCalls = entries.length;
    let okCalls = 0;
    let totalDurationMs = 0;
    let savedChars = 0;
    for (const item of entries) {
      if (item?.ok) okCalls += 1;
      if (Number.isFinite(Number(item?.durationMs))) totalDurationMs += Number(item.durationMs);
      if (Number.isFinite(Number(item?.savedChars)) && Number(item.savedChars) > 0) {
        savedChars += Number(item.savedChars);
      }
    }
    const errorCalls = totalCalls - okCalls;
    const runtime = mcpManager.getRuntimeStats();
    return {
      totalCalls,
      okCalls,
      errorCalls,
      successRate: totalCalls > 0 ? Math.round((okCalls / totalCalls) * 1000) / 10 : 100,
      avgDurationMs: totalCalls > 0 ? Math.round(totalDurationMs / totalCalls) : 0,
      savedChars,
      estimatedSavedTokens: Math.round(savedChars / 4),
      activeStdioConnections: runtime.activeStdioConnections,
    };
  }

  const gatewayServer = new LocalMcpGatewayServer({
    getState: () => store.state,
    executeCatalogTool,
    listScopedPrompts,
    getScopedPrompt,
    getRuntimeStats: () => mcpManager.getRuntimeStats(),
    getObservabilityStats: computeObservabilityStats,
    onCallLogged: (entry) => store.appendLog(entry),
  });

  async function init() {
    await store.init();
    mcpManager.setStdioIdleTimeoutSec(store.state?.gateway?.stdioIdleTimeoutSec ?? 600);
    await oauthManager.load();
    await gatewayServer.start();
  }

  const getTargetOpts = () => ({
    home,
    platform,
    env: codexHostEnv || process.env,
    gatewayPort: gatewayServer.getStatus().port || store.state?.gateway?.port || 4399,
  });

  async function buildOverview() {
    const catalog = buildCatalogSnapshot(store.state);
    const targetOpts = getTargetOpts();
    const targets = await inspectAiTargets(store.state, targetOpts);
    const localScan = await scanLocalClientMcps(store.state, targetOpts);
    const localSkillScan = await skillsManager.scanLocalSkills(store.state.skills || []);
    const backups = await store.listBackups();
    const codexHostSession = await smartSessionManager.getInfo({ forceRefresh: false, timeoutMs: 2_500 });
    const runtimeEnv = codexHostEnv || process.env;
    const missingEnvByResource = {};
    for (const u of store.state.upstreams) {
      const missing = findMissingEnvVars(u, runtimeEnv);
      if (missing.length > 0) missingEnvByResource[`mcp:${u.id}`] = missing;
    }
    for (const a of store.state.apis) {
      const missing = findMissingEnvVars(a, runtimeEnv);
      if (missing.length > 0) missingEnvByResource[`api:${a.id}`] = missing;
    }
    for (const cli of store.state.clis) {
      const missing = findMissingEnvVars(cli, runtimeEnv);
      if (missing.length > 0) missingEnvByResource[`cli:${cli.id}`] = missing;
    }
    for (const f of store.state.feeds || []) {
      const missing = findMissingEnvVars(f, runtimeEnv);
      if (missing.length > 0) missingEnvByResource[`rss:${f.id}`] = missing;
    }
    const mergedSkillSources = getMergedSkillSources();
    for (const src of mergedSkillSources) {
      const missing = findMissingEnvVars(src, runtimeEnv);
      if (missing.length > 0) missingEnvByResource[`skillSource:${src.id}`] = missing;
    }

    const rawProxyInfo = getProxyInfo();
    const networkProxy = {
      enabled: rawProxyInfo.enabled,
      active: rawProxyInfo.active,
      source: rawProxyInfo.source,
      proxyUrl: rawProxyInfo.redactedProxyUrl,
      bypassCount: rawProxyInfo.bypassCount,
    };

    return {
      gateway: {
        ...store.state.gateway,
        status: gatewayServer.getStatus(),
      },
      networkProxy,
      hostCapabilities: {
        canOpenThreadInHost: typeof openHostRoute === "function",
      },
      codexHostSession,
      oauthStatusByUpstream: oauthManager.getPublicStatusMap(),
      storage: store.getStorageInfo(),
      categories: catalog.categoryStats,
      upstreams: store.state.upstreams,
      apis: store.state.apis,
      clis: store.state.clis,
      feeds: store.state.feeds || [],
      skills: store.state.skills || [],
      skillSources: mergedSkillSources,
      toolOverrides: store.state.toolOverrides,
      tools: catalog.tools,
      rssTools: catalog.rssTools || [],
      skillsTools: catalog.skillsTools || [],
      tokenBudget: catalog.tokenBudget,
      missingEnvByResource,
      presets: MCP_PRESETS,
      rssPresets: RSS_PRESETS,
      skillPresets: BUILTIN_SKILL_PRESETS.map(({ content: _c, files: _f, ...meta }) => ({
        ...meta,
        fileCount: _f ? Object.keys(_f).length : 0,
      })),
      enabledToolCount: catalog.enabledTools.length,
      totalToolCount: catalog.tools.length,
      enabledFeedCount: catalog.activeFeedCount || 0,
      totalFeedCount: (store.state.feeds || []).length,
      enabledSkillCount: catalog.activeSkillCount || 0,
      totalSkillCount: (store.state.skills || []).length,
      targets,
      projectFormats: PROJECT_MCP_FORMATS,
      observability: computeObservabilityStats(),
      localScan,
      localSkillScan,
      backups,
      logs: store.logs,
    };
  }

  // ---------- Categories CRUD ----------
  async function saveCategory(params = {}) {
    return serialize(async () => {
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("Category name is required");
      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
      const existing = id ? store.state.categories.find((c) => c.id === id) : null;
      const rawSlug = String(params.slug ?? "").trim() || name;
      let slug = slugify(rawSlug, `cat-${Date.now().toString(36)}`);
      if (slug === "uncategorized") slug = "general";

      const conflict = store.state.categories.find((c) => c.slug === slug && c.id !== (existing?.id ?? ""));
      if (conflict) {
        throw new Error(`Category slug "${slug}" already exists`);
      }

      const color =
        typeof params.color === "string" && /^#[0-9a-fA-F]{6}$/.test(params.color.trim())
          ? params.color.trim()
          : existing?.color || CATEGORY_COLORS[store.state.categories.length % CATEGORY_COLORS.length];

      const record = {
        id: existing?.id || generateId("cat"),
        name,
        slug,
        description: String(params.description ?? "").trim(),
        color,
        enabled: params.enabled !== false,
        updatedAt: new Date().toISOString(),
        createdAt: existing?.createdAt || new Date().toISOString(),
      };

      if (existing) {
        const idx = store.state.categories.findIndex((c) => c.id === existing.id);
        store.state.categories[idx] = record;
      } else {
        store.state.categories.push(record);
      }
      await store.saveState();
      return { category: record, overview: await buildOverview() };
    });
  }

  async function deleteCategory({ id } = {}) {
    return serialize(async () => {
      const before = store.state.categories.length;
      store.state.categories = store.state.categories.filter((c) => c.id !== id);
      if (store.state.categories.length === before) throw new Error("Category not found");

      for (const u of store.state.upstreams) {
        if (u.categoryId === id) u.categoryId = null;
      }
      for (const a of store.state.apis) {
        if (a.categoryId === id) a.categoryId = null;
      }
      for (const cli of store.state.clis) {
        if (cli.categoryId === id) cli.categoryId = null;
      }
      for (const f of store.state.feeds || []) {
        if (f.categoryId === id) f.categoryId = null;
      }
      for (const s of store.state.skills || []) {
        if (s.categoryId === id) s.categoryId = null;
      }
      for (const ov of Object.values(store.state.toolOverrides)) {
        if (ov && ov.categoryId === id) ov.categoryId = null;
      }
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  // ---------- Upstream MCP CRUD ----------
  async function saveUpstream(params = {}) {
    return serialize(async () => {
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("MCP server name is required");
      const transport = ["stdio", "http", "sse"].includes(params.transport) ? params.transport : "http";
      const command = String(params.command ?? "").trim();
      const url = String(params.url ?? "").trim();
      if (transport === "stdio" && !command) throw new Error("stdio command is required");
      if (transport !== "stdio" && !/^https?:\/\//i.test(url)) {
        throw new Error("Valid http(s) URL is required");
      }

      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
      const existing = id ? store.state.upstreams.find((u) => u.id === id) : null;
      const categoryId =
        params.categoryId && store.state.categories.some((c) => c.id === params.categoryId)
          ? params.categoryId
          : null;

      const connection = {
        transport,
        command: transport === "stdio" ? command : "",
        args: transport === "stdio" && Array.isArray(params.args) ? params.args.map(String) : [],
        cwd: transport === "stdio" ? String(params.cwd ?? "").trim() : "",
        env: transport === "stdio" ? cleanStringRecord(params.env) : {},
        url: transport !== "stdio" ? url : "",
        headers: transport !== "stdio" ? cleanStringRecord(params.headers) : {},
      };
      const connectionChanged = Boolean(existing) && configFingerprint(existing) !== configFingerprint(connection);
      const record = {
        id: existing?.id || generateId("mcp"),
        name,
        description: String(params.description ?? "").trim(),
        categoryId,
        ...connection,
        timeoutMs: Math.min(Math.max(Number(params.timeoutMs) || 20_000, 1000), 120_000),
        enabled: params.enabled !== false,
        discoveredTools: connectionChanged ? [] : existing?.discoveredTools || [],
        lastProbedAt: connectionChanged ? null : existing?.lastProbedAt || null,
        lastProbeError: connectionChanged ? null : existing?.lastProbeError || null,
        authRequired: connectionChanged ? false : Boolean(existing?.authRequired),
        lastWwwAuthenticate: connectionChanged ? "" : existing?.lastWwwAuthenticate || "",
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (existing) {
        const idx = store.state.upstreams.findIndex((u) => u.id === existing.id);
        store.state.upstreams[idx] = record;
        if (connectionChanged || !record.enabled) mcpManager.evict(existing.id);
      } else {
        store.state.upstreams.push(record);
      }
      await store.saveState();
      return { upstream: record, connectionChanged, overview: await buildOverview() };
    });
  }

  async function importUpstreamsJson({ jsonText, categoryId = null } = {}) {
    return serialize(async () => {
      const drafts = parseMcpServersJson(jsonText);
      const validCat =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      const imported = [];
      for (const draft of drafts) {
        const record = {
          id: generateId("mcp"),
          name: draft.name,
          description: draft.description || "",
          categoryId: validCat,
          transport: draft.transport,
          command: draft.command || "",
          args: draft.args || [],
          cwd: draft.cwd || "",
          env: cleanStringRecord(draft.env),
          url: draft.url || "",
          headers: cleanStringRecord(draft.headers),
          timeoutMs: 20_000,
          enabled: true,
          discoveredTools: [],
          lastProbedAt: null,
          lastProbeError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        store.state.upstreams.push(record);
        imported.push(record);
      }
      await store.saveState();
      return { count: imported.length, upstreams: imported, overview: await buildOverview() };
    });
  }

  async function toggleUpstream({ id, enabled } = {}) {
    return serialize(async () => {
      const item = store.state.upstreams.find((u) => u.id === id);
      if (!item) throw new Error("Upstream MCP not found");
      item.enabled = enabled !== undefined ? Boolean(enabled) : !item.enabled;
      item.updatedAt = new Date().toISOString();
      if (!item.enabled) mcpManager.evict(item.id);
      await store.saveState();
      return { upstream: item, overview: await buildOverview() };
    });
  }

  async function deleteUpstream({ id } = {}) {
    return serialize(async () => {
      const before = store.state.upstreams.length;
      store.state.upstreams = store.state.upstreams.filter((u) => u.id !== id);
      if (store.state.upstreams.length === before) throw new Error("Upstream MCP not found");
      mcpManager.evict(id);
      await oauthManager.deleteForUpstream(id);
      const prefix = `mcp:${id}:`;
      for (const key of Object.keys(store.state.toolOverrides)) {
        if (key.startsWith(prefix)) delete store.state.toolOverrides[key];
      }
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  async function runUpstreamProbe(item, { enabled = item.enabled, batch = false } = {}) {
    const { id, name } = item;
    const isCurrent = () => store.state.upstreams.includes(item) && item.enabled === enabled;
    const skipped = { id, name, ok: false, skipped: true };
    if (!isCurrent()) return skipped;
    let tools;
    let failure;
    try {
      tools = await mcpManager.probeAndListTools({ ...item });
    } catch (err) {
      if (err?.code === "PROBE_SUPERSEDED") return skipped;
      failure = err instanceof Error ? err : new Error(String(err));
    }
    return serialize(async () => {
      if (!isCurrent()) return skipped;
      item.lastProbedAt = new Date().toISOString();
      item.lastProbeError = failure?.message ?? null;
      const authRequired = failure instanceof UpstreamAuthRequiredError || failure?.code === "AUTH_REQUIRED";
      if (!failure) {
        item.discoveredTools = tools;
        item.updatedAt = item.lastProbedAt;
        item.authRequired = false;
        item.lastWwwAuthenticate = "";
      } else if (authRequired) {
        item.authRequired = true;
        item.lastWwwAuthenticate = failure.wwwAuthenticate || "";
      }
      if (!batch) await store.saveState();
      if (failure) {
        return { id, name, ok: false, authRequired, error: failure.message };
      }
      return { id, name, ok: true, toolCount: tools.length, ...(batch ? {} : { tools }) };
    });
  }

  async function probeUpstream({ id } = {}) {
    const item = store.state.upstreams.find((upstream) => upstream.id === id);
    if (!item) throw new Error("Upstream MCP not found");
    const result = await runUpstreamProbe(item);
    if (!result.ok && !result.skipped) {
      const error = new Error(result.error);
      if (result.authRequired) error.code = "AUTH_REQUIRED";
      throw error;
    }
    return { tools: result.tools || [], skipped: Boolean(result.skipped), overview: await buildOverview() };
  }

  async function scanLocalMcps() {
    const localScan = await scanLocalClientMcps(store.state, getTargetOpts());
    return { localScan };
  }

  async function importLocalMcps({ candidateKeys = [], categoryId = null } = {}) {
    return serialize(async () => {
      const scan = await scanLocalClientMcps(store.state, getTargetOpts());
      const selectedSet = new Set(Array.isArray(candidateKeys) ? candidateKeys.map(String) : []);
      if (selectedSet.size === 0) {
        throw new Error("Please select at least one discovered MCP server to import");
      }
      const validCat =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      const imported = [];
      let skipped = 0;

      for (const candidate of scan.candidates) {
        if (!selectedSet.has(candidate.candidateKey)) continue;
        if (candidate.alreadyInGateway) {
          skipped += 1;
          continue;
        }
        const sourcesLabel = candidate.presentIn.map((p) => p.targetName).join(", ");
        const record = {
          id: generateId("mcp"),
          name: candidate.name,
          description: candidate.description || (sourcesLabel ? `Imported from ${sourcesLabel}` : ""),
          categoryId: validCat,
          transport: candidate.transport,
          command: candidate.command || "",
          args: Array.isArray(candidate.args) ? candidate.args.map(String) : [],
          cwd: candidate.cwd || "",
          env: cleanStringRecord(candidate.env),
          url: candidate.url || "",
          headers: cleanStringRecord(candidate.headers),
          timeoutMs: 20_000,
          enabled: true,
          discoveredTools: [],
          lastProbedAt: null,
          lastProbeError: null,
          authRequired: false,
          lastWwwAuthenticate: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        store.state.upstreams.push(record);
        imported.push(record);
      }

      if (imported.length > 0) {
        await store.saveState();
      }
      return {
        count: imported.length,
        skipped,
        upstreams: imported,
        overview: await buildOverview(),
      };
    });
  }

  async function probeUpstreamsBatch({ ids = [] } = {}) {
    const selected = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
    const requested = store.state.upstreams
      .filter((item) => selected ? selected.has(item.id) : item.enabled !== false)
      .map((item) => ({ item, enabled: item.enabled }));

    const results = new Array(requested.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < requested.length) {
        const index = nextIndex++;
        const { item, enabled } = requested[index];
        results[index] = await runUpstreamProbe(item, { enabled, batch: true });
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, requested.length) }, worker));
    const skipped = results.filter((result) => result.skipped).length;
    if (results.length > skipped) await serialize(() => store.saveState());
    return {
      total: results.length,
      passed: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok && !result.skipped && !result.authRequired).length,
      authRequired: results.filter((result) => result.authRequired).length,
      skipped,
      results,
      overview: await buildOverview(),
    };
  }

  // ---------- Custom HTTP API Tools CRUD ----------
  async function saveApi(params = {}) {
    return serialize(async () => {
      const name = sanitizeToolName(params.name, "");
      if (!name) throw new Error("API tool name is required");
      const url = String(params.url ?? "").trim();
      if (!/^https?:\/\//i.test(url)) throw new Error("Valid http(s) URL is required");
      const method = HTTP_METHODS.includes(String(params.method || "GET").toUpperCase())
        ? String(params.method || "GET").toUpperCase()
        : "GET";

      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
      const existing = id ? store.state.apis.find((a) => a.id === id) : null;
      const categoryId =
        params.categoryId && store.state.categories.some((c) => c.id === params.categoryId)
          ? params.categoryId
          : null;

      const rawAuth = params.auth && typeof params.auth === "object" ? params.auth : { type: "none" };
      const authType = AUTH_TYPES.includes(rawAuth.type) ? rawAuth.type : "none";
      const auth =
        authType === "bearer"
          ? { type: "bearer", token: String(rawAuth.token ?? "").trim() }
          : authType === "apikey"
            ? {
                type: "apikey",
                headerName: String(rawAuth.headerName || "X-API-Key").trim() || "X-API-Key",
                token: String(rawAuth.token ?? "").trim(),
              }
            : authType === "basic"
              ? {
                  type: "basic",
                  username: String(rawAuth.username ?? ""),
                  password: String(rawAuth.password ?? ""),
                }
              : { type: "none" };

      const queryParams = Array.isArray(params.queryParams)
        ? params.queryParams.map((k) => String(k).trim()).filter(Boolean)
        : String(params.queryParams ?? "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean);

      const record = {
        id: existing?.id || generateId("api"),
        name,
        description: String(params.description ?? "").trim() || `${method} ${url}`,
        categoryId,
        method,
        url,
        headers: cleanStringRecord(params.headers),
        auth,
        queryParams,
        bodyTemplate: String(params.bodyTemplate ?? ""),
        inputSchema: ensureObjectSchema(params.inputSchema),
        timeoutMs: Math.min(Math.max(Number(params.timeoutMs) || 25_000, 1000), 120_000),
        enabled: params.enabled !== false,
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (existing) {
        const idx = store.state.apis.findIndex((a) => a.id === existing.id);
        store.state.apis[idx] = record;
      } else {
        store.state.apis.push(record);
      }
      await store.saveState();
      return { api: record, overview: await buildOverview() };
    });
  }

  async function importOpenApi({ jsonText, baseUrl = "", categoryId = null } = {}) {
    return serialize(async () => {
      const drafts = parseOpenApiSpec(jsonText, baseUrl);
      const validCat =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      const imported = [];
      for (const d of drafts) {
        const record = {
          id: generateId("api"),
          name: d.name,
          description: d.description,
          categoryId: validCat,
          method: d.method,
          url: d.url,
          headers: cleanStringRecord(d.headers),
          auth: { type: "none" },
          queryParams: d.queryParams || [],
          bodyTemplate: d.bodyTemplate || "",
          inputSchema: ensureObjectSchema(d.inputSchema),
          timeoutMs: 25_000,
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        store.state.apis.push(record);
        imported.push(record);
      }
      await store.saveState();
      return { count: imported.length, apis: imported, overview: await buildOverview() };
    });
  }

  async function toggleApi({ id, enabled } = {}) {
    return serialize(async () => {
      const item = store.state.apis.find((a) => a.id === id);
      if (!item) throw new Error("HTTP API tool not found");
      item.enabled = enabled !== undefined ? Boolean(enabled) : !item.enabled;
      item.updatedAt = new Date().toISOString();
      await store.saveState();
      return { api: item, overview: await buildOverview() };
    });
  }

  async function deleteApi({ id } = {}) {
    return serialize(async () => {
      const before = store.state.apis.length;
      store.state.apis = store.state.apis.filter((a) => a.id !== id);
      if (store.state.apis.length === before) throw new Error("HTTP API tool not found");
      delete store.state.toolOverrides[`api:${id}`];
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  async function saveCli(params = {}) {
    return serialize(async () => {
      const existing = store.state.clis.find((item) => item.id === params.id);
      if (params.id && !existing) throw new Error("CLI tool not found");
      const categoryId = params.categoryId || null;
      if (categoryId && !store.state.categories.some((cat) => cat.id === categoryId)) {
        throw new Error("CLI category not found");
      }
      const now = new Date().toISOString();
      const cli = {
        ...normalizeCliConfig(params),
        id: existing?.id || generateId("cli"),
        categoryId,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      if (existing) Object.assign(existing, cli);
      else store.state.clis.push(cli);
      await store.saveState();
      return { cli, overview: await buildOverview() };
    });
  }

  async function toggleCli({ id, enabled } = {}) {
    return serialize(async () => {
      const cli = store.state.clis.find((item) => item.id === id);
      if (!cli) throw new Error("CLI tool not found");
      cli.enabled = enabled === undefined ? !cli.enabled : enabled === true;
      cli.updatedAt = new Date().toISOString();
      await store.saveState();
      return { cli, overview: await buildOverview() };
    });
  }

  async function deleteCli({ id } = {}) {
    return serialize(async () => {
      const index = store.state.clis.findIndex((item) => item.id === id);
      if (index < 0) throw new Error("CLI tool not found");
      store.state.clis.splice(index, 1);
      delete store.state.toolOverrides[`cli:${id}`];
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  // ---------- RSS / Atom / JSON Feed Sources CRUD ----------
  async function saveFeed(params = {}) {
    return serialize(async () => {
      const rawUrl = String(params.url ?? "").trim();
      const url = params.autoNormalizeReddit !== false
        ? normalizeFeedUrlInput(rawUrl, { convertReddit: true })
        : rawUrl;
      if (!/^https?:\/\//i.test(url)) throw new Error("Valid http(s) RSS/Atom feed URL is required");
      let fallbackName = "RSS Feed";
      try {
        fallbackName = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        // Keep fallback
      }
      const name = String(params.name ?? "").trim() || fallbackName;
      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
      if (!Array.isArray(store.state.feeds)) store.state.feeds = [];
      const existing = id ? store.state.feeds.find((f) => f.id === id) : null;
      const categoryId =
        params.categoryId && store.state.categories.some((c) => c.id === params.categoryId)
          ? params.categoryId
          : null;
      const nextHeaders = cleanStringRecord(params.headers);
      const nextUserAgent = String(params.userAgent ?? "").trim();
      const nextRedditJsonMode =
        typeof params.redditJsonMode === "boolean" ? params.redditJsonMode : /reddit\.com/i.test(url);
      const sourceChanged =
        Boolean(existing) &&
        (existing.url !== url ||
          existing.userAgent !== nextUserAgent ||
          Boolean(existing.redditJsonMode) !== nextRedditJsonMode ||
          JSON.stringify(existing.headers || {}) !== JSON.stringify(nextHeaders));

      const record = {
        id: existing?.id || generateId("rss"),
        name,
        description: String(params.description ?? "").trim(),
        url,
        categoryId,
        tags: parseTagsInput(params.tags),
        headers: nextHeaders,
        userAgent: nextUserAgent,
        timeoutMs: Math.min(Math.max(Number(params.timeoutMs) || 15_000, 1_000), 120_000),
        cacheTtlSec: normalizeCacheTtlSec(params.cacheTtlSec, 600),
        redditJsonMode: nextRedditJsonMode,
        enabled: params.enabled !== false,
        detectedFormat: sourceChanged ? "" : existing?.detectedFormat || "",
        detectedTitle: sourceChanged ? "" : existing?.detectedTitle || "",
        lastProbedAt: sourceChanged ? null : existing?.lastProbedAt || null,
        lastProbeError: sourceChanged ? null : existing?.lastProbeError || null,
        lastItemCount: sourceChanged ? 0 : existing?.lastItemCount || 0,
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (existing) {
        const idx = store.state.feeds.findIndex((f) => f.id === existing.id);
        store.state.feeds[idx] = record;
        rssManager.evict(existing.id);
      } else {
        store.state.feeds.push(record);
      }
      await store.saveState();
      return { feed: record, overview: await buildOverview() };
    });
  }

  async function toggleFeed({ id, enabled } = {}) {
    return serialize(async () => {
      const item = (store.state.feeds || []).find((f) => f.id === id);
      if (!item) throw new Error("RSS feed not found");
      item.enabled = enabled !== undefined ? Boolean(enabled) : !item.enabled;
      item.updatedAt = new Date().toISOString();
      if (!item.enabled) rssManager.evict(item.id);
      await store.saveState();
      return { feed: item, overview: await buildOverview() };
    });
  }

  async function deleteFeed({ id } = {}) {
    return serialize(async () => {
      if (!Array.isArray(store.state.feeds)) store.state.feeds = [];
      const before = store.state.feeds.length;
      store.state.feeds = store.state.feeds.filter((f) => f.id !== id);
      if (store.state.feeds.length === before) throw new Error("RSS feed not found");
      rssManager.evict(id);
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  async function probeFeed({ id } = {}) {
    const item = (store.state.feeds || []).find((f) => f.id === id);
    if (!item) throw new Error("RSS feed not found");
    const snapshot = { ...item };
    try {
      const probe = await rssManager.probeFeed(snapshot);
      return await serialize(async () => {
        const live = (store.state.feeds || []).find((f) => f.id === id);
        if (live) {
          live.detectedFormat = probe.format || "";
          live.detectedTitle = probe.title || "";
          live.lastProbedAt = new Date().toISOString();
          live.lastProbeError = null;
          live.lastItemCount = probe.itemCount || 0;
          live.updatedAt = new Date().toISOString();
          await store.saveState();
        }
        return { probe, overview: await buildOverview() };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await serialize(async () => {
        const live = (store.state.feeds || []).find((f) => f.id === id);
        if (live) {
          live.lastProbedAt = new Date().toISOString();
          live.lastProbeError = msg;
          await store.saveState();
        }
      });
      throw new Error(msg);
    }
  }

  async function probeFeedsBatch({ ids = [] } = {}) {
    const feeds = Array.isArray(store.state.feeds) ? store.state.feeds : [];
    const requested =
      Array.isArray(ids) && ids.length > 0
        ? feeds.filter((f) => ids.includes(f.id))
        : feeds.filter((f) => f.enabled !== false);

    const queue = requested.map((f) => ({ ...f }));
    const results = [];
    let passed = 0;
    let failed = 0;
    const concurrency = Math.min(4, Math.max(1, queue.length));

    const worker = async () => {
      while (queue.length > 0) {
        const snapshot = queue.shift();
        if (!snapshot) break;
        try {
          const probe = await rssManager.probeFeed(snapshot);
          await serialize(async () => {
            const live = (store.state.feeds || []).find((f) => f.id === snapshot.id);
            if (live) {
              live.detectedFormat = probe.format || "";
              live.detectedTitle = probe.title || "";
              live.lastProbedAt = new Date().toISOString();
              live.lastProbeError = null;
              live.lastItemCount = probe.itemCount || 0;
              live.updatedAt = new Date().toISOString();
            }
          });
          passed += 1;
          results.push({ id: snapshot.id, name: snapshot.name, ok: true, format: probe.format, itemCount: probe.itemCount });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await serialize(async () => {
            const live = (store.state.feeds || []).find((f) => f.id === snapshot.id);
            if (live) {
              live.lastProbedAt = new Date().toISOString();
              live.lastProbeError = msg;
            }
          });
          failed += 1;
          results.push({ id: snapshot.id, name: snapshot.name, ok: false, error: msg });
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await serialize(() => store.saveState());
    return {
      total: results.length,
      passed,
      failed,
      results,
      overview: await buildOverview(),
    };
  }

  async function importFeedsOpml({ opmlText, categoryId = null } = {}) {
    return serialize(async () => {
      const drafts = parseOpmlXml(opmlText);
      const validCat =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      if (!Array.isArray(store.state.feeds)) store.state.feeds = [];
      const existingUrls = new Set(store.state.feeds.map((f) => String(f.url || "").trim().toLowerCase()));
      const imported = [];
      let skipped = 0;

      for (const draft of drafts) {
        const url = normalizeFeedUrlInput(draft.url, { convertReddit: true });
        const key = url.toLowerCase();
        if (existingUrls.has(key)) {
          skipped += 1;
          continue;
        }
        existingUrls.add(key);
        const nowIso = new Date().toISOString();
        const record = {
          id: generateId("rss"),
          name: draft.name,
          description: draft.description || "",
          url,
          categoryId: validCat,
          tags: parseTagsInput(draft.tags),
          headers: {},
          userAgent: "",
          timeoutMs: 15_000,
          cacheTtlSec: 600,
          redditJsonMode: /reddit\.com/i.test(url),
          enabled: true,
          detectedFormat: "",
          detectedTitle: "",
          lastProbedAt: null,
          lastProbeError: null,
          lastItemCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        store.state.feeds.push(record);
        imported.push(record);
      }

      if (imported.length > 0) {
        await store.saveState();
      }
      return { count: imported.length, skipped, feeds: imported, overview: await buildOverview() };
    });
  }

  function exportFeedsOpml() {
    return {
      opmlText: buildOpmlXml(store.state.feeds || [], store.state.categories || []),
      count: (store.state.feeds || []).length,
    };
  }

  // ---------- Skills Marketplace & Managed Skills CRUD ----------

  function ensureUniqueSkillSlug(rawSlug, excludeId = "") {
    const base = slugify(rawSlug, "skill");
    const used = new Set(
      (store.state.skills || [])
        .filter((s) => s.id !== excludeId)
        .map((s) => String(s.slug || "").toLowerCase()),
    );
    if (!used.has(base)) return base;
    let idx = 2;
    while (idx < 1000) {
      const candidate = `${base}-${idx}`;
      if (!used.has(candidate)) return candidate;
      idx += 1;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  async function searchSkillsMarket({ query = "", sourceId = "all", tag = "", locale = "zh-CN", includeRemote = true } = {}) {
    return skillsManager.searchMarketplace({
      query,
      sourceId,
      tag,
      locale,
      includeRemote,
      sources: getMergedSkillSources(),
      installedSkills: store.state.skills || [],
    });
  }

  async function previewMarketSkill({ item = null, rawInput = "" } = {}) {
    let targetItem = item;
    if (!targetItem && rawInput) {
      const resolved = resolveSkillInput(rawInput);
      if (!resolved) {
        throw new Error("Could not recognize a GitHub repo, skills.sh link, or SKILL.md URL");
      }
      targetItem =
        resolved.kind === "github"
          ? {
              sourceType: "github",
              repo: resolved.repo,
              branch: resolved.branch,
              subpath: resolved.subpath,
              sourceUrl: resolved.sourceUrl,
            }
          : {
              sourceType: "marketplace",
              rawUrl: resolved.url,
              sourceUrl: resolved.sourceUrl,
            };
    }
    if (!targetItem || typeof targetItem !== "object") {
      throw new Error("Skill market item or URL is required");
    }
    const pkg = await skillsManager.fetchSkillPackageFromItem(targetItem, {
      sources: getMergedSkillSources(),
    });
    return {
      preview: {
        ...pkg,
        fileList: Object.entries(pkg.files || {}).map(([p, text]) => ({
          path: p,
          bytes: Buffer.byteLength(String(text ?? ""), "utf8"),
        })),
      },
    };
  }

  async function installMarketSkill({ item = null, rawInput = "", categoryId = null, enabled = true } = {}) {
    const { preview } = await previewMarketSkill({ item, rawInput });
    return serialize(async () => {
      if (!Array.isArray(store.state.skills)) store.state.skills = [];
      const validCatId =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      const existingBySlug = store.state.skills.find(
        (s) => String(s.slug || "").toLowerCase() === String(preview.slug || "").toLowerCase(),
      );
      const id = existingBySlug?.id || generateId("skl");
      const slug = existingBySlug ? existingBySlug.slug : ensureUniqueSkillSlug(preview.slug || preview.name);
      const savedMeta = await skillsManager.saveSkillPackage(id, {
        skillMd: preview.skillMd,
        files: preview.files || {},
      });
      const nowIso = new Date().toISOString();
      const record = {
        id,
        slug,
        name: String(preview.name || slug).trim(),
        description: String(preview.description || "").trim(),
        categoryId: existingBySlug ? existingBySlug.categoryId : validCatId,
        tags: parseTagsInput(preview.tags),
        triggers: parseTagsInput(preview.triggers),
        version: String(preview.version || "").trim(),
        author: String(preview.author || "").trim(),
        sourceType: preview.sourceType || "marketplace",
        sourceId: String(preview.sourceId || "").trim(),
        sourceUrl: String(preview.sourceUrl || "").trim(),
        sourceRef: String(preview.sourceRef || "").trim(),
        sourceSubpath: String(preview.sourceSubpath || "").trim(),
        enabled: existingBySlug ? existingBySlug.enabled !== false : enabled !== false,
        hasFiles: savedMeta.hasFiles,
        fileCount: savedMeta.fileCount,
        contentChars: savedMeta.contentChars,
        installedAt: existingBySlug?.installedAt || nowIso,
        updatedAt: nowIso,
        lastSyncedAt: nowIso,
      };
      if (existingBySlug) {
        const idx = store.state.skills.findIndex((s) => s.id === existingBySlug.id);
        store.state.skills[idx] = record;
      } else {
        store.state.skills.push(record);
      }
      await store.saveState();
      return { skill: record, updatedExisting: Boolean(existingBySlug), overview: await buildOverview() };
    });
  }

  async function saveSkill(params = {}) {
    return serialize(async () => {
      if (!Array.isArray(store.state.skills)) store.state.skills = [];
      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
      const existing = id ? store.state.skills.find((s) => s.id === id) : null;
      const rawContent = typeof params.content === "string" ? params.content : "";
      const parsed = rawContent ? parseSkillMarkdown(rawContent, params.name || existing?.name) : null;

      const name = String(params.name ?? "").trim() || parsed?.name || existing?.name || "";
      if (!name) throw new Error("Skill name is required");
      const description =
        params.description !== undefined
          ? String(params.description ?? "").trim()
          : parsed?.description || existing?.description || "";
      const tags =
        params.tags !== undefined
          ? parseTagsInput(params.tags)
          : parsed?.tags?.length
            ? parsed.tags
            : existing?.tags || [];
      const triggers =
        params.triggers !== undefined
          ? parseTagsInput(params.triggers)
          : parsed?.triggers?.length
            ? parsed.triggers
            : existing?.triggers || [];
      const version =
        params.version !== undefined
          ? String(params.version ?? "").trim()
          : parsed?.version || existing?.version || "";
      const author =
        params.author !== undefined
          ? String(params.author ?? "").trim()
          : parsed?.author || existing?.author || "";

      const categoryId =
        params.categoryId && store.state.categories.some((c) => c.id === params.categoryId)
          ? params.categoryId
          : params.categoryId === null
            ? null
            : existing?.categoryId || null;

      const skillId = existing?.id || generateId("skl");
      const slug = ensureUniqueSkillSlug(params.slug || existing?.slug || name, skillId);

      let skillMd = rawContent;
      if (!skillMd && existing) {
        const prevDoc = await skillsManager.readSkillDocument(existing.id).catch(() => null);
        skillMd = prevDoc?.raw || "";
      }
      skillMd = buildSkillMarkdown({
        name,
        description,
        version,
        author,
        tags,
        triggers,
        rawContent: skillMd,
      });

      const savedMeta = await skillsManager.saveSkillPackage(skillId, {
        skillMd,
        files: params.files && typeof params.files === "object" ? params.files : null,
      });

      const nowIso = new Date().toISOString();
      const record = {
        id: skillId,
        slug,
        name,
        description,
        categoryId,
        tags,
        triggers,
        version,
        author,
        sourceType: existing?.sourceType || "custom",
        sourceId: existing?.sourceId || "custom",
        sourceUrl: existing?.sourceUrl || "",
        sourceRef: existing?.sourceRef || "",
        sourceSubpath: existing?.sourceSubpath || "",
        enabled: params.enabled !== undefined ? params.enabled !== false : existing ? existing.enabled !== false : true,
        hasFiles: savedMeta.hasFiles,
        fileCount: savedMeta.fileCount,
        contentChars: savedMeta.contentChars,
        installedAt: existing?.installedAt || nowIso,
        updatedAt: nowIso,
        lastSyncedAt: existing?.lastSyncedAt || null,
      };
      if (existing) {
        const idx = store.state.skills.findIndex((s) => s.id === existing.id);
        store.state.skills[idx] = record;
      } else {
        store.state.skills.push(record);
      }
      await store.saveState();
      return { skill: record, overview: await buildOverview() };
    });
  }

  async function getSkillDetail({ id } = {}) {
    const skill = (store.state.skills || []).find((s) => s.id === id || s.slug === id);
    if (!skill) throw new Error("Skill not found");
    const doc = await skillsManager.readSkillDocument(skill.id);
    return {
      skill,
      content: doc.raw,
      parsed: doc.parsed,
      files: doc.files,
      promptName: `skill_${sanitizeToolName(skill.slug || skill.id, "skill")}`,
    };
  }

  async function readSkillFileContent({ id, path: relPath, maxChars } = {}) {
    const skill = (store.state.skills || []).find((s) => s.id === id || s.slug === id);
    if (!skill) throw new Error("Skill not found");
    const file = await skillsManager.readSkillFile(skill.id, relPath, { maxChars });
    return { skillId: skill.id, ...file };
  }

  async function saveSkillFile({ id, path: relPath, content } = {}) {
    return serialize(async () => {
      const skill = (store.state.skills || []).find((s) => s.id === id);
      if (!skill) throw new Error("Skill not found");
      const files = await skillsManager.saveSingleSkillFile(skill.id, relPath, content);
      skill.fileCount = files.length;
      skill.hasFiles = files.length > 0;
      skill.updatedAt = new Date().toISOString();
      await store.saveState();
      return { files, overview: await buildOverview() };
    });
  }

  async function deleteSkillFile({ id, path: relPath } = {}) {
    return serialize(async () => {
      const skill = (store.state.skills || []).find((s) => s.id === id);
      if (!skill) throw new Error("Skill not found");
      const files = await skillsManager.deleteSingleSkillFile(skill.id, relPath);
      skill.fileCount = files.length;
      skill.hasFiles = files.length > 0;
      skill.updatedAt = new Date().toISOString();
      await store.saveState();
      return { files, overview: await buildOverview() };
    });
  }

  async function toggleSkill({ id, enabled } = {}) {
    return serialize(async () => {
      const skill = (store.state.skills || []).find((s) => s.id === id);
      if (!skill) throw new Error("Skill not found");
      skill.enabled = typeof enabled === "boolean" ? enabled : skill.enabled === false;
      skill.updatedAt = new Date().toISOString();
      await store.saveState();
      return { skill, overview: await buildOverview() };
    });
  }

  async function deleteSkill({ id } = {}) {
    return serialize(async () => {
      const before = (store.state.skills || []).length;
      store.state.skills = (store.state.skills || []).filter((s) => s.id !== id);
      if (store.state.skills.length === before) throw new Error("Skill not found");
      await skillsManager.deleteSkillDir(id);
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  async function syncSkill({ id } = {}) {
    const skill = (store.state.skills || []).find((s) => s.id === id);
    if (!skill) throw new Error("Skill not found");
    if (skill.sourceType === "preset") {
      return installMarketSkill({ item: { presetId: `preset:${skill.slug}`, slug: skill.slug }, categoryId: skill.categoryId });
    }
    if (skill.sourceType === "local" && skill.sourceUrl) {
      const loaded = await skillsManager.readLocalSkillDirForImport(skill.sourceUrl);
      return serialize(async () => {
        const target = (store.state.skills || []).find((s) => s.id === id);
        if (!target) throw new Error("Skill not found");
        const savedMeta = await skillsManager.saveSkillPackage(target.id, {
          skillMd: loaded.rawMd,
          files: loaded.files,
        });
        const nowIso = new Date().toISOString();
        target.name = loaded.parsed.name || target.name;
        target.description = loaded.parsed.description || target.description;
        target.tags = loaded.parsed.tags.length > 0 ? loaded.parsed.tags : target.tags;
        target.triggers = loaded.parsed.triggers.length > 0 ? loaded.parsed.triggers : target.triggers;
        target.fileCount = savedMeta.fileCount;
        target.hasFiles = savedMeta.hasFiles;
        target.contentChars = savedMeta.contentChars;
        target.updatedAt = nowIso;
        target.lastSyncedAt = nowIso;
        await store.saveState();
        return { skill: target, overview: await buildOverview() };
      });
    }
    if (!skill.sourceUrl || !/^https?:\/\//i.test(skill.sourceUrl)) {
      throw new Error("This custom skill has no upstream URL to sync from");
    }
    return installMarketSkill({ rawInput: skill.sourceUrl, categoryId: skill.categoryId });
  }

  async function scanLocalSkills() {
    const scan = await skillsManager.scanLocalSkills(store.state.skills || []);
    return { scan };
  }

  async function importLocalSkills({ candidateKeys = [], categoryId = null } = {}) {
    const scan = await skillsManager.scanLocalSkills(store.state.skills || []);
    const selectedSet = new Set(Array.isArray(candidateKeys) ? candidateKeys.map(String) : []);
    const toImport =
      selectedSet.size > 0
        ? scan.candidates.filter((c) => selectedSet.has(c.candidateKey))
        : scan.candidates.filter((c) => !c.alreadyInGateway);

    return serialize(async () => {
      if (!Array.isArray(store.state.skills)) store.state.skills = [];
      const validCatId =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      const imported = [];
      let skipped = 0;
      const nowIso = new Date().toISOString();

      for (const cand of toImport) {
        if (store.state.skills.some((s) => String(s.slug || "").toLowerCase() === cand.slug.toLowerCase())) {
          skipped += 1;
          continue;
        }
        const loaded = await skillsManager.readLocalSkillDirForImport(cand.localPath);
        const id = generateId("skl");
        const slug = ensureUniqueSkillSlug(cand.slug || cand.name);
        const savedMeta = await skillsManager.saveSkillPackage(id, {
          skillMd: loaded.rawMd,
          files: loaded.files,
        });
        const record = {
          id,
          slug,
          name: loaded.parsed.name || cand.name,
          description: loaded.parsed.description || cand.description || "",
          categoryId: validCatId,
          tags: parseTagsInput(loaded.parsed.tags || cand.tags),
          triggers: parseTagsInput(loaded.parsed.triggers || cand.triggers),
          version: loaded.parsed.version || "",
          author: loaded.parsed.author || cand.clients.join(", "),
          sourceType: "local",
          sourceId: cand.clients[0] || "local",
          sourceUrl: loaded.localPath,
          sourceRef: "",
          sourceSubpath: "",
          enabled: true,
          hasFiles: savedMeta.hasFiles,
          fileCount: savedMeta.fileCount,
          contentChars: savedMeta.contentChars,
          installedAt: nowIso,
          updatedAt: nowIso,
          lastSyncedAt: nowIso,
        };
        store.state.skills.push(record);
        imported.push(record);
      }

      if (imported.length > 0) {
        await store.saveState();
      }
      return { count: imported.length, skipped, skills: imported, overview: await buildOverview() };
    });
  }

  async function saveSkillSource(params = {}) {
    return serialize(async () => {
      if (!Array.isArray(store.state.skillSources)) store.state.skillSources = [];
      const type = ["github", "json-index"].includes(params.type) ? params.type : "github";
      const name = String(params.name ?? "").trim();
      const repo = type === "github" ? String(params.repo ?? "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "") : "";
      const url = type === "json-index" ? String(params.url ?? "").trim() : "";
      if (type === "github" && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        throw new Error("GitHub source requires owner/repo format");
      }
      if (type === "json-index" && !/^https?:\/\//i.test(url)) {
        throw new Error("JSON index source requires a valid http(s) URL");
      }
      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : generateId("sksrc");
      const existingIdx = store.state.skillSources.findIndex((s) => s.id === id);
      const record = {
        id,
        name: name || (type === "github" ? repo : new URL(url).hostname),
        type,
        repo,
        branch: type === "github" ? String(params.branch || "main").trim() || "main" : "",
        subpath: type === "github" ? String(params.subpath || "").trim().replace(/^\/+|\/+$/g, "") : "",
        url,
        headers: cleanStringRecord(params.headers),
        description: String(params.description || "").trim(),
        enabled: params.enabled !== false,
        builtin: false,
      };
      if (existingIdx >= 0) {
        store.state.skillSources[existingIdx] = record;
      } else {
        store.state.skillSources.push(record);
      }
      skillsManager.clearCache();
      await store.saveState();
      return { source: record, overview: await buildOverview() };
    });
  }

  async function toggleSkillSource({ id, enabled } = {}) {
    return serialize(async () => {
      if (!Array.isArray(store.state.skillSources)) store.state.skillSources = [];
      const merged = getMergedSkillSources();
      const target = merged.find((s) => s.id === id);
      if (!target) throw new Error("Skill source not found");
      const nextEnabled = typeof enabled === "boolean" ? enabled : target.enabled === false;
      const idx = store.state.skillSources.findIndex((s) => s.id === id);
      if (idx >= 0) {
        store.state.skillSources[idx].enabled = nextEnabled;
      } else {
        store.state.skillSources.push({ id, enabled: nextEnabled });
      }
      skillsManager.clearCache();
      await store.saveState();
      return { id, enabled: nextEnabled, overview: await buildOverview() };
    });
  }

  async function deleteSkillSource({ id } = {}) {
    return serialize(async () => {
      if (DEFAULT_SKILL_SOURCES.some((d) => d.id === id)) {
        throw new Error("Built-in marketplace sources cannot be deleted; disable them instead");
      }
      const before = (store.state.skillSources || []).length;
      store.state.skillSources = (store.state.skillSources || []).filter((s) => s.id !== id);
      if (store.state.skillSources.length === before) throw new Error("Skill source not found");
      skillsManager.clearCache();
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  // ---------- Per-Tool Override CRUD ----------
  async function saveToolOverride(params = {}) {
    return serialize(async () => {
      const toolId = String(params.toolId ?? "").trim();
      if (!toolId) throw new Error("toolId is required");
      if (
        FORBIDDEN_OBJ_KEYS.has(toolId) ||
        !(
          toolId.startsWith("mcp:") ||
          toolId.startsWith("api:") ||
          toolId.startsWith("cli:") ||
          toolId.startsWith("rss:builtin:") ||
          toolId.startsWith("skills:builtin:")
        )
      ) {
        throw new Error(`Invalid toolId: ${toolId}`);
      }
      if (params.reset === true) {
        delete store.state.toolOverrides[toolId];
      } else {
        const next = {
          ...(store.state.toolOverrides[toolId] || {}),
        };
        if (params.enabled !== undefined) next.enabled = Boolean(params.enabled);
        if (params.alias !== undefined) {
          const clean = String(params.alias).trim();
          if (clean) next.alias = sanitizeToolName(clean);
          else delete next.alias;
        }
        if (params.description !== undefined) {
          const clean = String(params.description).trim();
          if (clean) next.description = clean;
          else delete next.description;
        }
        if (params.categoryId !== undefined) {
          if (params.categoryId === "__inherit__") {
            delete next.categoryId;
          } else if (params.categoryId === null || params.categoryId === "") {
            next.categoryId = null;
          } else if (store.state.categories.some((c) => c.id === params.categoryId)) {
            next.categoryId = params.categoryId;
          }
        }
        store.state.toolOverrides[toolId] = next;
      }
      await store.saveState();
      return { overview: await buildOverview() };
    });
  }

  async function enableAllUpstreamTools({ upstreamId } = {}) {
    return serialize(async () => {
      const id = String(upstreamId ?? "").trim();
      if (!id) throw new Error("upstreamId is required");
      const prefix = `mcp:${id}:`;
      for (const [key, ov] of Object.entries(store.state.toolOverrides)) {
        if (!key.startsWith(prefix) || !ov) continue;
        if (ov.enabled === false) {
          delete ov.enabled;
          if (Object.keys(ov).length === 0) {
            delete store.state.toolOverrides[key];
          }
        }
      }
      await store.saveState();
      return { overview: await buildOverview() };
    });
  }

  async function searchRegistry({ query = "", limit = 18, includeRemote = true } = {}) {
    return await searchMcpCatalog(query, {
      limit: Number.isFinite(Number(limit)) ? Number(limit) : 18,
      includeRemote: includeRemote !== false,
      fetchImpl: proxyAwareFetch,
    });
  }

  // ---------- Playground Test Execution ----------
  async function testTool({ toolId, arguments: args = {} } = {}) {
    const catalog = buildCatalogSnapshot(store.state);
    const tool = catalog.tools.find((t) => t.toolId === toolId || t.exposedName === toolId);
    if (!tool) throw new Error(`Tool not found: ${toolId}`);
    if (store.state.gateway?.readOnlyMode && !isToolAllowedInReadOnlyMode(tool)) {
      const errMsg = `Blocked by gateway read-only safety mode: "${tool.exposedName}" is not marked readOnlyHint=true.`;
      await store.appendLog({
        scope: "playground",
        toolId: tool.toolId,
        toolName: tool.exposedName,
        sourceType: tool.sourceType,
        sourceName: tool.sourceName,
        categorySlug: tool.categorySlug,
        argsPreview: safeArgsPreview(args),
        ok: false,
        durationMs: 0,
        savedChars: 0,
        error: errMsg,
      });
      throw new Error(errMsg);
    }
    const startedAt = Date.now();
    try {
      const rawResult = await executeCatalogTool(tool, args);
      const { result, savedChars } = compressToolResult(rawResult, store.state.gateway?.maxToolOutputChars || 0);
      const durationMs = Date.now() - startedAt;
      await store.appendLog({
        scope: "playground",
        toolId: tool.toolId,
        toolName: tool.exposedName,
        sourceType: tool.sourceType,
        sourceName: tool.sourceName,
        categorySlug: tool.categorySlug,
        argsPreview: safeArgsPreview(args),
        ok: !result?.isError,
        durationMs,
        savedChars,
        error: result?.isError ? String(result?.content?.[0]?.text || "").slice(0, 200) : null,
      });
      return { durationMs, savedChars, result, logs: store.logs, observability: computeObservabilityStats() };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? err.message : String(err);
      await store.appendLog({
        scope: "playground",
        toolId: tool.toolId,
        toolName: tool.exposedName,
        sourceType: tool.sourceType,
        sourceName: tool.sourceName,
        categorySlug: tool.categorySlug,
        argsPreview: safeArgsPreview(args),
        ok: false,
        durationMs,
        savedChars: 0,
        error: errMsg.slice(0, 300),
      });
      throw new Error(errMsg);
    }
  }

  // ---------- Gateway Settings & Control ----------
  async function updateGatewayConfig(params = {}) {
    return serialize(async () => {
      const gw = store.state.gateway;
      let needsRestart = false;

      if (typeof params.enabled === "boolean" && params.enabled !== gw.enabled) {
        gw.enabled = params.enabled;
        needsRestart = true;
      }
      if (typeof params.host === "string" && params.host.trim() && params.host.trim() !== gw.host) {
        gw.host = params.host.trim();
        needsRestart = true;
      }
      if (params.port !== undefined) {
        const port = Number(params.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error("Port must be an integer between 1 and 65535");
        }
        if (port !== gw.port) {
          gw.port = port;
          needsRestart = true;
        }
      }
      if (typeof params.serverName === "string" && params.serverName.trim()) {
        gw.serverName = sanitizeToolName(params.serverName.trim(), "mcp-gateway");
      }
      if (params.rootMode === "progressive" || params.rootMode === "direct") {
        gw.rootMode = params.rootMode;
      }
      if (typeof params.authEnabled === "boolean") {
        gw.authEnabled = params.authEnabled;
      }
      if (typeof params.readOnlyMode === "boolean") {
        gw.readOnlyMode = params.readOnlyMode;
      }
      if (typeof params.followHostProxy === "boolean") {
        gw.followHostProxy = params.followHostProxy;
      }
      if (params.maxToolOutputChars !== undefined) {
        const num = Number(params.maxToolOutputChars);
        if (!Number.isFinite(num) || num < 0) {
          throw new Error("maxToolOutputChars must be 0 or an integer between 2000 and 200000");
        }
        gw.maxToolOutputChars = num === 0 ? 0 : Math.min(Math.max(Math.round(num), 2000), 200_000);
      }
      if (params.stdioIdleTimeoutSec !== undefined) {
        const num = Number(params.stdioIdleTimeoutSec);
        if (!Number.isFinite(num) || num < 0) {
          throw new Error("stdioIdleTimeoutSec must be 0 or an integer between 30 and 86400");
        }
        gw.stdioIdleTimeoutSec = num === 0 ? 0 : Math.min(Math.max(Math.round(num), 30), 86_400);
        mcpManager.setStdioIdleTimeoutSec(gw.stdioIdleTimeoutSec);
      }
      if (params.rotateToken === true) {
        gw.token = generateGatewayToken();
      } else if (typeof params.token === "string" && params.token.trim()) {
        gw.token = params.token.trim();
      }

      await store.saveState();
      if (needsRestart || params.restart === true) {
        await gatewayServer.start();
      }
      return { overview: await buildOverview() };
    });
  }

  async function setStorageLocation({ customStorageDir = "", migrate = true } = {}) {
    return serialize(async () => {
      const storage = await store.setCustomStorageDir(customStorageDir, { migrate: Boolean(migrate) });
      await oauthManager.load();
      await gatewayServer.start();
      return { storage, overview: await buildOverview() };
    });
  }

  // ---------- Smart Quick Import (Local Doc Extractor + Zero-Config CodexHost Session) ----------
  async function getCodexHostSessionInfo({ forceRefresh = true } = {}) {
    return await smartSessionManager.getInfo({ forceRefresh: Boolean(forceRefresh) });
  }

  async function startSmartImportSession({ inputText = "", docUrl = "", harnessId = "" } = {}) {
    return await smartSessionManager.start({ inputText, docUrl, harnessId });
  }

  async function pollSmartImportSession({ jobId } = {}) {
    return await smartSessionManager.poll({ jobId });
  }

  async function cancelSmartImportSession({ jobId } = {}) {
    return await smartSessionManager.cancel({ jobId });
  }

  async function smartImportAnalyze({ inputText = "", docUrl = "", useSession = false, harnessId = "" } = {}) {
    if (useSession) {
      return await smartSessionManager.analyzeAndWait({ inputText, docUrl, harnessId });
    }

    let rawText = String(inputText ?? "").trim();
    let resolvedUrl = String(docUrl ?? "").trim();

    if (!rawText && resolvedUrl) {
      try {
        const fetched = await fetchDocumentContent(resolvedUrl, { fetchImpl: proxyAwareFetch });
        rawText = fetched.text;
        resolvedUrl = fetched.resolvedUrl;
      } catch (err) {
        const directFallback = extractFromDocumentLocal(resolvedUrl, resolvedUrl);
        if ((directFallback.feeds || []).length > 0) {
          return { ...directFallback, resolvedUrl };
        }
        throw err;
      }
    } else if (/^https?:\/\/\S+$/i.test(rawText) && !rawText.includes("\n")) {
      const directCheck = extractFromDocumentLocal(rawText, rawText);
      if ((directCheck.feeds || []).length > 0) {
        return { ...directCheck, resolvedUrl: rawText };
      }
      const fetched = await fetchDocumentContent(rawText, { fetchImpl: proxyAwareFetch });
      rawText = fetched.text;
      resolvedUrl = fetched.resolvedUrl;
    }

    if (!rawText) {
      throw new Error("Please paste a documentation URL or documentation text");
    }

    const res = extractFromDocumentLocal(rawText, resolvedUrl);
    return { ...res, resolvedUrl };
  }

  async function smartImportCommit({ upstreams = [], apis = [], feeds = [], categoryId = null } = {}) {
    return serialize(async () => {
      const validCat =
        categoryId && store.state.categories.some((c) => c.id === categoryId) ? categoryId : null;
      let addedUpstreams = 0;
      let addedApis = 0;
      let addedFeeds = 0;

      for (const u of Array.isArray(upstreams) ? upstreams : []) {
        if (!u || !u.name) continue;
        const transport = ["stdio", "http", "sse"].includes(u.transport) ? u.transport : "http";
        if (transport === "stdio" && !String(u.command || "").trim()) continue;
        if (transport !== "stdio" && !/^https?:\/\//i.test(String(u.url || "").trim())) continue;
        store.state.upstreams.push({
          id: generateId("mcp"),
          name: String(u.name).trim(),
          description: String(u.description || "").trim(),
          categoryId: validCat,
          transport,
          command: transport === "stdio" ? String(u.command).trim() : "",
          args: transport === "stdio" && Array.isArray(u.args) ? u.args.map(String) : [],
          cwd: transport === "stdio" ? String(u.cwd || "").trim() : "",
          env: transport === "stdio" ? cleanStringRecord(u.env) : {},
          url: transport !== "stdio" ? String(u.url).trim() : "",
          headers: transport !== "stdio" ? cleanStringRecord(u.headers) : {},
          timeoutMs: 20_000,
          enabled: true,
          discoveredTools: [],
          lastProbedAt: null,
          lastProbeError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        addedUpstreams += 1;
      }

      for (const a of Array.isArray(apis) ? apis : []) {
        if (!a || !a.name || !/^https?:\/\//i.test(String(a.url || "").trim())) continue;
        const method = HTTP_METHODS.includes(String(a.method || "GET").toUpperCase())
          ? String(a.method || "GET").toUpperCase()
          : "GET";
        const rawAuth = a.auth && typeof a.auth === "object" ? a.auth : { type: "none" };
        const authType = AUTH_TYPES.includes(rawAuth.type) ? rawAuth.type : "none";
        store.state.apis.push({
          id: generateId("api"),
          name: sanitizeToolName(a.name, "custom_api"),
          description: String(a.description || `${method} ${a.url}`).trim(),
          categoryId: validCat,
          method,
          url: String(a.url).trim(),
          headers: cleanStringRecord(a.headers),
          auth: {
            type: authType,
            ...(rawAuth.token ? { token: String(rawAuth.token).trim() } : {}),
            ...(rawAuth.headerName ? { headerName: String(rawAuth.headerName).trim() } : {}),
            ...(rawAuth.username ? { username: String(rawAuth.username) } : {}),
            ...(rawAuth.password ? { password: String(rawAuth.password) } : {}),
          },
          queryParams: Array.isArray(a.queryParams) ? a.queryParams.map(String) : [],
          bodyTemplate: String(a.bodyTemplate || ""),
          inputSchema: ensureObjectSchema(a.inputSchema),
          timeoutMs: 25_000,
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        addedApis += 1;
      }

      if (!Array.isArray(store.state.feeds)) store.state.feeds = [];
      const existingFeedUrls = new Set(store.state.feeds.map((f) => String(f.url || "").trim().toLowerCase()));
      for (const f of Array.isArray(feeds) ? feeds : []) {
        if (!f || !/^https?:\/\//i.test(String(f.url || "").trim())) continue;
        const normalizedUrl = normalizeFeedUrlInput(String(f.url).trim(), { convertReddit: true });
        if (existingFeedUrls.has(normalizedUrl.toLowerCase())) continue;
        existingFeedUrls.add(normalizedUrl.toLowerCase());
        const nowIso = new Date().toISOString();
        let fallbackName = "RSS Feed";
        try {
          fallbackName = new URL(normalizedUrl).hostname.replace(/^www\./, "");
        } catch {
          // Ignore
        }
        store.state.feeds.push({
          id: generateId("rss"),
          name: String(f.name || "").trim() || fallbackName,
          description: String(f.description || "").trim(),
          url: normalizedUrl,
          categoryId: validCat,
          tags: parseTagsInput(f.tags),
          headers: cleanStringRecord(f.headers),
          userAgent: String(f.userAgent || "").trim(),
          timeoutMs: 15_000,
          cacheTtlSec: 600,
          redditJsonMode: typeof f.redditJsonMode === "boolean" ? f.redditJsonMode : /reddit\.com/i.test(normalizedUrl),
          enabled: true,
          detectedFormat: "",
          detectedTitle: "",
          lastProbedAt: null,
          lastProbeError: null,
          lastItemCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        addedFeeds += 1;
      }

      await store.saveState();
      return {
        addedUpstreams,
        addedApis,
        addedFeeds,
        count: addedUpstreams + addedApis + addedFeeds,
        overview: await buildOverview(),
      };
    });
  }

  // ---------- OAuth 2.1 Real-Time Browser Authorization ----------
  async function oauthStart({ upstreamId, clientId = "", clientSecret = "", scope = "", callbackPort = 0 } = {}) {
    const upstream = store.state.upstreams.find((u) => u.id === upstreamId);
    if (!upstream) throw new Error("Upstream MCP not found");
    if (upstream.transport === "stdio") {
      throw new Error("OAuth browser authorization is only for HTTP/SSE MCP servers");
    }
    return await oauthManager.startLogin({ upstream, clientId, clientSecret, scope, callbackPort });
  }

  function oauthStatus({ sessionId } = {}) {
    return oauthManager.getLoginStatus(sessionId);
  }

  function oauthCancel({ sessionId } = {}) {
    oauthManager.cancelLogin(sessionId);
    return { cancelled: true };
  }

  async function oauthRefresh({ upstreamId } = {}) {
    const token = await oauthManager.refreshToken(upstreamId);
    if (!token) throw new Error("Unable to refresh OAuth token; please sign in again");
    mcpManager.evict(upstreamId);
    return { refreshed: true, overview: await buildOverview() };
  }

  async function oauthLogout({ upstreamId } = {}) {
    await oauthManager.deleteForUpstream(upstreamId);
    mcpManager.evict(upstreamId);
    return { loggedOut: true, overview: await buildOverview() };
  }

  // ---------- One-Click Snippets & AI Client Targets CRUD ----------
  function getSnippets({ categorySlug = null, upstreamId = null } = {}) {
    const catalog = buildCatalogSnapshot(store.state);
    const up = upstreamId
      ? store.state.upstreams.find(
          (u) => u.id === upstreamId || slugify(u.name, u.id) === String(upstreamId).trim().toLowerCase(),
        ) ?? null
      : null;
    const cat = !up && categorySlug
      ? catalog.categoryStats.find((c) => c.slug === categorySlug) ?? null
      : null;
    const upSlug = up ? slugify(up.name, up.id) : null;
    return buildClientSnippets({
      endpointUrl: gatewayServer.getEndpointUrl(cat ? cat.slug : null, upSlug),
      token: store.state.gateway.token,
      authEnabled: store.state.gateway.authEnabled,
      serverName: store.state.gateway.serverName,
      category: cat,
      upstream: up,
      rootMode: store.state.gateway.rootMode,
      categories: catalog.categoryStats,
      enabledToolCount: catalog.enabledTools.length,
    });
  }

  async function saveCustomTarget(params = {}) {
    return serialize(async () => {
      const name = String(params.name ?? "").trim();
      const targetPath = String(params.path ?? "").trim();
      const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";

      // Allow updating or resetting path/meta of a builtin target too
      const isBuiltin = listAllTargets(store.state, { home, platform }).some((t) => t.id === id && t.builtin);
      if (isBuiltin) {
        if (targetPath) {
          store.state.targetPathOverrides[id] = targetPath;
        } else {
          delete store.state.targetPathOverrides[id];
        }
        if (params.serverName || params.categorySlug !== undefined) {
          store.state.targetSyncMeta[id] = {
            ...(store.state.targetSyncMeta[id] || {}),
            ...(params.serverName ? { serverName: sanitizeToolName(params.serverName) } : {}),
            ...(params.categorySlug !== undefined ? { categorySlug: params.categorySlug || null } : {}),
          };
        }
        await store.saveState();
        return { overview: await buildOverview() };
      }

      if (!name || !targetPath) throw new Error("Target name and file path are required");
      const format = ALLOWED_TARGET_FORMATS.includes(params.format) ? params.format : "json-mcp-servers";

      const existing = id ? store.state.customTargets.find((t) => t.id === id) : null;
      const record = {
        id: existing?.id || generateId("tgt"),
        name,
        path: targetPath,
        format,
        serverName: sanitizeToolName(params.serverName || store.state.gateway.serverName, "mcp-gateway"),
        categorySlug: params.categorySlug || null,
      };
      if (existing) {
        const idx = store.state.customTargets.findIndex((t) => t.id === existing.id);
        store.state.customTargets[idx] = record;
      } else {
        store.state.customTargets.push(record);
      }
      await store.saveState();
      return { target: record, overview: await buildOverview() };
    });
  }

  async function setTargetPath({ targetId, path: nextPath = "" } = {}) {
    return serialize(async () => {
      const id = String(targetId ?? "").trim();
      if (!id) throw new Error("targetId is required");
      const targets = listAllTargets(store.state, { home, platform });
      const target = targets.find((t) => t.id === id);
      if (!target) throw new Error(`AI target not found: ${id}`);
      const trimmed = String(nextPath ?? "").trim();
      if (target.builtin) {
        if (trimmed) {
          store.state.targetPathOverrides[id] = trimmed;
        } else {
          delete store.state.targetPathOverrides[id];
        }
      } else {
        if (!trimmed) throw new Error("Custom target file path cannot be empty");
        const existing = store.state.customTargets.find((t) => t.id === id);
        if (existing) existing.path = trimmed;
      }
      await store.saveState();
      return { overview: await buildOverview() };
    });
  }

  async function readTargetRaw({ targetId } = {}) {
    const targets = listAllTargets(store.state, { home, platform });
    const target = targets.find((t) => t.id === targetId);
    if (!target) throw new Error(`AI target not found: ${targetId}`);
    return await readTargetRawConfig(target);
  }

  async function deleteCustomTarget({ id } = {}) {
    return serialize(async () => {
      const before = store.state.customTargets.length;
      store.state.customTargets = store.state.customTargets.filter((t) => t.id !== id);
      if (store.state.customTargets.length === before) {
        // For builtin targets, reset path override instead of deleting
        if (store.state.targetPathOverrides[id]) {
          delete store.state.targetPathOverrides[id];
          await store.saveState();
          return { overview: await buildOverview() };
        }
        throw new Error("Custom target not found");
      }
      delete store.state.targetSyncMeta[id];
      await store.saveState();
      return { deletedId: id, overview: await buildOverview() };
    });
  }

  async function syncTarget({ targetId, serverName, categorySlug = null, remove = false } = {}) {
    return serialize(async () => {
      const targets = listAllTargets(store.state, { home, platform });
      const target = targets.find((t) => t.id === targetId);
      if (!target) throw new Error(`AI target not found: ${targetId}`);

      const cat = categorySlug
        ? store.state.categories.find((c) => c.slug === categorySlug) ?? null
        : null;
      const effectiveServerName = sanitizeToolName(
        serverName ||
          (cat ? `${store.state.gateway.serverName}-${cat.slug}` : target.serverName || store.state.gateway.serverName),
        "mcp-gateway",
      );
      const endpointUrl = gatewayServer.getEndpointUrl(cat ? cat.slug : null);
      const authHeader =
        store.state.gateway.authEnabled && store.state.gateway.token
          ? `Bearer ${store.state.gateway.token}`
          : null;

      const result = await syncGatewayToTarget({
        target,
        endpointUrl,
        authHeader,
        serverName: effectiveServerName,
        remove: Boolean(remove),
        store,
      });

      store.state.targetSyncMeta[targetId] = {
        serverName: effectiveServerName,
        categorySlug: cat ? cat.slug : null,
        lastSyncedAt: new Date().toISOString(),
      };
      await store.saveState();
      return { result, overview: await buildOverview() };
    });
  }

  async function syncProjectDir({
    projectDir = "",
    formats = [],
    serverName = "",
    categorySlug = null,
    upstreamId = null,
    remove = false,
  } = {}) {
    return serialize(async () => {
      const up = upstreamId
        ? store.state.upstreams.find(
            (u) => u.id === upstreamId || slugify(u.name, u.id) === String(upstreamId).trim().toLowerCase(),
          ) ?? null
        : null;
      const cat = !up && categorySlug
        ? store.state.categories.find((c) => c.slug === categorySlug) ?? null
        : null;
      const upSlug = up ? slugify(up.name, up.id) : null;
      const effectiveServerName = sanitizeToolName(
        serverName ||
          (upSlug
            ? `${store.state.gateway.serverName}-${upSlug}`
            : cat
              ? `${store.state.gateway.serverName}-${cat.slug}`
              : store.state.gateway.serverName),
        "mcp-gateway",
      );
      const endpointUrl = gatewayServer.getEndpointUrl(cat ? cat.slug : null, upSlug);
      const authHeader =
        store.state.gateway.authEnabled && store.state.gateway.token
          ? `Bearer ${store.state.gateway.token}`
          : null;
      const result = await syncGatewayToProjectDir({
        projectDir,
        formats,
        endpointUrl,
        authHeader,
        serverName: effectiveServerName,
        remove: Boolean(remove),
        store,
        home,
      });
      return { result, overview: await buildOverview() };
    });
  }

  async function previewBackup({ backupId } = {}) {
    const MAX_BYTES = 256 * 1024;
    const doc = await store.readBackup(backupId);
    const buf = Buffer.from(doc.content, "utf8");
    const truncated = buf.byteLength > MAX_BYTES;
    return {
      backupId: doc.id,
      targetId: doc.targetId,
      targetName: doc.targetName || doc.targetId,
      targetPath: doc.targetPath,
      createdAt: doc.createdAt,
      bytes: doc.bytes ?? buf.byteLength,
      truncated,
      rawText: (truncated ? buf.subarray(0, MAX_BYTES) : buf).toString("utf8"),
    };
  }

  async function restoreBackup({ backupId } = {}) {
    return serialize(async () => {
      const doc = await store.readBackup(backupId);
      await atomicWriteText(doc.targetPath, doc.content, 0o600);
      return { restoredPath: doc.targetPath, overview: await buildOverview() };
    });
  }

  // ---------- Full Config Export / Import ----------
  function exportBundle({ redactSecrets = true } = {}) {
    const exportedSkills = (store.state.skills || []).map((s) => {
      const pkg = skillsManager.exportSkillFilesMapSync(s.id);
      return {
        ...s,
        content: pkg.skillMd,
        files: pkg.files,
      };
    });
    const raw = {
      exportedAt: new Date().toISOString(),
      schemaVersion: 1,
      redacted: Boolean(redactSecrets),
      categories: store.state.categories,
      upstreams: store.state.upstreams,
      apis: store.state.apis,
      clis: store.state.clis,
      feeds: store.state.feeds || [],
      skills: exportedSkills,
      skillSources: store.state.skillSources || [],
      toolOverrides: store.state.toolOverrides,
      customTargets: store.state.customTargets,
    };
    return redactSecrets ? redactExportBundle(raw) : raw;
  }

  async function importBundle({ jsonText, replace = false } = {}) {
    return serialize(async () => {
      const parsed = JSON.parse(String(jsonText ?? ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid bundle JSON");
      }

      const nowIso = new Date().toISOString();
      const catIdMap = new Map();
      const upstreamIdMap = new Map();
      const apiIdMap = new Map();
      const cliIdMap = new Map();
      let redactedCount = 0;

      const nextCategories = replace ? [] : [...store.state.categories];
      const existingCatSlugs = new Set(nextCategories.map((c) => c.slug));

      for (const cat of Array.isArray(parsed.categories) ? parsed.categories : []) {
        if (!cat || typeof cat !== "object") continue;
        const name = String(cat.name ?? "").trim();
        if (!name) continue;
        let slug = slugify(cat.slug || name, "cat");
        if (slug === "uncategorized") slug = "general";
        const existing = nextCategories.find((c) => c.slug === slug);
        if (existing) {
          if (cat.id) catIdMap.set(String(cat.id), existing.id);
        } else if (!existingCatSlugs.has(slug)) {
          const newId = generateId("cat");
          if (cat.id) catIdMap.set(String(cat.id), newId);
          existingCatSlugs.add(slug);
          const color =
            typeof cat.color === "string" && /^#[0-9a-fA-F]{6}$/.test(cat.color.trim())
              ? cat.color.trim()
              : CATEGORY_COLORS[nextCategories.length % CATEGORY_COLORS.length];
          nextCategories.push({
            id: newId,
            name,
            slug,
            description: String(cat.description ?? "").trim(),
            color,
            enabled: cat.enabled !== false,
            createdAt: typeof cat.createdAt === "string" ? cat.createdAt : nowIso,
            updatedAt: nowIso,
          });
        }
      }

      const nextUpstreams = replace ? [] : [...store.state.upstreams];
      for (const up of Array.isArray(parsed.upstreams) ? parsed.upstreams : []) {
        const newId = generateId("mcp");
        const mappedCat = up?.categoryId ? catIdMap.get(String(up.categoryId)) ?? null : null;
        const sanitized = sanitizeImportedUpstream(up, { id: newId, categoryId: mappedCat });
        if (!sanitized) continue;
        if (up.id) upstreamIdMap.set(String(up.id), newId);
        redactedCount += sanitized.redactedCount;
        nextUpstreams.push(sanitized.record);
      }

      const nextApis = replace ? [] : [...store.state.apis];
      for (const api of Array.isArray(parsed.apis) ? parsed.apis : []) {
        const newId = generateId("api");
        const mappedCat = api?.categoryId ? catIdMap.get(String(api.categoryId)) ?? null : null;
        const sanitized = sanitizeImportedApi(api, { id: newId, categoryId: mappedCat });
        if (!sanitized) continue;
        if (api.id) apiIdMap.set(String(api.id), newId);
        redactedCount += sanitized.redactedCount;
        nextApis.push(sanitized.record);
      }

      const nextClis = replace ? [] : [...store.state.clis];
      for (const raw of Array.isArray(parsed.clis) ? parsed.clis : []) {
        const config = normalizeCliConfig(raw);
        const id = generateId("cli");
        if (raw.id) cliIdMap.set(String(raw.id), id);
        nextClis.push({
          ...config,
          id,
          enabled: false,
          categoryId: catIdMap.get(String(raw.categoryId ?? "")) ?? null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        redactedCount += countRedactedValues(config.env) + countRedactedInTextOrList(config.args);
      }

      const nextFeeds = replace ? [] : [...(store.state.feeds || [])];
      const existingFeedUrls = new Set(nextFeeds.map((f) => String(f.url || "").trim().toLowerCase()));
      for (const feed of Array.isArray(parsed.feeds) ? parsed.feeds : []) {
        const newId = generateId("rss");
        const mappedCat = feed?.categoryId ? catIdMap.get(String(feed.categoryId)) ?? null : null;
        const sanitized = sanitizeImportedFeed(feed, { id: newId, categoryId: mappedCat });
        if (!sanitized) continue;
        const dedupeKey = sanitized.record.url.toLowerCase();
        if (existingFeedUrls.has(dedupeKey)) continue;
        existingFeedUrls.add(dedupeKey);
        redactedCount += sanitized.redactedCount;
        nextFeeds.push(sanitized.record);
      }

      const nextSkills = replace ? [] : [...(store.state.skills || [])];
      const existingSkillSlugs = new Set(nextSkills.map((s) => String(s.slug || "").toLowerCase()));
      const pendingSkillPackages = [];
      for (const rawSkill of Array.isArray(parsed.skills) ? parsed.skills : []) {
        if (!rawSkill || typeof rawSkill !== "object") continue;
        const name = String(rawSkill.name ?? "").trim();
        if (!name) continue;
        const slug = slugify(rawSkill.slug || name, "skill");
        if (existingSkillSlugs.has(slug)) continue;
        existingSkillSlugs.add(slug);
        const newId = generateId("skl");
        const mappedCat = rawSkill?.categoryId ? catIdMap.get(String(rawSkill.categoryId)) ?? null : null;
        const skillMd = buildSkillMarkdown({
          name,
          description: String(rawSkill.description ?? "").trim(),
          version: String(rawSkill.version ?? "").trim(),
          author: String(rawSkill.author ?? "").trim(),
          tags: parseTagsInput(rawSkill.tags),
          triggers: parseTagsInput(rawSkill.triggers),
          rawContent: typeof rawSkill.content === "string" ? rawSkill.content : "",
        });
        const filesMap = rawSkill.files && typeof rawSkill.files === "object" && !Array.isArray(rawSkill.files) ? rawSkill.files : {};
        pendingSkillPackages.push({ id: newId, skillMd, files: filesMap });
        nextSkills.push({
          id: newId,
          slug,
          name,
          description: String(rawSkill.description ?? "").trim(),
          categoryId: mappedCat,
          tags: parseTagsInput(rawSkill.tags),
          triggers: parseTagsInput(rawSkill.triggers),
          version: String(rawSkill.version ?? "").trim(),
          author: String(rawSkill.author ?? "").trim(),
          sourceType: typeof rawSkill.sourceType === "string" ? rawSkill.sourceType : "custom",
          sourceId: typeof rawSkill.sourceId === "string" ? rawSkill.sourceId : "import",
          sourceUrl: typeof rawSkill.sourceUrl === "string" ? rawSkill.sourceUrl : "",
          sourceRef: typeof rawSkill.sourceRef === "string" ? rawSkill.sourceRef : "",
          sourceSubpath: typeof rawSkill.sourceSubpath === "string" ? rawSkill.sourceSubpath : "",
          enabled: rawSkill.enabled !== false,
          hasFiles: Object.keys(filesMap).length > 0,
          fileCount: Object.keys(filesMap).length,
          contentChars: skillMd.length,
          installedAt: typeof rawSkill.installedAt === "string" ? rawSkill.installedAt : nowIso,
          updatedAt: nowIso,
          lastSyncedAt: typeof rawSkill.lastSyncedAt === "string" ? rawSkill.lastSyncedAt : null,
        });
      }

      const nextSkillSources = replace ? [] : [...(store.state.skillSources || [])];
      const existingSourceIds = new Set(nextSkillSources.map((s) => s.id));
      for (const rawSrc of Array.isArray(parsed.skillSources) ? parsed.skillSources : []) {
        if (!rawSrc || typeof rawSrc !== "object" || !rawSrc.id) continue;
        if (existingSourceIds.has(rawSrc.id)) continue;
        existingSourceIds.add(rawSrc.id);
        const headers = cleanStringRecord(rawSrc.headers);
        redactedCount += countRedactedValues(headers);
        nextSkillSources.push({
          ...rawSrc,
          headers,
          enabled: rawSrc.enabled !== false,
        });
      }

      const nextToolOverrides = replace ? {} : { ...store.state.toolOverrides };
      if (parsed.toolOverrides && typeof parsed.toolOverrides === "object" && !Array.isArray(parsed.toolOverrides)) {
        for (const [rawKey, rawOv] of Object.entries(parsed.toolOverrides)) {
          if (FORBIDDEN_OBJ_KEYS.has(rawKey) || !rawOv || typeof rawOv !== "object" || Array.isArray(rawOv)) {
            continue;
          }
          let mappedKey = null;
          if (rawKey.startsWith("mcp:")) {
            const parts = rawKey.split(":");
            const oldUpId = parts[1];
            const toolName = parts.slice(2).join(":");
            const newUpId = upstreamIdMap.get(oldUpId);
            if (newUpId && toolName) mappedKey = `mcp:${newUpId}:${toolName}`;
          } else if (rawKey.startsWith("api:")) {
            const oldApiId = rawKey.slice(4);
            const newApiId = apiIdMap.get(oldApiId);
            if (newApiId) mappedKey = `api:${newApiId}`;
          } else if (rawKey.startsWith("cli:")) {
            const newCliId = cliIdMap.get(rawKey.slice(4));
            if (newCliId) mappedKey = `cli:${newCliId}`;
          } else if (rawKey.startsWith("rss:builtin:") || rawKey.startsWith("skills:builtin:")) {
            mappedKey = rawKey;
          }
          if (!mappedKey) continue;
          const cleanOv = {};
          if (typeof rawOv.enabled === "boolean") cleanOv.enabled = rawOv.enabled;
          if (typeof rawOv.alias === "string" && rawOv.alias.trim()) cleanOv.alias = sanitizeToolName(rawOv.alias.trim());
          if (typeof rawOv.description === "string" && rawOv.description.trim()) cleanOv.description = rawOv.description.trim();
          if (rawOv.categoryId === null) cleanOv.categoryId = null;
          else if (typeof rawOv.categoryId === "string" && catIdMap.has(rawOv.categoryId)) {
            cleanOv.categoryId = catIdMap.get(rawOv.categoryId);
          }
          if (Object.keys(cleanOv).length > 0) nextToolOverrides[mappedKey] = cleanOv;
        }
      }

      const nextCustomTargets = replace ? [] : [...store.state.customTargets];
      const existingTargetPaths = new Set(nextCustomTargets.map((t) => `${t.format}:${t.path}`));
      for (const tgt of Array.isArray(parsed.customTargets) ? parsed.customTargets : []) {
        if (!tgt || typeof tgt !== "object") continue;
        const name = String(tgt.name ?? "").trim();
        const targetPath = String(tgt.path ?? "").trim();
        if (!name || !targetPath) continue;
        const format = ALLOWED_TARGET_FORMATS.includes(tgt.format) ? tgt.format : "json-mcp-servers";
        const dedup = `${format}:${targetPath}`;
        if (existingTargetPaths.has(dedup)) continue;
        existingTargetPaths.add(dedup);
        nextCustomTargets.push({
          id: generateId("tgt"),
          name,
          path: targetPath,
          format,
          serverName: sanitizeToolName(tgt.serverName || store.state.gateway.serverName, "mcp-gateway"),
          categorySlug: typeof tgt.categorySlug === "string" && tgt.categorySlug.trim() ? tgt.categorySlug.trim() : null,
        });
      }

      if (replace) {
        for (const oldUp of store.state.upstreams) {
          mcpManager.evict(oldUp.id);
          await oauthManager.deleteForUpstream(oldUp.id);
        }
        for (const oldSkill of store.state.skills || []) {
          await skillsManager.deleteSkillDir(oldSkill.id).catch(() => {});
        }
        rssManager.clear();
        skillsManager.clearCache();
      }
      for (const pkg of pendingSkillPackages) {
        const meta = await skillsManager.saveSkillPackage(pkg.id, { skillMd: pkg.skillMd, files: pkg.files });
        const targetSkill = nextSkills.find((s) => s.id === pkg.id);
        if (targetSkill) {
          targetSkill.fileCount = meta.fileCount;
          targetSkill.hasFiles = meta.hasFiles;
          targetSkill.contentChars = meta.contentChars;
        }
      }
      store.state.categories = nextCategories;
      store.state.upstreams = nextUpstreams;
      store.state.apis = nextApis;
      store.state.clis = nextClis;
      store.state.feeds = nextFeeds;
      store.state.skills = nextSkills;
      store.state.skillSources = nextSkillSources;
      store.state.toolOverrides = nextToolOverrides;
      store.state.customTargets = nextCustomTargets;

      await store.saveState();
      return { redactedCount, overview: await buildOverview() };
    });
  }

  async function openSessionInHost({ threadId } = {}) {
    const id = String(threadId ?? "").trim();
    if (!id || typeof openHostRoute !== "function") {
      return { opened: false };
    }
    try {
      await openHostRoute(`/threads/${encodeURIComponent(id)}`);
      return { opened: true, route: `/threads/${encodeURIComponent(id)}` };
    } catch {
      return { opened: false };
    }
  }

  async function clearLogs() {
    await store.clearLogs();
    return { overview: await buildOverview() };
  }

  async function dispose() {
    clearRegistryCache();
    rssManager.clear();
    skillsManager.clearCache();
    cliManager.dispose();
    await smartSessionManager.dispose();
    oauthManager.dispose();
    mcpManager.dispose();
    await gatewayServer.stop();
  }

  return {
    init,
    dispose,
    buildOverview,
    saveCategory,
    deleteCategory,
    saveUpstream,
    importUpstreamsJson,
    toggleUpstream,
    deleteUpstream,
    probeUpstream,
    scanLocalMcps,
    importLocalMcps,
    probeUpstreamsBatch,
    searchRegistry,
    saveApi,
    importOpenApi,
    toggleApi,
    deleteApi,
    saveCli,
    toggleCli,
    deleteCli,
    saveFeed,
    toggleFeed,
    deleteFeed,
    probeFeed,
    probeFeedsBatch,
    importFeedsOpml,
    exportFeedsOpml,
    searchSkillsMarket,
    previewMarketSkill,
    installMarketSkill,
    saveSkill,
    getSkillDetail,
    readSkillFileContent,
    saveSkillFile,
    deleteSkillFile,
    toggleSkill,
    deleteSkill,
    syncSkill,
    scanLocalSkills,
    importLocalSkills,
    saveSkillSource,
    toggleSkillSource,
    deleteSkillSource,
    saveToolOverride,
    enableAllUpstreamTools,
    testTool,
    updateGatewayConfig,
    setStorageLocation,
    getCodexHostSessionInfo,
    startSmartImportSession,
    pollSmartImportSession,
    cancelSmartImportSession,
    smartImportAnalyze,
    smartImportCommit,
    oauthStart,
    oauthStatus,
    oauthCancel,
    oauthRefresh,
    oauthLogout,
    getSnippets,
    saveCustomTarget,
    setTargetPath,
    readTargetRaw,
    deleteCustomTarget,
    syncTarget,
    syncProjectDir,
    previewBackup,
    restoreBackup,
    exportBundle,
    importBundle,
    openSessionInHost,
    clearLogs,
    parseCurl: (curlText) => parseCurlCommand(curlText),
    gatewayServer,
    mcpManager,
    oauthManager,
    rssManager,
    skillsManager,
    smartSessionManager,
    store,
  };
}

const CODEXHOST_IPC_SAFE_MAX_BYTES = 1_850_000;

/**
 * Recursively strips `undefined`, functions, symbols, and non-finite numbers so backend
 * RPC responses always satisfy CodexHost 0.45+ strict JSON-only IPC serialization.
 */
export function sanitizeIpcPayload(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (t === "bigint") return value.toString();
  if (t !== "object") return null;

  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeIpcPayload(item, seen));
    }
    const out = {};
    for (const [key, rawVal] of Object.entries(value)) {
      if (rawVal === undefined) continue;
      const vt = typeof rawVal;
      if (vt === "function" || vt === "symbol") continue;
      out[key] = sanitizeIpcPayload(rawVal, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function trimOverviewForIpc(ov, level = 1) {
  if (!ov || typeof ov !== "object") return ov;
  const next = { ...ov, ipcTrimmed: true };
  if (Array.isArray(next.logs)) {
    const maxLogs = level >= 4 ? 0 : level >= 2 ? 20 : 50;
    if (next.logs.length > maxLogs) next.logs = next.logs.slice(0, maxLogs);
  }
  if (level >= 2 && Array.isArray(next.upstreams)) {
    next.upstreams = next.upstreams.map((u) => ({
      ...u,
      discoveredTools: Array.isArray(u.discoveredTools)
        ? u.discoveredTools.map((dt) =>
            level >= 4
              ? { name: dt.name }
              : {
                  name: dt.name,
                  description: String(dt.description ?? "").slice(0, 240),
                  inputSchema: { type: "object", properties: {} },
                },
          )
        : [],
    }));
  }
  if (level >= 3 && Array.isArray(next.tools)) {
    next.tools = next.tools.map((tool) => ({
      ...tool,
      description: String(tool.description ?? "").slice(0, level >= 4 ? 80 : 240),
      inputSchema: level >= 4 ? { type: "object" } : { type: "object", properties: {} },
    }));
  }
  return next;
}

/**
 * Ensures an RPC payload never exceeds CodexHost's 2 MiB backend IPC frame ceiling.
 */
export function fitIpcResponsePayload(payload, { maxBytes = CODEXHOST_IPC_SAFE_MAX_BYTES } = {}) {
  const clean = sanitizeIpcPayload(payload);
  let serialized = JSON.stringify(clean);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return clean;
  }

  const isDirectOverview = Boolean(clean && typeof clean === "object" && "gateway" in clean && "upstreams" in clean);
  const hasNestedOverview = Boolean(clean && typeof clean === "object" && clean.overview && typeof clean.overview === "object");

  if (isDirectOverview || hasNestedOverview) {
    let candidate = clean;
    for (let level = 1; level <= 4; level += 1) {
      candidate = isDirectOverview
        ? trimOverviewForIpc(candidate, level)
        : { ...candidate, overview: trimOverviewForIpc(candidate.overview, level) };
      serialized = JSON.stringify(candidate);
      if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
        return candidate;
      }
    }
  }

  return {
    ok: false,
    code: "IPC_PAYLOAD_TOO_LARGE",
    error: `Response exceeds CodexHost 2 MiB IPC limit (${Math.ceil(Buffer.byteLength(serialized, "utf8") / 1024)} KiB). Try reducing exported items or clearing logs.`,
  };
}

export async function activate(ctx) {
  const controller = createGatewayController({
    dataDir: ctx.dataDir,
    describeHarness: ctx.harnesses ? (id) => ctx.harnesses.describe(id) : null,
    openHostRoute: typeof ctx.windows?.showHost === "function" ? (route) => ctx.windows.showHost(route) : null,
  });
  await controller.init();

  const wrap = (fn) => async (params) => {
    try {
      const res = await fn(params ?? {});
      const envelope =
        res && typeof res === "object" && !Array.isArray(res) ? { ok: true, ...res } : { ok: true, data: res };
      return fitIpcResponsePayload(envelope);
    } catch (err) {
      return fitIpcResponsePayload({
        ok: false,
        code: typeof err?.code === "string" && err.code ? err.code : "GATEWAY_ERROR",
        error: err instanceof Error ? err.message : String(err),
        ...(err?.meta && typeof err.meta === "object" ? { meta: err.meta } : {}),
      });
    }
  };

  ctx.handle("overview", wrap(() => controller.buildOverview()));
  ctx.handle("categories/save", wrap((p) => controller.saveCategory(p)));
  ctx.handle("categories/delete", wrap((p) => controller.deleteCategory(p)));
  ctx.handle("upstreams/save", wrap((p) => controller.saveUpstream(p)));
  ctx.handle("upstreams/import-json", wrap((p) => controller.importUpstreamsJson(p)));
  ctx.handle("upstreams/toggle", wrap((p) => controller.toggleUpstream(p)));
  ctx.handle("upstreams/delete", wrap((p) => controller.deleteUpstream(p)));
  ctx.handle("upstreams/probe", wrap((p) => controller.probeUpstream(p)));
  ctx.handle("upstreams/scan-local", wrap(() => controller.scanLocalMcps()));
  ctx.handle("upstreams/import-local", wrap((p) => controller.importLocalMcps(p)));
  ctx.handle("upstreams/probe-batch", wrap((p) => controller.probeUpstreamsBatch(p)));
  ctx.handle("registry/search", wrap((p) => controller.searchRegistry(p)));
  ctx.handle("apis/save", wrap((p) => controller.saveApi(p)));
  ctx.handle("apis/parse-curl", wrap((p) => ({ draft: controller.parseCurl(p.curlText) })));
  ctx.handle("apis/import-openapi", wrap((p) => controller.importOpenApi(p)));
  ctx.handle("apis/toggle", wrap((p) => controller.toggleApi(p)));
  ctx.handle("apis/delete", wrap((p) => controller.deleteApi(p)));
  ctx.handle("clis/save", wrap((params) => controller.saveCli(params)));
  ctx.handle("clis/toggle", wrap((params) => controller.toggleCli(params)));
  ctx.handle("clis/delete", wrap((params) => controller.deleteCli(params)));
  ctx.handle("feeds/save", wrap((p) => controller.saveFeed(p)));
  ctx.handle("feeds/toggle", wrap((p) => controller.toggleFeed(p)));
  ctx.handle("feeds/delete", wrap((p) => controller.deleteFeed(p)));
  ctx.handle("feeds/probe", wrap((p) => controller.probeFeed(p)));
  ctx.handle("feeds/probe-batch", wrap((p) => controller.probeFeedsBatch(p)));
  ctx.handle("feeds/import-opml", wrap((p) => controller.importFeedsOpml(p)));
  ctx.handle("feeds/export-opml", wrap(() => controller.exportFeedsOpml()));
  ctx.handle("skills/market-search", wrap((p) => controller.searchSkillsMarket(p)));
  ctx.handle("skills/market-preview", wrap((p) => controller.previewMarketSkill(p)));
  ctx.handle("skills/market-install", wrap((p) => controller.installMarketSkill(p)));
  ctx.handle("skills/save", wrap((p) => controller.saveSkill(p)));
  ctx.handle("skills/detail", wrap((p) => controller.getSkillDetail(p)));
  ctx.handle("skills/read-file", wrap((p) => controller.readSkillFileContent(p)));
  ctx.handle("skills/save-file", wrap((p) => controller.saveSkillFile(p)));
  ctx.handle("skills/delete-file", wrap((p) => controller.deleteSkillFile(p)));
  ctx.handle("skills/toggle", wrap((p) => controller.toggleSkill(p)));
  ctx.handle("skills/delete", wrap((p) => controller.deleteSkill(p)));
  ctx.handle("skills/sync", wrap((p) => controller.syncSkill(p)));
  ctx.handle("skills/scan-local", wrap(() => controller.scanLocalSkills()));
  ctx.handle("skills/import-local", wrap((p) => controller.importLocalSkills(p)));
  ctx.handle("skills/sources-save", wrap((p) => controller.saveSkillSource(p)));
  ctx.handle("skills/sources-toggle", wrap((p) => controller.toggleSkillSource(p)));
  ctx.handle("skills/sources-delete", wrap((p) => controller.deleteSkillSource(p)));
  ctx.handle("tools/override", wrap((p) => controller.saveToolOverride(p)));
  ctx.handle("tools/enable-all-for-upstream", wrap((p) => controller.enableAllUpstreamTools(p)));
  ctx.handle("tools/test", wrap((p) => controller.testTool(p)));
  ctx.handle("gateway/update", wrap((p) => controller.updateGatewayConfig(p)));
  ctx.handle("storage/set", wrap((p) => controller.setStorageLocation(p)));
  ctx.handle("smart-import/session-info", wrap((p) => controller.getCodexHostSessionInfo(p)));
  ctx.handle("smart-import/session-start", wrap((p) => controller.startSmartImportSession(p)));
  ctx.handle("smart-import/session-status", wrap((p) => controller.pollSmartImportSession(p)));
  ctx.handle("smart-import/session-cancel", wrap((p) => controller.cancelSmartImportSession(p)));
  ctx.handle("smart-import/analyze", wrap((p) => controller.smartImportAnalyze(p)));
  ctx.handle("smart-import/commit", wrap((p) => controller.smartImportCommit(p)));
  ctx.handle("oauth/start", wrap((p) => controller.oauthStart(p)));
  ctx.handle("oauth/status", wrap((p) => controller.oauthStatus(p)));
  ctx.handle("oauth/cancel", wrap((p) => controller.oauthCancel(p)));
  ctx.handle("oauth/refresh", wrap((p) => controller.oauthRefresh(p)));
  ctx.handle("oauth/logout", wrap((p) => controller.oauthLogout(p)));
  ctx.handle("snippets/get", wrap((p) => ({ snippets: controller.getSnippets(p) })));
  ctx.handle("targets/save", wrap((p) => controller.saveCustomTarget(p)));
  ctx.handle("targets/set-path", wrap((p) => controller.setTargetPath(p)));
  ctx.handle("targets/read-raw", wrap((p) => controller.readTargetRaw(p)));
  ctx.handle("targets/delete", wrap((p) => controller.deleteCustomTarget(p)));
  ctx.handle("targets/sync", wrap((p) => controller.syncTarget(p)));
  ctx.handle("targets/sync-project", wrap((p) => controller.syncProjectDir(p)));
  ctx.handle("backups/preview", wrap((p) => controller.previewBackup(p)));
  ctx.handle("backups/restore", wrap((p) => controller.restoreBackup(p)));
  ctx.handle("bundle/export", wrap((p) => ({ bundle: controller.exportBundle(p) })));
  ctx.handle("bundle/import", wrap((p) => controller.importBundle(p)));
  ctx.handle("host/open-session", wrap((p) => controller.openSessionInHost(p)));
  ctx.handle("logs/clear", wrap(() => controller.clearLogs()));

  return async () => {
    await controller.dispose();
  };
}
