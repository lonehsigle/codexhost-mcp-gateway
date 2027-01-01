/**
 * Zero-dependency RSS 2.0 / Atom 1.0 / JSON Feed 1.1 + Reddit JSON aggregation engine.
 *
 * Design principles:
 * - Pure Node 22 ESM, zero external packages.
 * - On-demand fetch with bounded HTTP reads & short-lived in-memory TTL cache (no local article DB).
 * - Category-scoped execution support so `/mcp/c/<slug>` endpoints enforce strict category isolation.
 * - SSRF guard for item detail fetching (blocks private/loopback/link-local hosts & redirects).
 */

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { resolveEnvPlaceholders } from "../shared/models.mjs";
import { readBoundedText } from "./http-utils.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const DEFAULT_FEED_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_SEC = 600;
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_ITEM_DETAIL_BYTES = 1024 * 1024;
const MAX_KNOWN_ITEMS = 2_000;
const MAX_FEED_CACHE_ENTRIES = 200;
const MAX_REDIRECTS = 5;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

export const DEFAULT_RSS_USER_AGENT = `Mozilla/5.0 (compatible; CodexHost-MCP-Gateway/${PLUGIN_VERSION}; +https://github.com/lonehsigle/codexhost-mcp-gateway)`;
export const DEFAULT_REDDIT_USER_AGENT = `macos:codexhost-mcp-gateway:v${PLUGIN_VERSION} (by /u/codexhost_reader)`;

export const RSS_PRESETS = [
  {
    id: "reddit-programming",
    name: "Reddit r/programming",
    url: "https://www.reddit.com/r/programming/top/.rss?t=day",
    category: "dev",
    tags: ["reddit", "programming", "dev"],
    redditJsonMode: true,
    description: {
      en: "Daily top software engineering links and discussions from r/programming",
      "zh-CN": "Reddit r/programming 每日热门软件工程资讯与讨论",
    },
  },
  {
    id: "reddit-localllama",
    name: "Reddit r/LocalLLaMA",
    url: "https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day",
    category: "ai",
    tags: ["reddit", "ai", "llm"],
    redditJsonMode: true,
    description: {
      en: "Daily top local LLM, open-weight models, inference & quantization discussions",
      "zh-CN": "Reddit r/LocalLLaMA 开源大模型、推理与量化每日热帖",
    },
  },
  {
    id: "reddit-machinelearning",
    name: "Reddit r/MachineLearning",
    url: "https://www.reddit.com/r/MachineLearning/top/.rss?t=day",
    category: "ai",
    tags: ["reddit", "ai", "ml"],
    redditJsonMode: true,
    description: {
      en: "Daily top papers, research debates, and ML engineering posts",
      "zh-CN": "Reddit r/MachineLearning 机器学习论文与研究讨论热帖",
    },
  },
  {
    id: "reddit-experienceddevs",
    name: "Reddit r/ExperiencedDevs",
    url: "https://www.reddit.com/r/ExperiencedDevs/top/.rss?t=day",
    category: "dev",
    tags: ["reddit", "engineering", "career"],
    redditJsonMode: true,
    description: {
      en: "Architecture, engineering culture, and senior developer discussions",
      "zh-CN": "Reddit r/ExperiencedDevs 资深工程师架构与团队实践讨论",
    },
  },
  {
    id: "reddit-askreddit",
    name: "Reddit r/AskReddit",
    url: "https://www.reddit.com/r/AskReddit/top/.rss?t=day",
    category: "community",
    tags: ["reddit", "community"],
    redditJsonMode: true,
    description: {
      en: "Daily top AskReddit community Q&A threads",
      "zh-CN": "Reddit r/AskReddit 每日高赞趣闻与社区问答",
    },
  },
  {
    id: "hackernews-frontpage",
    name: "Hacker News Frontpage",
    url: "https://hnrss.org/frontpage",
    category: "tech",
    tags: ["hn", "tech", "startups"],
    redditJsonMode: false,
    description: {
      en: "Current Hacker News frontpage stories via hnrss.org",
      "zh-CN": "Hacker News 首页热门科技与创业资讯",
    },
  },
  {
    id: "github-blog",
    name: "The GitHub Blog",
    url: "https://github.blog/feed/",
    category: "dev",
    tags: ["github", "dev", "engineering"],
    redditJsonMode: false,
    description: {
      en: "Official GitHub engineering, security, and product announcements",
      "zh-CN": "GitHub 官方工程博客与产品更新公告",
    },
  },
  {
    id: "simon-willison",
    name: "Simon Willison's Weblog",
    url: "https://simonwillison.net/atom/everything/",
    category: "ai",
    tags: ["ai", "python", "blog"],
    redditJsonMode: false,
    description: {
      en: "Practical AI engineering, LLM tools, SQLite & Python insights",
      "zh-CN": "Simon Willison 个人博客：AI 工程实践、LLM 工具与开发洞察",
    },
  },
  {
    id: "openai-news",
    name: "OpenAI News",
    url: "https://openai.com/news/rss.xml",
    category: "ai",
    tags: ["ai", "openai", "news"],
    redditJsonMode: false,
    description: {
      en: "Official OpenAI product releases and research updates",
      "zh-CN": "OpenAI 官方发布与研究动态",
    },
  },
  {
    id: "cloudflare-blog",
    name: "Cloudflare Blog",
    url: "https://blog.cloudflare.com/rss/",
    category: "infra",
    tags: ["infra", "network", "security"],
    redditJsonMode: false,
    description: {
      en: "Deep dives into networking, distributed systems, and internet security",
      "zh-CN": "Cloudflare 工程博客：网络、分布式系统与安全深度文章",
    },
  },
  {
    id: "ruanyifeng-weekly",
    name: "阮一峰的网络日志",
    url: "https://www.ruanyifeng.com/blog/atom.xml",
    category: "tech",
    tags: ["zh", "weekly", "tech"],
    redditJsonMode: false,
    description: {
      en: "Ruan Yifeng's tech blog & weekly developer newsletter",
      "zh-CN": "阮一峰技术博客与科技爱好者周刊",
    },
  },
  {
    id: "v2ex-tech",
    name: "V2EX 最新主题",
    url: "https://www.v2ex.com/index.xml",
    category: "community",
    tags: ["zh", "v2ex", "dev"],
    redditJsonMode: false,
    description: {
      en: "Latest developer & creator topics from V2EX",
      "zh-CN": "V2EX 创意与开发者社区最新主题",
    },
  },
];

