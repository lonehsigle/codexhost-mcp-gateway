/**
 * Curated MCP presets, live Official MCP Registry search, and smart address resolver.
 *
 * Pure Node 22 fetch with zero external dependencies:
 * - Instant 0ms local search across 22 curated high-frequency MCP servers.
 * - Live query against `https://registry.modelcontextprotocol.io/v0/servers` with `version=latest`,
 *   active-only filtering, multi-factor relevance ranking (official origin boost / third-party wrapper
 *   demotion), endpoint deduplication, 10-minute TTL memory cache, and offline fallback.
 * - Smart resolver for pasted remote MCP URLs, `@scope/pkg`, npmjs.com, PyPI, or GitHub `owner/repo`.
 */

import { readBoundedJson } from "./http-utils.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const OFFICIAL_REGISTRY_BASE = "https://registry.modelcontextprotocol.io/v0/servers";
const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6_500;
const MAX_CACHE_ENTRIES = 40;
const MAX_REGISTRY_RESPONSE_BYTES = 2 * 1024 * 1024;

const searchCache = new Map();

const SCOPED_NPM_RE = /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)(?:@([a-z0-9._~^+-]+))?$/i;
const OWNER_REPO_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)$/;
const GENERIC_SLUGS = new Set(["mcp", "mcp-server", "server", "agent-toolkit", "toolkit", "cli"]);