// ---------- Entity Decoding & HTML Cleaning ----------

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "—",
  hellip: "...",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
};

export function decodeEntities(raw) {
  return String(raw ?? "").replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : full;
  });
}

export function stripHtmlToText(raw, maxChars = 0) {
  let text = String(raw ?? "");
  if (!text) return "";
  text = text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Decode once before stripping in case HTML tags themselves were entity-escaped (common in RSS/Atom)
  if (/&lt;[a-z!/]/i.test(text)) {
    text = decodeEntities(text);
  }
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
  text = text.replace(/<(?:br|hr)\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|pre)>/gi, "\n");
  text = text.replace(/<\/(?:td|th)>/gi, " ");
  text = text.replace(/<[^>]+>/g, "");
  text = decodeEntities(text);
  text = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (maxChars > 0 && text.length > maxChars) {
    return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return text;
}

function normalizeIsoDate(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = String(raw).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function safeTimestamp(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

// ---------- Lightweight Zero-Dependency XML Helpers ----------

function unwrapXmlValue(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const withoutCdata = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(withoutCdata).trim();
}

function extractFirstTagText(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
    const m = block.match(re);
    if (m && m[1] !== undefined) {
      const val = unwrapXmlValue(m[1]);
      if (val) return val;
    }
  }
  return "";
}

function extractTagBlocks(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  const blocks = [];
  for (const m of xml.matchAll(re)) {
    blocks.push(m[1]);
  }
  return blocks;
}

function parseXmlAttrs(attrString) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of String(attrString ?? "").matchAll(re)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function extractAtomLink(block) {
  const links = [];
  const re = /<link\b([^>]*?)(?:\/>|>([\s\S]*?)<\/link>)/gi;
  for (const m of block.matchAll(re)) {
    const attrs = parseXmlAttrs(m[1] || "");
    const href = (attrs.href || unwrapXmlValue(m[2] || "")).trim();
    if (!href) continue;
    links.push({
      href,
      rel: (attrs.rel || "alternate").toLowerCase(),
      type: (attrs.type || "").toLowerCase(),
    });
  }
  const preferred =
    links.find((l) => l.rel === "alternate" && (!l.type || l.type.includes("html"))) ||
    links.find((l) => l.rel === "alternate") ||
    links.find((l) => l.rel !== "self" && l.rel !== "hub") ||
    links[0];
  return preferred?.href || "";
}

function extractAtomCategories(block) {
  const tags = [];
  const seen = new Set();
  for (const m of block.matchAll(/<category\b([^>]*?)(?:\/>|>([\s\S]*?)<\/category>)/gi)) {
    const attrs = parseXmlAttrs(m[1] || "");
    const val = (attrs.label || attrs.term || unwrapXmlValue(m[2] || "")).trim();
    if (val && !seen.has(val.toLowerCase())) {
      seen.add(val.toLowerCase());
      tags.push(val);
    }
  }
  return tags;
}

function extractRssCategories(block) {
  const tags = [];
  const seen = new Set();
  for (const m of block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi)) {
    const val = stripHtmlToText(m[1]).trim();
    if (val && !seen.has(val.toLowerCase())) {
      seen.add(val.toLowerCase());
      tags.push(val);
    }
  }
  return tags;
}

function resolveItemUrl(rawLink, baseUrl) {
  const trimmed = String(rawLink ?? "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed, baseUrl || undefined).href;
  } catch {
    return trimmed;
  }
}

// ---------- Multi-Format Feed Parser ----------

export function parseFeedDocument(rawText, { baseUrl = "", summaryMaxChars = 360 } = {}) {
  const text = String(rawText ?? "").trim();
  if (!text) {
    throw new Error("Empty feed response");
  }

  // 1. JSON formats (JSON Feed 1.0/1.1 OR Reddit Listing JSON)
  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === "object") {
      // Reddit Listing JSON (`{ kind: "Listing", data: { children: [...] } }`)
      if (parsed.kind === "Listing" && Array.isArray(parsed.data?.children)) {
        const items = [];
        let firstSubreddit = "";
        for (const child of parsed.data.children) {
          const d = child?.data;
          if (!d || typeof d !== "object") continue;
          if (!firstSubreddit && d.subreddit_name_prefixed) {
            firstSubreddit = String(d.subreddit_name_prefixed);
          }
          const permalink = d.permalink ? resolveItemUrl(d.permalink, "https://www.reddit.com") : "";
          const externalUrl =
            typeof d.url_overridden_by_dest === "string" && d.url_overridden_by_dest
              ? d.url_overridden_by_dest
              : typeof d.url === "string" && d.url !== permalink
                ? d.url
                : "";
          const rawBody = d.selftext || "";
          const summary = stripHtmlToText(rawBody, summaryMaxChars);
          const tags = [];
          if (d.subreddit_name_prefixed) tags.push(String(d.subreddit_name_prefixed));
          if (d.link_flair_text) tags.push(decodeEntities(String(d.link_flair_text)).trim());
          items.push({
            id: String(d.id || d.name || permalink || ""),
            title: decodeEntities(String(d.title || "(untitled)")).trim(),
            url: permalink || resolveItemUrl(d.url || "", "https://www.reddit.com"),
            ...(externalUrl && externalUrl !== permalink ? { externalUrl } : {}),
            publishedAt: normalizeIsoDate(d.created_utc),
            author: d.author ? `u/${d.author}` : "",
            summary,
            tags: tags.filter(Boolean),
            meta: {
              score: Number.isFinite(Number(d.score)) ? Number(d.score) : undefined,
              numComments: Number.isFinite(Number(d.num_comments)) ? Number(d.num_comments) : undefined,
              flair: d.link_flair_text ? decodeEntities(String(d.link_flair_text)).trim() : undefined,
              subreddit: d.subreddit_name_prefixed || undefined,
            },
          });
        }
        return {
          format: "reddit-json",
          title: firstSubreddit ? `Reddit ${firstSubreddit}` : "Reddit Feed",
          items,
        };
      }

      // JSON Feed 1.0 / 1.1
      if (Array.isArray(parsed.items)) {
        const items = parsed.items.map((item, idx) => {
          const rawSummary = item.summary || item.content_text || item.content_html || "";
          const author =
            item.author?.name ||
            (Array.isArray(item.authors) ? item.authors.map((a) => a?.name).filter(Boolean).join(", ") : "") ||
            "";
          return {
            id: String(item.id || item.url || `item_${idx}`),
            title: stripHtmlToText(item.title || "(untitled)"),
            url: resolveItemUrl(item.url || item.external_url || "", baseUrl),
            publishedAt: normalizeIsoDate(item.date_published || item.date_modified),
            author: String(author).trim(),
            summary: stripHtmlToText(rawSummary, summaryMaxChars),
            tags: Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean) : [],
          };
        });
        return {
          format: "jsonfeed",
          title: stripHtmlToText(parsed.title || ""),
          items,
        };
      }
    }
  }

  // Strip XML comments to avoid matching commented-out tags
  const xml = text.replace(/<!--[\s\S]*?-->/g, "");

  // 2. Atom 1.0 (`<feed ...><entry>...</entry></feed>`)
  if (/<feed(?:\s[^>]*)?>/i.test(xml) && (/<entry(?:\s[^>]*)?>/i.test(xml) || /xmlns[^>]*atom/i.test(xml))) {
    const firstEntryIdx = xml.search(/<entry(?:\s[^>]*)?>/i);
    const headerPart = firstEntryIdx >= 0 ? xml.slice(0, firstEntryIdx) : xml;
    const feedTitle = stripHtmlToText(extractFirstTagText(headerPart, ["title"]));
    const entries = extractTagBlocks(xml, "entry");
    const items = entries.map((entry, idx) => {
      const title = stripHtmlToText(extractFirstTagText(entry, ["title"])) || "(untitled)";
      const link = resolveItemUrl(extractAtomLink(entry), baseUrl);
      const id = extractFirstTagText(entry, ["id"]) || link || `entry_${idx}`;
      const publishedAt = normalizeIsoDate(extractFirstTagText(entry, ["published", "updated"]));
      const authorBlock = extractFirstTagText(entry, ["author"]);
      const author = stripHtmlToText(
        extractFirstTagText(authorBlock, ["name"]) || authorBlock || extractFirstTagText(entry, ["dc:creator"]),
      );
      const rawContent = extractFirstTagText(entry, ["summary", "content"]);
      const summary = stripHtmlToText(rawContent, summaryMaxChars);
      const tags = extractAtomCategories(entry);
      return {
        id,
        title,
        url: link,
        publishedAt,
        author,
        summary,
        tags,
      };
    });
    return {
      format: "atom",
      title: feedTitle,
      items,
    };
  }

  // 3. RSS 2.0 / RDF RSS 1.0 (`<rss>`, `<channel>`, `<item>`)
  if (/<rss(?:\s[^>]*)?>/i.test(xml) || /<channel(?:\s[^>]*)?>/i.test(xml) || /<item(?:\s[^>]*)?>/i.test(xml)) {
    const firstItemIdx = xml.search(/<item(?:\s[^>]*)?>/i);
    const headerPart = firstItemIdx >= 0 ? xml.slice(0, firstItemIdx) : xml;
    const feedTitle = stripHtmlToText(extractFirstTagText(headerPart, ["title"]));
    const itemBlocks = extractTagBlocks(xml, "item");
    const items = itemBlocks.map((itemXml, idx) => {
      const title = stripHtmlToText(extractFirstTagText(itemXml, ["title"])) || "(untitled)";
      const link = resolveItemUrl(
        extractFirstTagText(itemXml, ["link"]) || extractAtomLink(itemXml),
        baseUrl,
      );
      const id = extractFirstTagText(itemXml, ["guid", "id"]) || link || `item_${idx}`;
      const publishedAt = normalizeIsoDate(
        extractFirstTagText(itemXml, ["pubDate", "dc:date", "published", "updated"]),
      );
      const author = stripHtmlToText(extractFirstTagText(itemXml, ["dc:creator", "author", "creator"]));
      const rawDesc = extractFirstTagText(itemXml, ["description", "content:encoded", "summary", "content"]);
      const summary = stripHtmlToText(rawDesc, summaryMaxChars);
      const tags = extractRssCategories(itemXml);
      return {
        id,
        title,
        url: link,
        publishedAt,
        author,
        summary,
        tags,
      };
    });
    return {
      format: "rss",
      title: feedTitle,
      items,
    };
  }

  throw new Error("Unrecognized feed format (expected RSS 2.0, Atom 1.0, JSON Feed, or Reddit JSON)");
}

// ---------- Reddit Helpers ----------

export function isRedditHostname(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  return h === "reddit.com" || h.endsWith(".reddit.com");
}

export function deriveRedditJsonUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl ?? "").trim());
  } catch {
    return null;
  }
  if (!isRedditHostname(u.hostname)) return null;
  const pathname = u.pathname;
  if (/\.json$/i.test(pathname)) {
    u.searchParams.set("raw_json", "1");
    return u.href;
  }
  if (/\.rss$/i.test(pathname)) {
    u.pathname = pathname.replace(/\.rss$/i, ".json");
    u.searchParams.set("raw_json", "1");
    return u.href;
  }
  if (/^\/(?:r|u|user)\/[^/]+/i.test(pathname) || pathname === "/" || /^\/(?:hot|new|top|rising)\/?$/i.test(pathname)) {
    u.pathname = `${pathname.replace(/\/+$/, "")}.json`;
    u.searchParams.set("raw_json", "1");
    return u.href;
  }
  return null;
}

export function isRedditPostUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? "").trim());
    return isRedditHostname(u.hostname) && /^\/r\/[^/]+\/comments\/[^/]+/i.test(u.pathname);
  } catch {
    return false;
  }
}

// ---------- SSRF Guard for Feed & Item Fetching ----------

function getCanonicalOrigin(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin.toLowerCase();
  } catch {
    return "";
  }
}

function isLocalHostname(host) {
  const clean = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    !clean ||
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal")
  );
}

function isPrivateOrLocalIpv4Octets(a, b, c, d) {
  if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // Private (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // Private (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast / reserved / broadcast
  return false;
}