export const MCP_PRESETS = [
  {
    id: "context7",
    name: "Context7",
    category: "docs",
    transport: "http",
    url: "https://mcp.context7.com/mcp",
    headers: {},
    description: {
      en: "Up-to-date library documentation & code examples",
      "zh-CN": "实时开源库文档与代码示例检索",
    },
  },
  {
    id: "deepwiki",
    name: "DeepWiki",
    category: "docs",
    transport: "http",
    url: "https://mcp.deepwiki.com/mcp",
    headers: {},
    description: {
      en: "Ask questions about any public GitHub repository and read its generated wiki",
      "zh-CN": "零配置检索任意公开 GitHub 仓库的架构文档与自动生成 Wiki",
    },
  },
  {
    id: "playwright",
    name: "Playwright",
    category: "browser",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    env: {},
    description: {
      en: "Browser automation and accessibility snapshot inspection",
      "zh-CN": "浏览器自动化控制与页面快照检查",
    },
  },
  {
    id: "github",
    name: "GitHub",
    category: "devtools",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: {
      Authorization: "Bearer ${GITHUB_TOKEN}",
    },
    description: {
      en: "Official GitHub remote MCP (Issues, PRs, code search)",
      "zh-CN": "GitHub 官方远程 MCP（Issues、PR 与仓库检索）",
    },
  },
  {
    id: "notion",
    name: "Notion",
    category: "knowledge",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
    oauthHint: true,
    description: {
      en: "Official Notion Streamable HTTP MCP (OAuth 2.1)",
      "zh-CN": "Notion 官方远程 MCP（支持标准 OAuth 浏览器授权）",
    },
  },
  {
    id: "filesystem",
    name: "Filesystem",
    category: "local",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    env: {},
    description: {
      en: "Scoped local directory read/write access",
      "zh-CN": "受控本地目录文件读写工具",
    },
  },
  {
    id: "sequential-thinking",
    name: "Sequential Thinking",
    category: "reasoning",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    env: {},
    description: {
      en: "Structured multi-step reasoning scratchpad",
      "zh-CN": "结构化分步推理与反思工具",
    },
  },
  {
    id: "memory",
    name: "Memory Graph",
    category: "knowledge",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    env: {},
    description: {
      en: "Persistent local knowledge-graph memory",
      "zh-CN": "本地持久化知识图谱记忆服务",
    },
  },
  {
    id: "chrome-devtools",
    name: "Chrome DevTools",
    category: "browser",
    transport: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@latest"],
    env: {},
    description: {
      en: "Inspect live Chrome console, network requests, performance traces, and screenshots",
      "zh-CN": "连接实时 Chrome 调试控制台、网络请求、性能轨迹与页面截图",
    },
  },
  {
    id: "exa",
    name: "Exa Search",
    category: "docs",
    transport: "http",
    url: "https://mcp.exa.ai/mcp",
    headers: {},
    description: {
      en: "AI-native web search and code search with clean page extraction",
      "zh-CN": "面向 AI Agent 的高精度网页与代码搜索引擎",
    },
  },
  {
    id: "tavily",
    name: "Tavily Search",
    category: "docs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "tavily-mcp@latest"],
    env: {
      TAVILY_API_KEY: "${TAVILY_API_KEY}",
    },
    description: {
      en: "Real-time web search and content extraction powered by Tavily",
      "zh-CN": "Tavily 实时联网搜索与网页正文提取服务",
    },
  },
  {
    id: "fetch",
    name: "Fetch",
    category: "local",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    env: {},
    description: {
      en: "Fetch and convert web pages to clean Markdown",
      "zh-CN": "抓取网页并转换为干净 Markdown 供模型阅读",
    },
  },
  {
    id: "linear",
    name: "Linear",
    category: "workflow",
    transport: "http",
    url: "https://mcp.linear.app/mcp",
    oauthHint: true,
    description: {
      en: "Official Linear remote MCP (Issues, cycles, roadmaps)",
      "zh-CN": "Linear 官方远程 MCP（项目管理与需求追踪）",
    },
  },
  {
    id: "figma",
    name: "Figma",
    category: "design",
    transport: "http",
    url: "https://mcp.figma.com/mcp",
    oauthHint: true,
    description: {
      en: "Official Figma remote MCP (Design context & tokens)",
      "zh-CN": "Figma 官方远程 MCP（设计稿上下文与变量）",
    },
  },
  {
    id: "supabase",
    name: "Supabase",
    category: "data",
    transport: "http",
    url: "https://mcp.supabase.com/mcp",
    oauthHint: true,
    description: {
      en: "Official Supabase remote MCP (SQL, schema, logs)",
      "zh-CN": "Supabase 官方远程 MCP（数据库与日志）",
    },
  },
  {
    id: "sentry",
    name: "Sentry",
    category: "devtools",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
    oauthHint: true,
    description: {
      en: "Official Sentry remote MCP (Errors, traces, releases)",
      "zh-CN": "Sentry 官方远程 MCP（异常追踪与发布监控）",
    },
  },
  {
    id: "stripe",
    name: "Stripe",
    category: "devtools",
    transport: "http",
    url: "https://mcp.stripe.com/",
    oauthHint: true,
    description: {
      en: "Official Stripe remote MCP (Payments, customers, invoices, subscriptions)",
      "zh-CN": "Stripe 官方远程 MCP（支付、账单、客户与订阅管理）",
    },
  },
  {
    id: "vercel",
    name: "Vercel",
    category: "devtools",
    transport: "http",
    url: "https://mcp.vercel.com/",
    oauthHint: true,
    description: {
      en: "Official Vercel remote MCP (Deployments, logs, domains, project settings)",
      "zh-CN": "Vercel 官方远程 MCP（部署管理、构建日志与项目配置）",
    },
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "devtools",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@cloudflare/mcp-server-cloudflare"],
    env: {},
    description: {
      en: "Manage Cloudflare Workers, KV, R2, D1 databases, and analytics",
      "zh-CN": "管理 Cloudflare Workers、KV、R2、D1 数据库与分析日志",
    },
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    category: "data",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"],
    env: {},
    description: {
      en: "Read-only PostgreSQL schema inspection and SQL query execution",
      "zh-CN": "PostgreSQL 数据库表结构透视与只读 SQL 查询工具",
    },
  },
  {
    id: "git",
    name: "Git",
    category: "local",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git"],
    env: {},
    description: {
      en: "Read, diff, search, and inspect local Git repositories",
      "zh-CN": "读取、检索与分析本地 Git 仓库历史与变更差异",
    },
  },
  {
    id: "time",
    name: "Time & Timezone",
    category: "local",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-time"],
    env: {},
    description: {
      en: "Current time lookup and IANA timezone conversions",
      "zh-CN": "实时时间查询与跨时区精准换算工具",
    },
  },
];

function extractPublisher(fullName) {
  const s = String(fullName ?? "").trim();
  const slash = s.indexOf("/");
  if (slash <= 0) return "";
  return s
    .slice(0, slash)
    .replace(/^io\.github\./i, "")
    .replace(/^(?:com|org|io|ai|app|dev|net)\./i, "");
}