function expandIpv6ToHeptets(rawIp) {
  const noZone = String(rawIp ?? "").trim().toLowerCase().split("%")[0];
  if (!noZone) return null;

  let normalized = noZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Part = normalized.slice(lastColon + 1);
    const octets = v4Part.split(".").map((s) => (/^\d+$/.test(s) ? Number(s) : NaN));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = normalized.split("::");
  if (dblParts.length > 2) return null;

  let groups;
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(":") : [];
    const right = dblParts[1] ? dblParts[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }

  const heptets = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    heptets.push(parseInt(g, 16));
  }
  return heptets;
}

function isPrivateOrLocalIp(ip) {
  const clean = String(ip ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!clean) return true;
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4) return true;
    return isPrivateOrLocalIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (version === 6) {
    const h = expandIpv6ToHeptets(clean);
    if (!h) return true;
    const isAllZero = h.every((v) => v === 0);
    if (isAllZero) return true; // ::
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true; // ::1 loopback
    }
    // IPv4-mapped ::ffff:0:0/96 (handles both ::ffff:127.0.0.1 and WHATWG hex ::ffff:7f00:1)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return isPrivateOrLocalIpv4Octets((h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff);
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isPrivateOrLocalIpv4Octets((h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff);
    }
    // Deprecated IPv4-compatible ::/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return true;
    }
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isPrivateOrLocalIpv4Octets((h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff);
    }
    // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 1) return true;
    // 6to4 2002::/16 (embeds IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      return isPrivateOrLocalIpv4Octets((h[1] >> 8) & 0xff, h[1] & 0xff, (h[2] >> 8) & 0xff, h[2] & 0xff);
    }
    // Teredo 2001:0000::/32
    if (h[0] === 0x2001 && h[1] === 0x0000) return true;
    // Discard-only 100::/64
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // Documentation 2001:db8::/32 & Benchmarking 2001:2::/48
    if (h[0] === 0x2001 && (h[1] === 0x0db8 || (h[1] === 0x0002 && h[2] === 0))) return true;
    // Unique local fc00::/7
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 & deprecated site-local fec0::/10
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((h[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true; // Fail closed on unrecognized IP syntax
}

async function resolveAndValidateUrl(rawUrl, { allowOrigins = new Set(), allowHostnames = new Set() } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl ?? "").trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${u.protocol}`);
  }
  const origin = u.origin.toLowerCase();
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (allowOrigins.has(origin) || allowHostnames.has(host)) {
    return { url: u, isExplicitlyAllowed: true, pinnedRecords: null };
  }
  if (isLocalHostname(host)) {
    throw new Error(`Blocked local/internal hostname: ${host}`);
  }
  const ipVersion = net.isIP(host);
  if (ipVersion) {
    if (isPrivateOrLocalIp(host)) {
      throw new Error(`Blocked private/loopback IP address: ${host}`);
    }
    return { url: u, isExplicitlyAllowed: false, pinnedRecords: [{ address: host, family: ipVersion }] };
  }
  let records = [];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    // Allow DNS error to surface cleanly during connection instead of masking it
    return { url: u, isExplicitlyAllowed: false, pinnedRecords: null };
  }
  for (const rec of records) {
    if (isPrivateOrLocalIp(rec.address)) {
      throw new Error(`Blocked DNS resolution to private/loopback address for host: ${host}`);
    }
  }
  return { url: u, isExplicitlyAllowed: false, pinnedRecords: records.length > 0 ? records : null };
}

export async function assertSafePublicUrl(rawUrl, { allowOrigins = new Set(), allowHostnames = new Set() } = {}) {
  const { url } = await resolveAndValidateUrl(rawUrl, { allowOrigins, allowHostnames });
  return url;
}

function nodeStreamToWebBody(stream, onCancel) {
  return new ReadableStream({
    start(controller) {
      let closed = false;
      const finish = () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Ignore
          }
        }
      };
      const fail = (err) => {
        if (!closed) {
          closed = true;
          try {
            controller.error(err);
          } catch {
            // Ignore
          }
        }
      };
      stream.on("data", (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            stream.pause();
          }
        } catch {
          closed = true;
          onCancel?.();
        }
      });
      stream.on("end", finish);
      stream.on("close", finish);
      stream.on("error", fail);
    },
    pull() {
      stream.resume();
    },
    cancel() {
      onCancel?.();
    },
  });
}

function stripCrossOriginHeaders(headers, customHeaderKeys = new Set()) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (SENSITIVE_REDIRECT_HEADERS.has(lower) || customHeaderKeys.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function performPinnedRequest(parsedUrl, { headers, timeoutMs, pinnedRecords, isExplicitlyAllowed }) {
  const isHttps = parsedUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const reqHeaders = { ...(headers || {}) };
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "accept-encoding")) {
    reqHeaders["Accept-Encoding"] = "gzip, deflate, br";
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const signal = AbortSignal.timeout(timeoutMs);
    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: host,
        port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname || "/"}${parsedUrl.search || ""}`,
        method: "GET",
        headers: reqHeaders,
        signal,
        ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
        lookup: (hostname, opts, cb) => {
          const callback = typeof opts === "function" ? opts : cb;
          const options = typeof opts === "function" ? {} : opts || {};
          if (pinnedRecords && pinnedRecords.length > 0) {
            if (options.all) {
              callback(null, pinnedRecords.map((r) => ({ address: r.address, family: r.family })));
            } else {
              callback(null, pinnedRecords[0].address, pinnedRecords[0].family);
            }
            return;
          }
          dns.lookup(hostname, { all: true, verbatim: true }).then(
            (recs) => {
              if (!isExplicitlyAllowed) {
                for (const rec of recs) {
                  if (isPrivateOrLocalIp(rec.address)) {
                    callback(new Error(`Blocked DNS resolution to private/loopback address for host: ${hostname}`));
                    return;
                  }
                }
              }
              if (options.all) {
                callback(null, recs);
              } else if (recs[0]) {
                callback(null, recs[0].address, recs[0].family);
              } else {
                callback(new Error(`DNS resolution returned no records for host: ${hostname}`));
              }
            },
            (err) => callback(err),
          );
        },
      },
      (rawRes) => {
        if (settled) {
          rawRes.destroy();
          return;
        }
        settled = true;
        const status = rawRes.statusCode || 0;
        const statusText = rawRes.statusMessage || "";
        const enc = String(rawRes.headers["content-encoding"] || "")
          .split(",")[0]
          .trim()
          .toLowerCase();

        let bodyStream = rawRes;
        let decompressor = null;
        if (status >= 200 && status !== 204 && status !== 304 && (enc === "gzip" || enc === "x-gzip" || enc === "deflate" || enc === "br")) {
          decompressor =
            enc === "br"
              ? zlib.createBrotliDecompress()
              : enc === "deflate"
                ? zlib.createInflate()
                : zlib.createGunzip();
          rawRes.on("error", (err) => decompressor.destroy(err));
          rawRes.pipe(decompressor);
          bodyStream = decompressor;
        }

        const cancelAll = () => {
          try {
            decompressor?.destroy();
          } catch {
            // Ignore
          }
          try {
            rawRes.destroy();
          } catch {
            // Ignore
          }
          try {
            req.destroy();
          } catch {
            // Ignore
          }
        };

        const headerAccessor = {
          get(name) {
            const val = rawRes.headers[String(name ?? "").toLowerCase()];
            if (val === undefined) return null;
            return Array.isArray(val) ? val.join(", ") : String(val);
          },
        };

        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText,
          url: parsedUrl.href,
          headers: headerAccessor,
          body: nodeStreamToWebBody(bodyStream, cancelAll),
        });
      },
    );

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

async function fetchWithSafeRedirects(
  rawUrl,
  {
    headers,
    timeoutMs,
    allowOrigins = new Set(),
    allowHostnames = new Set(),
    customHeaderKeys = new Set(),
    proxyFetch = null,
    getProxyInfo = null,
  },
) {
  let currentUrl = String(rawUrl);
  let currentHeaders = { ...(headers || {}) };
  const initialOrigin = getCanonicalOrigin(currentUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { url: parsed, isExplicitlyAllowed, pinnedRecords } = await resolveAndValidateUrl(currentUrl, {
      allowOrigins,
      allowHostnames,
    });
    if (hop > 0 && parsed.origin.toLowerCase() !== initialOrigin) {
      currentHeaders = stripCrossOriginHeaders(currentHeaders, customHeaderKeys);
    }
    const proxyInfo = typeof getProxyInfo === "function" ? getProxyInfo() : null;
    const useProxy = Boolean(
      typeof proxyFetch === "function" &&
        proxyInfo?.active &&
        proxyInfo.proxyUrl &&
        !isExplicitlyAllowed,
    );
    const res = useProxy
      ? await proxyFetch(parsed.href, {
          method: "GET",
          headers: currentHeaders,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await performPinnedRequest(parsed, {
          headers: currentHeaders,
          timeoutMs,
          pinnedRecords,
          isExplicitlyAllowed,
        });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel?.().catch(() => {});
      if (!location) {
        throw new Error(`HTTP ${res.status} redirect without Location header`);
      }
      const nextUrl = new URL(location, parsed.href);
      if (nextUrl.origin.toLowerCase() !== parsed.origin.toLowerCase()) {
        currentHeaders = stripCrossOriginHeaders(currentHeaders, customHeaderKeys);
      }
      currentUrl = nextUrl.href;
      continue;
    }
    return { res, finalUrl: parsed.href };
  }
  throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
}

function getCustomHeaderKeys(feed) {
  const keys = new Set();
  if (feed?.headers && typeof feed.headers === "object") {
    for (const k of Object.keys(feed.headers)) {
      const clean = String(k).trim().toLowerCase();
      if (clean) keys.add(clean);
    }
  }
  return keys;
}

function buildFeedHeaders(feed, targetUrl, runtimeEnv = process.env, { includeCustomHeaders = true } = {}) {
  const resolvedHeaders = {};
  if (includeCustomHeaders && feed?.headers && typeof feed.headers === "object") {
    for (const [k, v] of Object.entries(feed.headers)) {
      const key = String(k).trim();
      if (!key) continue;
      resolvedHeaders[key] = resolveEnvPlaceholders(String(v ?? ""), runtimeEnv);
    }
  }
  const hasUa = Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === "user-agent");
  const customUa = includeCustomHeaders ? resolveEnvPlaceholders(String(feed?.userAgent ?? "").trim(), runtimeEnv) : "";
  let targetHost = "";
  try {
    targetHost = new URL(targetUrl).hostname;
  } catch {
    // Ignore
  }
  if (customUa) {
    resolvedHeaders["User-Agent"] = customUa;
  } else if (!hasUa) {
    resolvedHeaders["User-Agent"] = isRedditHostname(targetHost)
      ? DEFAULT_REDDIT_USER_AGENT
      : DEFAULT_RSS_USER_AGENT;
  }
  const hasAccept = Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === "accept");
  if (!hasAccept) {
    resolvedHeaders.Accept =
      "application/feed+json, application/json, application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5";
  }
  return resolvedHeaders;
}

function extractReadableHtmlArticle(html, maxChars = 8_000) {
  const src = String(html ?? "");
  const titleMatch = src.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtmlToText(titleMatch[1]) : "";
  const articleMatch = src.match(/<article(?:\s[^>]*)?>([\s\S]*?)<\/article>/i);
  const mainMatch = !articleMatch ? src.match(/<main(?:\s[^>]*)?>([\s\S]*?)<\/main>/i) : null;
  const bodyMatch = !articleMatch && !mainMatch ? src.match(/<body(?:\s[^>]*)?>([\s\S]*?)<\/body>/i) : null;
  const region = articleMatch?.[1] || mainMatch?.[1] || bodyMatch?.[1] || src;
  return {
    title,
    content: stripHtmlToText(region, maxChars),
  };
}