function slugifyPresetId(raw) {
  const str = String(raw ?? "").trim().toLowerCase();
  let candidate = str;

  const scoped = /^@([a-z0-9._-]+)\/([a-z0-9._-]+)$/.exec(str);
  if (scoped) {
    const [, scope, pkg] = scoped;
    const stripped = pkg.replace(/^mcp-server-/, "").replace(/^server-/, "").replace(/-mcp$/, "");
    candidate = !stripped || GENERIC_SLUGS.has(pkg) || GENERIC_SLUGS.has(stripped) ? scope : stripped;
  } else {
    const ns = /^(?:io\.github\.|com\.|org\.|io\.|ai\.)([a-z0-9._-]+)\/([a-z0-9._-]+)$/.exec(str);
    if (ns) {
      const [, owner, repo] = ns;
      const stripped = repo.replace(/^mcp-server-/, "").replace(/^server-/, "").replace(/-mcp$/, "");
      candidate = !stripped || GENERIC_SLUGS.has(repo) || GENERIC_SLUGS.has(stripped) ? owner : stripped;
    } else {
      candidate = str
        .replace(/^@[^/]+\//, "")
        .replace(/^[^/]+\//, "")
        .replace(/^mcp-server-/, "")
        .replace(/^server-/, "")
        .replace(/-mcp$/, "");
    }
  }

  const cleaned = candidate.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "mcp-server").slice(0, 64);
}

function titleFromSlug(id) {
  return String(id ?? "")
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

function isWordBoundaryMatch(text, query) {
  const hay = String(text ?? "").toLowerCase();
  const q = String(query ?? "").toLowerCase();
  if (!q || !hay) return false;
  let pos = 0;
  while (pos < hay.length) {
    const idx = hay.indexOf(q, pos);
    if (idx < 0) return false;
    const before = idx === 0 || !/[a-z0-9]/.test(hay[idx - 1]);
    const afterIdx = idx + q.length;
    const after = afterIdx >= hay.length || !/[a-z0-9]/.test(hay[afterIdx]);
    if (before && after) return true;
    pos = idx + 1;
  }
  return false;
}

function scoreField(field, q) {
  const f = String(field ?? "").trim().toLowerCase();
  if (!f || !q) return 0;
  if (f === q) return 10_000;
  if (f.startsWith(q)) return 8_000;
  if (isWordBoundaryMatch(f, q)) return 7_000;
  if (f.includes(q)) return 6_000;
  return 0;
}

export function rankCatalogItem(item, rawQuery) {
  const q = String(rawQuery ?? "").trim().toLowerCase();
  if (!q) return item?.source === "featured" ? 100 : 10;

  const pkgArg = Array.isArray(item.args)
    ? item.args.find((a) => a && !String(a).startsWith("-")) ?? ""
    : "";
  const regTail = item.registryName ? String(item.registryName).split("/").pop() ?? "" : "";
  const publisher = item.publisher ?? extractPublisher(item.registryName);

  let score = 0;
  for (const field of [item.id, item.name, regTail, pkgArg, publisher]) {
    score = Math.max(score, scoreField(field, q));
  }

  const descEn = typeof item.description === "string" ? item.description : item.description?.en || "";
  const descZh = typeof item.description === "string" ? item.description : item.description?.["zh-CN"] || "";
  if (score === 0) {
    if (isWordBoundaryMatch(descEn, q) || descZh.toLowerCase().includes(q)) {
      score = 1_500;
    } else if (q.length >= 3 && descEn.toLowerCase().includes(q)) {
      score = 800;
    }
  } else if (descEn.toLowerCase().includes(q) || descZh.toLowerCase().includes(q)) {
    score += 120;
  }

  if (score === 0) return 0;

  if (item.source === "featured") score += 250;
  if (item.repoUrl) score += 25;
  if (item.transport === "http") score += 15;
  if (typeof item.registryName === "string") {
    const lowerReg = item.registryName.toLowerCase();
    if (lowerReg === `com.${q}/mcp` || lowerReg === `io.${q}/mcp` || lowerReg.startsWith(`com.${q}/`)) {
      score += 400;
    }
    if (lowerReg.startsWith("ai.smithery/")) {
      score -= 1_500;
    }
  }
  return score;
}

function dedupeKeyForItem(item) {
  if (!item) return "";
  if (item.url) {
    return `url:${String(item.url).trim().replace(/\/+$/, "").toLowerCase()}`;
  }
  const cmd = String(item.command ?? "").trim().toLowerCase();
  const args = Array.isArray(item.args) ? item.args.map((a) => String(a).trim().toLowerCase()).join(" ") : "";
  return `cmd:${cmd}:${args}`;
}

function extractEnvVars(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    out[name] = item?.default ? String(item.default) : `\${${name}}`;
  }
  return out;
}

function extractHeaderHints(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    const rawVal = item?.value ?? item?.default ?? "";
    out[name] = rawVal ? String(rawVal) : `\${${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}}`;
  }
  return out;
}