function parseRedditPostDetail(rawJson, { includeComments = true, maxComments = 15, maxChars = 8_000 } = {}) {
  const parsed = JSON.parse(rawJson);
  if (!Array.isArray(parsed) || !parsed[0]?.data?.children?.[0]?.data) {
    throw new Error("Unexpected Reddit post JSON structure");
  }
  const post = parsed[0].data.children[0].data;
  const result = {
    sourceType: "reddit-post",
    title: decodeEntities(String(post.title || "")).trim(),
    subreddit: post.subreddit_name_prefixed || "",
    author: post.author ? `u/${post.author}` : "",
    publishedAt: normalizeIsoDate(post.created_utc),
    url: post.permalink ? resolveItemUrl(post.permalink, "https://www.reddit.com") : "",
    externalUrl:
      typeof post.url_overridden_by_dest === "string" && post.url_overridden_by_dest
        ? post.url_overridden_by_dest
        : undefined,
    score: Number.isFinite(Number(post.score)) ? Number(post.score) : undefined,
    upvoteRatio: Number.isFinite(Number(post.upvote_ratio)) ? Number(post.upvote_ratio) : undefined,
    numComments: Number.isFinite(Number(post.num_comments)) ? Number(post.num_comments) : undefined,
    flair: post.link_flair_text ? decodeEntities(String(post.link_flair_text)).trim() : undefined,
    content: stripHtmlToText(post.selftext || "", maxChars),
    comments: [],
  };

  if (includeComments && Array.isArray(parsed[1]?.data?.children)) {
    const limit = Math.min(Math.max(Number(maxComments) || 15, 1), 40);
    for (const child of parsed[1].data.children) {
      if (result.comments.length >= limit) break;
      if (child?.kind !== "t1" || !child.data) continue;
      const c = child.data;
      const body = stripHtmlToText(c.body || "", 1_200);
      if (!body || body === "[deleted]" || body === "[removed]") continue;
      const topReplies = [];
      const replyChildren = c.replies?.data?.children;
      if (Array.isArray(replyChildren)) {
        for (const rChild of replyChildren) {
          if (topReplies.length >= 2) break;
          if (rChild?.kind !== "t1" || !rChild.data) continue;
          const rb = stripHtmlToText(rChild.data.body || "", 600);
          if (!rb || rb === "[deleted]" || rb === "[removed]") continue;
          topReplies.push({
            author: rChild.data.author ? `u/${rChild.data.author}` : "",
            score: Number.isFinite(Number(rChild.data.score)) ? Number(rChild.data.score) : undefined,
            body: rb,
          });
        }
      }
      result.comments.push({
        author: c.author ? `u/${c.author}` : "",
        score: Number.isFinite(Number(c.score)) ? Number(c.score) : undefined,
        publishedAt: normalizeIsoDate(c.created_utc),
        body,
        ...(topReplies.length > 0 ? { replies: topReplies } : {}),
      });
    }
  }
  return result;
}

// ---------- Stateful In-Memory Manager (TTL Cache + Known-Item Scope Index) ----------

export class RssManager {
  constructor({ runtimeEnv = process.env, fetchImpl = null, getProxyInfo = null } = {}) {
    this.runtimeEnv = runtimeEnv;
    this.proxyFetch = typeof fetchImpl === "function" ? fetchImpl : null;
    this.getProxyInfo = typeof getProxyInfo === "function" ? getProxyInfo : null;
    this.cache = new Map();
    this.knownItems = new Map();
  }

  evict(feedId) {
    if (feedId) this.cache.delete(feedId);
  }

  clear() {
    this.cache.clear();
    this.knownItems.clear();
  }