export function normalizeRegistryServer(rawItem) {
  const srv = rawItem?.server && typeof rawItem.server === "object" ? rawItem.server : rawItem;
  if (!srv || typeof srv !== "object") return null;
  const fullName = String(srv.name ?? srv.id ?? "").trim();
  if (!fullName) return null;

  const baseId = slugifyPresetId(fullName);
  const publisher = extractPublisher(fullName);
  const displayName = (typeof srv.title === "string" && srv.title.trim()) || titleFromSlug(baseId);
  const description = typeof srv.description === "string" ? srv.description.trim().slice(0, 220) : "";
  const repoUrl = typeof srv.repository?.url === "string" ? srv.repository.url.trim() : "";
  const version = typeof srv.version === "string" ? srv.version.trim() : "";

  const remotes = Array.isArray(srv.remotes) ? srv.remotes : [];
  const httpRemote =
    remotes.find((r) => typeof r?.url === "string" && (r.type === "streamable-http" || r.type === "http")) ??
    remotes.find((r) => typeof r?.url === "string" && r.type === "sse") ??
    remotes.find((r) => typeof r?.url === "string" && /^https?:\/\//i.test(r.url));

  if (httpRemote?.url && /^https?:\/\//i.test(httpRemote.url)) {
    const transport = httpRemote.type === "sse" ? "sse" : "http";
    const headers = extractHeaderHints(httpRemote.headers);
    return {
      id: baseId,
      registryName: fullName,
      ...(publisher ? { publisher } : {}),
      name: displayName,
      source: "registry",
      transport,
      url: httpRemote.url.trim(),
      headers,
      oauthHint: /oauth/i.test(description) || Object.keys(headers).some((k) => /authorization/i.test(k)),
      description: {
        en: description || `Official MCP Registry remote server (${fullName})`,
        "zh-CN": description || `官方 MCP Registry 远程服务（${fullName}）`,
      },
      ...(version ? { version } : {}),
      ...(repoUrl ? { repoUrl } : {}),
    };
  }

  const packages = Array.isArray(srv.packages) ? srv.packages : [];
  const pickPkg = (types) =>
    packages.find((p) => types.includes(p?.registryType ?? p?.registry_type ?? p?.registry_name));
  const pkg = pickPkg(["npm"]) ?? pickPkg(["pypi"]) ?? pickPkg(["oci", "docker"]);
  if (!pkg) return null;

  const pkgId = String(pkg.identifier ?? pkg.name ?? "").trim();
  if (!pkgId) return null;
  const regType = pkg.registryType ?? pkg.registry_type ?? pkg.registry_name;
  const env = extractEnvVars(pkg.environmentVariables ?? pkg.environment_variables);

  const extraArgs = [];
  const pkgArgs = pkg.packageArguments ?? pkg.package_arguments;
  if (Array.isArray(pkgArgs)) {
    for (const a of pkgArgs) {
      if (typeof a?.value === "string" && a.value.trim()) {
        extraArgs.push(a.value.trim());
      } else if (typeof a?.default === "string" && a.default.trim()) {
        if (a.type === "named" && a.name) extraArgs.push(a.name, a.default.trim());
        else extraArgs.push(a.default.trim());
      }
    }
  }

  let command = "";
  let args = [];
  if (regType === "npm") {
    command = "npx";
    args = ["-y", pkgId, ...extraArgs];
  } else if (regType === "pypi") {
    command = "uvx";
    args = [pkgId, ...extraArgs];
  } else if (regType === "oci" || regType === "docker") {
    command = "docker";
    args = ["run", "-i", "--rm", pkgId, ...extraArgs];
  } else {
    return null;
  }

  return {
    id: baseId,
    registryName: fullName,
    ...(publisher ? { publisher } : {}),
    name: displayName,
    source: "registry",
    transport: "stdio",
    command,
    args,
    env,
    description: {
      en: description || `MCP Registry ${regType} package (${pkgId})`,
      "zh-CN": description || `官方 MCP Registry ${regType} 包（${pkgId}）`,
    },
    ...(version ? { version } : {}),
    ...(repoUrl ? { repoUrl } : {}),
  };
}

/**
 * Smart resolver for directly pasted URLs, npm packages, PyPI links, or GitHub repos.
 */
export function resolveSmartMcpInput(rawQuery) {
  const q = String(rawQuery ?? "").trim();
  if (!q || /\s/.test(q)) return null;

  if (/^https?:\/\//i.test(q)) {
    let u;
    try {
      u = new URL(q);
    } catch {
      return null;
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const parts = u.pathname.split("/").filter(Boolean);

    if (host === "npmjs.com" && parts[0] === "package" && parts.length >= 2) {
      const pkgName = parts[1].startsWith("@") && parts[2] ? `${parts[1]}/${parts[2]}` : parts[1];
      const id = slugifyPresetId(pkgName);
      return {
        id,
        name: titleFromSlug(id),
        source: "smart",
        transport: "stdio",
        command: "npx",
        args: ["-y", pkgName],
        env: {},
        description: {
          en: `Detected npm MCP package: npx -y ${pkgName}`,
          "zh-CN": `识别到 npm MCP 包：npx -y ${pkgName}`,
        },
      };
    }

    if (host === "pypi.org" && parts[0] === "project" && parts[1]) {
      const pkgName = parts[1];
      const id = slugifyPresetId(pkgName);
      return {
        id,
        name: titleFromSlug(id),
        source: "smart",
        transport: "stdio",
        command: "uvx",
        args: [pkgName],
        env: {},
        description: {
          en: `Detected PyPI MCP package: uvx ${pkgName}`,
          "zh-CN": `识别到 PyPI MCP 包：uvx ${pkgName}`,
        },
      };
    }

    if (host === "github.com" && parts.length >= 2) {
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/i, "");
      const id = slugifyPresetId(repo);
      const subIdx = parts.indexOf("tree");
      const subdir = subIdx >= 0 && parts.length > subIdx + 2 ? parts.slice(subIdx + 2).join("/") : "";
      const gitSpec = `git+https://github.com/${owner}/${repo}${subdir ? `#subdirectory=${subdir}` : ""}`;
      return {
        id,
        name: titleFromSlug(id),
        source: "smart",
        transport: "stdio",
        command: "uvx",
        args: ["--from", gitSpec, repo],
        env: {},
        repoUrl: `https://github.com/${owner}/${repo}`,
        description: {
          en: `Detected GitHub repo ${owner}/${repo} (command editable in form)`,
          "zh-CN": `识别到 GitHub 仓库 ${owner}/${repo}（可在表单调整 npx / uvx）`,
        },
      };
    }

    const hostSlug = slugifyPresetId(host.replace(/^mcp\./, "").split(".")[0] || host);
    return {
      id: hostSlug,
      name: titleFromSlug(hostSlug),
      source: "smart",
      transport: /\/sse\/?$/i.test(u.pathname) ? "sse" : "http",
      url: u.href,
      headers: {},
      oauthHint: true,
      description: {
        en: `Direct Remote MCP endpoint (${u.host})`,
        "zh-CN": `直接接入远程 MCP 端点（${u.host}）`,
      },
    };
  }

  const npmMatch = q.match(SCOPED_NPM_RE);
  if (npmMatch) {
    const id = slugifyPresetId(npmMatch[1]);
    return {
      id,
      name: titleFromSlug(id),
      source: "smart",
      transport: "stdio",
      command: "npx",
      args: ["-y", q],
      env: {},
      description: {
        en: `Install scoped npm MCP package via npx -y ${q}`,
        "zh-CN": `通过 npx -y ${q} 快速接入 npm MCP 包`,
      },
    };
  }

  const ghMatch = q.match(OWNER_REPO_RE);
  if (ghMatch && !q.startsWith("@")) {
    const [, owner, rawRepo] = ghMatch;
    const repo = rawRepo.replace(/\.git$/i, "");
    const id = slugifyPresetId(repo);
    return {
      id,
      name: titleFromSlug(id),
      source: "smart",
      transport: "stdio",
      command: "npx",
      args: ["-y", `github:${owner}/${repo}`],
      env: {},
      repoUrl: `https://github.com/${owner}/${repo}`,
      description: {
        en: `GitHub repository ${owner}/${repo} (customize npx/uvx in form)`,
        "zh-CN": `识别到 GitHub 仓库 ${owner}/${repo}（可在表单切换 npx / uvx）`,
      },
    };
  }

  return null;
}

/**
 * Search local featured presets + live Official MCP Registry with bounded TTL cache.
 */
export async function searchMcpCatalog(
  query,
  { limit = 18, includeRemote = true, fetchImpl = fetch, baseUrl = OFFICIAL_REGISTRY_BASE } = {},
) {
  const q = String(query ?? "").trim();
  const smartMatch = resolveSmartMcpInput(q);

  const featured = MCP_PRESETS.map((p) => ({ ...p, source: "featured" }));
  const localMatches = q
    ? featured
        .map((item) => ({ item, score: rankCatalogItem(item, q) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item)
    : featured;

  if (!includeRemote) {
    return {
      query: q,
      smartMatch,
      presets: localMatches,
      items: [],
      offline: false,
      cached: false,
    };
  }

  const cacheKey = `${baseUrl}|${q.toLowerCase()}|${limit}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.data, presets: localMatches, cached: true };
  }

  let items = [];
  let offline = false;
  let errorMessage = "";

  try {
    const url = new URL(baseUrl);
    const searchTerm = q && !smartMatch ? q : smartMatch?.id ?? "";
    if (searchTerm) {
      url.searchParams.set("search", searchTerm);
    }
    const fetchLimit = Math.min(Math.max(limit * 3, 40), 100);
    url.searchParams.set("limit", String(fetchLimit));
    url.searchParams.set("version", "latest");

    const res = await fetchImpl(url.href, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": `codexhost-mcp-gateway/${PLUGIN_VERSION}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`Registry HTTP ${res.status}`);
    }
    const json = await readBoundedJson(res, MAX_REGISTRY_RESPONSE_BYTES);
    const rawList = Array.isArray(json?.servers)
      ? json.servers
      : Array.isArray(json?.items)
        ? json.items
        : Array.isArray(json)
          ? json
          : [];

    const seenKeys = new Set(localMatches.map((p) => dedupeKeyForItem(p)).filter(Boolean));
    const scored = [];
    for (const raw of rawList) {
      const status = raw?._meta?.["io.modelcontextprotocol.registry/official"]?.status;
      if (status && status !== "active") continue;
      const normalized = normalizeRegistryServer(raw);
      if (!normalized) continue;
      const key = dedupeKeyForItem(normalized) || `${normalized.id}:${normalized.registryName || ""}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const score = searchTerm ? rankCatalogItem(normalized, searchTerm) : 10;
      scored.push({ item: normalized, score });
    }
    if (searchTerm) {
      scored.sort((a, b) => b.score - a.score);
    }
    items = scored.slice(0, Math.min(Math.max(1, limit), 30)).map((entry) => entry.item);
  } catch (err) {
    offline = true;
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  const payload = {
    query: q,
    smartMatch,
    presets: localMatches,
    items,
    offline,
    ...(errorMessage ? { errorMessage } : {}),
  };

  if (!offline) {
    searchCache.set(cacheKey, { data: payload, at: Date.now() });
    if (searchCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = searchCache.keys().next().value;
      searchCache.delete(oldestKey);
    }
  }

  return { ...payload, cached: false };
}

export function clearRegistryCache() {
  searchCache.clear();
}