  #rememberItems(feed, items) {
    const now = Date.now();
    for (const item of items) {
      for (const candidateUrl of [item.url, item.externalUrl]) {
        const clean = String(candidateUrl ?? "").trim();
        if (!clean) continue;
        let normalized = clean;
        try {
          normalized = new URL(clean).href;
        } catch {
          // Keep raw string
        }
        const existing = this.knownItems.get(normalized);
        const feedIds = existing ? existing.feedIds : new Set();
        feedIds.add(feed.id);
        if (existing) this.knownItems.delete(normalized);
        this.knownItems.set(normalized, { feedIds, seenAt: now });
      }
    }
    while (this.knownItems.size > MAX_KNOWN_ITEMS) {
      const oldestKey = this.knownItems.keys().next().value;
      if (!oldestKey) break;
      this.knownItems.delete(oldestKey);
    }
  }

  #pruneCache(now = Date.now()) {
    for (const [key, entry] of this.cache.entries()) {
      if (!entry || entry.expiresAt <= now) {
        this.cache.delete(key);
      }
    }
    while (this.cache.size > MAX_FEED_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }
  }

  async fetchSingleFeed(feed, { forceRefresh = false, summaryMaxChars = 360 } = {}) {
    const now = Date.now();
    const rawTtl =
      feed.cacheTtlSec === undefined || feed.cacheTtlSec === null || feed.cacheTtlSec === ""
        ? DEFAULT_CACHE_TTL_SEC
        : Number(feed.cacheTtlSec);
    const ttlSec = Number.isFinite(rawTtl) ? Math.min(Math.max(rawTtl, 0), 86_400) : DEFAULT_CACHE_TTL_SEC;
    const cached = this.cache.get(feed.id);
    if (!forceRefresh && ttlSec > 0 && cached && cached.expiresAt > now) {
      const retrimmed =
        cached.summaryMaxChars === summaryMaxChars
          ? cached.items
          : cached.items.map((item) => ({
              ...item,
              summary:
                summaryMaxChars > 0 && item.summary.length > summaryMaxChars
                  ? `${item.summary.slice(0, Math.max(1, summaryMaxChars - 1)).trimEnd()}…`
                  : item.summary,
            }));
      return {
        format: cached.format,
        title: cached.title,
        items: retrimmed,
        fromCache: true,
        fetchedAt: cached.fetchedAt,
      };
    }

    const timeoutMs = Math.min(Math.max(Number(feed.timeoutMs) || DEFAULT_FEED_TIMEOUT_MS, 1_000), 120_000);
    const resolvedUrl = resolveEnvPlaceholders(String(feed.url ?? "").trim(), this.runtimeEnv);
    if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) {
      throw new Error(`Invalid RSS feed URL: ${resolvedUrl}`);
    }

    const attemptUrls = [];
    if (feed.redditJsonMode !== false) {
      const redditJson = deriveRedditJsonUrl(resolvedUrl);
      if (redditJson && redditJson !== resolvedUrl) {
        attemptUrls.push({ url: redditJson, isFallback: false });
      }
    }
    attemptUrls.push({ url: resolvedUrl, isFallback: attemptUrls.length > 0 });

    const customHeaderKeys = getCustomHeaderKeys(feed);
    let lastErr = null;
    for (const attempt of attemptUrls) {
      try {
        const headers = buildFeedHeaders(feed, attempt.url, this.runtimeEnv, { includeCustomHeaders: true });
        const initialOrigin = getCanonicalOrigin(attempt.url);
        const allowOrigins = new Set(initialOrigin ? [initialOrigin] : []);
        const { res, finalUrl } = await fetchWithSafeRedirects(attempt.url, {
          headers,
          timeoutMs,
          allowOrigins,
          customHeaderKeys,
          proxyFetch: this.proxyFetch,
          getProxyInfo: this.getProxyInfo,
        });
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const { text } = await readBoundedText(res, { maxBytes: MAX_FEED_BYTES, throwOnOverflow: false });
        const parsed = parseFeedDocument(text, {
          baseUrl: finalUrl || attempt.url,
          summaryMaxChars: Math.max(summaryMaxChars, 1_000),
        });
        const fetchedAt = new Date().toISOString();
        this.#rememberItems(feed, parsed.items);
        if (ttlSec > 0) {
          this.cache.delete(feed.id);
          this.cache.set(feed.id, {
            format: parsed.format,
            title: parsed.title,
            items: parsed.items,
            summaryMaxChars: Math.max(summaryMaxChars, 1_000),
            fetchedAt,
            expiresAt: Date.now() + ttlSec * 1000,
          });
          this.#pruneCache();
        }
        const trimmedItems = parsed.items.map((item) => ({
          ...item,
          summary:
            summaryMaxChars > 0 && item.summary.length > summaryMaxChars
              ? `${item.summary.slice(0, Math.max(1, summaryMaxChars - 1)).trimEnd()}…`
              : item.summary,
        }));
        return {
          format: parsed.format,
          title: parsed.title,
          items: trimmedItems,
          fromCache: false,
          fetchedAt,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("Failed to fetch RSS feed");
  }

  async probeFeed(feed) {
    const startedAt = Date.now();
    const res = await this.fetchSingleFeed(feed, { forceRefresh: true, summaryMaxChars: 240 });
    return {
      format: res.format,
      title: res.title,
      itemCount: res.items.length,
      durationMs: Date.now() - startedAt,
      sampleItems: res.items.slice(0, 5).map((item) => ({
        title: item.title,
        url: item.url,
        publishedAt: item.publishedAt,
        author: item.author,
        ...(item.meta ? { meta: item.meta } : {}),
      })),
    };
  }

  async fetchDigest(
    feeds,
    categoriesById,
    {
      query = "",
      sinceHours = 0,
      limitPerFeed = 8,
      maxItems = 30,
      summaryMaxChars = 360,
      includeSummary = true,
      forceRefresh = false,
    } = {},
  ) {
    const perFeedCap = Math.min(Math.max(Number(limitPerFeed) || 8, 1), 30);
    const totalCap = Math.min(Math.max(Number(maxItems) || 30, 1), 100);
    const summaryCap = includeSummary ? Math.min(Math.max(Number(summaryMaxChars) || 360, 40), 2_000) : 0;
    const cutoffMs = Number(sinceHours) > 0 ? Date.now() - Number(sinceHours) * 3_600_000 : 0;
    const queryLower = String(query ?? "").trim().toLowerCase();

    const queue = [...feeds];
    const concurrency = Math.min(4, Math.max(1, queue.length));
    const collected = [];
    const errors = [];
    let succeeded = 0;

    const worker = async () => {
      while (queue.length > 0) {
        const feed = queue.shift();
        if (!feed) break;
        const cat = feed.categoryId ? categoriesById.get(feed.categoryId) || null : null;
        try {
          const fetched = await this.fetchSingleFeed(feed, {
            forceRefresh: Boolean(forceRefresh),
            summaryMaxChars: summaryCap || 360,
          });
          succeeded += 1;
          let taken = 0;
          for (const item of fetched.items) {
            if (taken >= perFeedCap) break;
            if (cutoffMs > 0) {
              const ts = safeTimestamp(item.publishedAt);
              if (ts > 0 && ts < cutoffMs) continue;
            }
            if (queryLower) {
              const haystack = `${item.title} ${item.summary} ${item.author} ${(item.tags || []).join(" ")} ${feed.name}`.toLowerCase();
              if (!haystack.includes(queryLower)) continue;
            }
            collected.push({
              feedId: feed.id,
              feedName: feed.name,
              category: cat ? cat.slug : "uncategorized",
              title: item.title,
              url: item.url,
              ...(item.externalUrl ? { externalUrl: item.externalUrl } : {}),
              publishedAt: item.publishedAt,
              ...(item.author ? { author: item.author } : {}),
              ...(includeSummary && item.summary ? { summary: item.summary } : {}),
              ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
              ...(item.meta ? { meta: item.meta } : {}),
            });
            taken += 1;
          }
        } catch (err) {
          errors.push({
            feedId: feed.id,
            feedName: feed.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // Deduplicate by URL (fallback to title) and sort newest first
    const seen = new Set();
    const deduped = [];
    for (const item of collected) {
      const key = (item.url || `${item.feedId}:${item.title}`).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    deduped.sort((a, b) => safeTimestamp(b.publishedAt) - safeTimestamp(a.publishedAt));

    const items = deduped.slice(0, totalCap);
    return {
      feedsQueried: feeds.length,
      succeeded,
      failed: errors.length,
      totalMatched: deduped.length,
      returned: items.length,
      ...(errors.length > 0 ? { errors } : {}),
      items,
    };
  }

  async fetchItemDetail(
    rawUrl,
    scopedFeeds,
    { includeComments = true, maxComments = 15, maxChars = 8_000, pinnedCategoryId = undefined } = {},
  ) {
    const cleanUrl = String(rawUrl ?? "").trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new Error("A valid http(s) item URL is required");
    }

    const parsedTarget = new URL(cleanUrl);
    const normalizedTargetUrl = parsedTarget.href;
    const targetOrigin = parsedTarget.origin.toLowerCase();
    const targetHost = parsedTarget.hostname.toLowerCase().replace(/^\[|\]$/g, "");

    // Allow ONLY exact origins (protocol + host + port) explicitly configured in active scoped feeds
    const configuredOrigins = new Set();
    const configuredPublicHosts = new Set();
    const scopedFeedIds = new Set();
    const feedOriginById = new Map();
    for (const f of scopedFeeds) {
      scopedFeedIds.add(f.id);
      try {
        const resolvedFeedUrl = resolveEnvPlaceholders(String(f.url ?? "").trim(), this.runtimeEnv);
        const fu = new URL(resolvedFeedUrl);
        if (fu.protocol !== "http:" && fu.protocol !== "https:") continue;
        const fOrigin = fu.origin.toLowerCase();
        const fHost = fu.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        configuredOrigins.add(fOrigin);
        feedOriginById.set(f.id, fOrigin);
        if (!isLocalHostname(fHost) && !net.isIP(fHost)) {
          configuredPublicHosts.add(fHost);
        }
      } catch {
        // Ignore
      }
    }

    // Scope check: URL must come from a known item in scopedFeeds, or match an in-scope feed origin/subdomain
    // while NOT already known to belong exclusively to another category's feed.
    const known = this.knownItems.get(normalizedTargetUrl) || this.knownItems.get(cleanUrl);
    const knownFeedIds = known?.feedIds || null;
    const matchesKnownInScope = Boolean(knownFeedIds && [...knownFeedIds].some((id) => scopedFeedIds.has(id)));
    const knownBelongsOnlyOutsideScope = Boolean(knownFeedIds && knownFeedIds.size > 0 && !matchesKnownInScope);
    const matchesConfiguredScope =
      configuredOrigins.has(targetOrigin) ||
      (!isLocalHostname(targetHost) &&
        !net.isIP(targetHost) &&
        [...configuredPublicHosts].some((h) => h && (targetHost === h || targetHost.endsWith(`.${h}`))));

    if (pinnedCategoryId !== undefined) {
      if (knownBelongsOnlyOutsideScope) {
        throw new Error(
          `URL "${cleanUrl}" belongs to an RSS feed outside the active category scope and cannot be fetched from this category endpoint.`,
        );
      }
      if (!matchesKnownInScope && !matchesConfiguredScope) {
        throw new Error(
          `URL origin "${targetOrigin}" is outside the active category RSS scope. Fetch items with rss_fetch_feeds first or use a URL from this category's feeds.`,
        );
      }
    }

    // Verify public/safe destination (still allows explicitly configured feed origins such as local RSSHub on its exact port)
    await assertSafePublicUrl(normalizedTargetUrl, { allowOrigins: configuredOrigins });

    const matchedFeed =
      (knownFeedIds &&
        scopedFeeds.find((f) => knownFeedIds.has(f.id) && feedOriginById.get(f.id) === targetOrigin)) ||
      scopedFeeds.find((f) => feedOriginById.get(f.id) === targetOrigin) ||
      (knownFeedIds && scopedFeeds.find((f) => knownFeedIds.has(f.id))) ||
      {};

    // Only forward private feed custom headers when requesting the EXACT same origin as the feed URL
    const matchedFeedOrigin = matchedFeed.id ? feedOriginById.get(matchedFeed.id) || "" : "";
    const includeCustomHeaders = Boolean(matchedFeedOrigin && matchedFeedOrigin === targetOrigin);
    const customHeaderKeys = includeCustomHeaders ? getCustomHeaderKeys(matchedFeed) : new Set();

    const charLimit = Math.min(Math.max(Number(maxChars) || 8_000, 500), 24_000);
    const timeoutMs = Math.min(Math.max(Number(matchedFeed.timeoutMs) || DEFAULT_FEED_TIMEOUT_MS, 1_000), 120_000);

    // Reddit post thread JSON enrichment (post body + top comments)
    if (isRedditPostUrl(normalizedTargetUrl)) {
      const jsonUrl = new URL(normalizedTargetUrl);
      jsonUrl.pathname = `${jsonUrl.pathname.replace(/\/+$/, "")}.json`;
      jsonUrl.searchParams.set("raw_json", "1");
      jsonUrl.searchParams.set("limit", String(Math.min(Math.max(Number(maxComments) || 15, 1), 40)));
      try {
        const headers = buildFeedHeaders(matchedFeed, jsonUrl.href, this.runtimeEnv, { includeCustomHeaders });
        const { res } = await fetchWithSafeRedirects(jsonUrl.href, {
          headers,
          timeoutMs,
          allowOrigins: configuredOrigins,
          customHeaderKeys,
          proxyFetch: this.proxyFetch,
          getProxyInfo: this.getProxyInfo,
        });
        if (res.ok) {
          const { text } = await readBoundedText(res, { maxBytes: MAX_ITEM_DETAIL_BYTES, throwOnOverflow: false });
          return parseRedditPostDetail(text, {
            includeComments: includeComments !== false,
            maxComments,
            maxChars: charLimit,
          });
        }
        await res.body?.cancel?.().catch(() => {});
      } catch {
        // Fall through to standard HTML fetch
      }
    }

    const headers = buildFeedHeaders(matchedFeed, normalizedTargetUrl, this.runtimeEnv, { includeCustomHeaders });
    headers.Accept = "text/html, text/markdown, text/plain, application/json;q=0.8";
    const { res, finalUrl } = await fetchWithSafeRedirects(normalizedTargetUrl, {
      headers,
      timeoutMs,
      allowOrigins: configuredOrigins,
      customHeaderKeys,
      proxyFetch: this.proxyFetch,
      getProxyInfo: this.getProxyInfo,
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Failed to fetch item (HTTP ${res.status} ${res.statusText})`);
    }
    const { text, truncated } = await readBoundedText(res, {
      maxBytes: MAX_ITEM_DETAIL_BYTES,
      throwOnOverflow: false,
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      return {
        sourceType: "json",
        url: finalUrl,
        content: text.slice(0, charLimit),
        truncated: truncated || text.length > charLimit,
      };
    }
    if (ct.includes("text/plain") || ct.includes("text/markdown")) {
      return {
        sourceType: "text",
        url: finalUrl,
        content: text.slice(0, charLimit),
        truncated: truncated || text.length > charLimit,
      };
    }
    const extracted = extractReadableHtmlArticle(text, charLimit);
    return {
      sourceType: "article",
      url: finalUrl,
      title: extracted.title,
      content: extracted.content,
      truncated: truncated || extracted.content.endsWith("…"),
    };
  }
}
