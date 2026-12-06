/**
 * One-click AI client config synchronizer + custom AI target CRUD.
 *
 * Writes ONLY the single unified local gateway entry (root or chosen category) into
 * local AI clients while preserving unrelated settings, comments (TOML), and existing MCPs,
 * creating an automatic backup before every write.
 */

import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeToolName } from "../shared/models.mjs";
import { atomicWriteText, expandUserPath } from "./store.mjs";

export function getBuiltinAiTargets(home = os.homedir(), platform = process.platform) {
  const claudeDesktopPath =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
        : path.join(home, ".config", "Claude", "claude_desktop_config.json");

  const vscodePath =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
      : platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User", "mcp.json")
        : path.join(home, ".config", "Code", "User", "mcp.json");

  return [
    {
      id: "codex",
      name: "Codex CLI / Desktop",
      format: "codex-toml",
      defaultPath: path.join(home, ".codex", "config.toml"),
      builtin: true,
    },
    {
      id: "claude-code",
      name: "Claude Code",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".claude.json"),
      builtin: true,
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      format: "json-mcp-remote",
      defaultPath: claudeDesktopPath,
      builtin: true,
    },
    {
      id: "cursor",
      name: "Cursor",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".cursor", "mcp.json"),
      builtin: true,
    },
    {
      id: "antigravity",
      name: "Antigravity",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      builtin: true,
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".gemini", "settings.json"),
      builtin: true,
    },
    {
      id: "vscode",
      name: "VS Code",
      format: "json-servers",
      defaultPath: vscodePath,
      builtin: true,
    },
    {
      id: "opencode",
      name: "OpenCode",
      format: "json-opencode",
      defaultPath: path.join(home, ".config", "opencode", "opencode.json"),
      builtin: true,
    },
  ];
}

/**
 * Strip `//` and block comments + trailing commas for reading JSONC configs safely.
 */
function stripJsonc(text) {
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  // Remove trailing commas ONLY outside JSON string literals
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tomlTableHeader(serverName) {
  return /^[a-zA-Z0-9_-]+$/.test(serverName)
    ? `[mcp_servers.${serverName}]`
    : `[mcp_servers.${JSON.stringify(serverName)}]`;
}

/**
 * Surgically upsert or remove `[mcp_servers.<name>]` in a Codex TOML file,
 * preserving all comments and unrelated sections.
 */
export function patchCodexToml(rawText, serverName, entryOrNull) {
  const headerRe = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${escapeRegExp(serverName)}|"${escapeRegExp(serverName)}")\\]\\s*(?:#.*)?$`,
  );
  const subHeaderRe = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${escapeRegExp(serverName)}|"${escapeRegExp(serverName)}")\\.`,
  );
  const anyTableRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

  const lines = String(rawText ?? "").replace(/\r\n/g, "\n").split("\n");
  const kept = [];
  let skipping = false;

  for (const line of lines) {
    if (headerRe.test(line) || subHeaderRe.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anyTableRe.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  let base = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  if (entryOrNull === null) {
    return base ? `${base}\n` : "";
  }

  const blockLines = [tomlTableHeader(serverName), `url = ${JSON.stringify(entryOrNull.url)}`];
  if (entryOrNull.authHeader) {
    blockLines.push(`http_headers = { Authorization = ${JSON.stringify(entryOrNull.authHeader)} }`);
  }
  const block = blockLines.join("\n");
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function detectCodexTomlEntry(rawText, serverName) {
  const headerRe = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${escapeRegExp(serverName)}|"${escapeRegExp(serverName)}")\\]\\s*(?:#.*)?$`,
  );
  const anyTableRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  const lines = String(rawText ?? "").replace(/\r\n/g, "\n").split("\n");
  let inside = false;
  let url = null;
  for (const line of lines) {
    if (headerRe.test(line)) {
      inside = true;
      continue;
    }
    if (inside && anyTableRe.test(line)) break;
    if (inside) {
      const m = line.match(/^\s*url\s*=\s*"([^"]+)"/);
      if (m) url = m[1];
    }
  }
  return inside ? { synced: true, url } : { synced: false, url: null };
}

function buildJsonEntryForFormat(format, { url, authHeader }) {
  if (format === "json-mcp-remote") {
    const args = ["-y", "mcp-remote", url];
    const env = {};
    if (authHeader) {
      args.push("--header", "Authorization:${MCP_GATEWAY_AUTH}");
      env.MCP_GATEWAY_AUTH = authHeader;
    }
    return {
      command: "npx",
      args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
  }
  if (format === "json-opencode") {
    return {
      type: "remote",
      url,
      enabled: true,
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
    };
  }
  return {
    type: "http",
    url,
    ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
  };
}

function containerKeyForFormat(format) {
  if (format === "json-servers") return "servers";
  if (format === "json-opencode") return "mcp";
  return "mcpServers";
}

export function listAllTargets(state, { home = os.homedir(), platform = process.platform } = {}) {
  const builtins = getBuiltinAiTargets(home, platform).map((item) => {
    const overridePath = state.targetPathOverrides?.[item.id];
    const resolvedPath = overridePath ? expandUserPath(overridePath, home) : item.defaultPath;
    const syncMeta = state.targetSyncMeta?.[item.id] || {};
    return {
      ...item,
      path: resolvedPath,
      customPath: overridePath || "",
      serverName: syncMeta.serverName || state.gateway.serverName,
      categorySlug: syncMeta.categorySlug || null,
    };
  });

  const customs = (Array.isArray(state.customTargets) ? state.customTargets : []).map((item) => {
    const syncMeta = state.targetSyncMeta?.[item.id] || {};
    return {
      id: item.id,
      name: item.name,
      format: item.format || "json-mcp-servers",
      defaultPath: expandUserPath(item.path, home),
      path: expandUserPath(item.path, home),
      customPath: item.path,
      builtin: false,
      serverName: syncMeta.serverName || item.serverName || state.gateway.serverName,
      categorySlug: syncMeta.categorySlug ?? item.categorySlug ?? null,
    };
  });

  return [...builtins, ...customs];
}

export async function inspectAiTargets(state, opts = {}) {
  const targets = listAllTargets(state, opts);
  const inspected = [];
  for (const target of targets) {
    const exists = await fileExists(target.path);
    let synced = false;
    let syncedUrl = null;
    let parseError = null;
    if (exists) {
      try {
        const raw = await readFile(target.path, "utf8");
        if (target.format === "codex-toml") {
          const hit = detectCodexTomlEntry(raw, target.serverName);
          synced = hit.synced;
          syncedUrl = hit.url;
        } else {
          const obj = raw.trim() ? JSON.parse(stripJsonc(raw)) : {};
          const key = containerKeyForFormat(target.format);
          const map = obj && typeof obj === "object" ? obj[key] : null;
          const entry = map && typeof map === "object" ? map[target.serverName] : null;
          if (entry && typeof entry === "object") {
            synced = true;
            if (typeof entry.url === "string") {
              syncedUrl = entry.url;
            } else if (Array.isArray(entry.args)) {
              syncedUrl = entry.args.find((a) => typeof a === "string" && /^https?:\/\//i.test(a)) ?? null;
            }
          }
        }
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }
    inspected.push({
      ...target,
      exists,
      synced,
      syncedUrl,
      parseError,
    });
  }
  return inspected;
}

export async function syncGatewayToTarget({
  target,
  endpointUrl,
  authHeader,
  serverName,
  remove = false,
  store,
}) {
  const safeName = sanitizeToolName(serverName || target.serverName || "mcp-gateway", "mcp-gateway");
  const exists = await fileExists(target.path);
  let raw = "";
  if (exists) {
    raw = await readFile(target.path, "utf8");
    await store.createBackup({
      targetId: target.id,
      targetName: target.name,
      targetPath: target.path,
      content: raw,
    });
  }

  let nextText = "";
  if (target.format === "codex-toml") {
    nextText = patchCodexToml(
      raw,
      safeName,
      remove ? null : { url: endpointUrl, authHeader: authHeader || null },
    );
  } else {
    let parsed = {};
    if (raw.trim()) {
      parsed = JSON.parse(stripJsonc(raw));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${target.path}`);
      }
    }
    const containerKey = containerKeyForFormat(target.format);
    const existingMap =
      parsed[containerKey] && typeof parsed[containerKey] === "object" && !Array.isArray(parsed[containerKey])
        ? { ...parsed[containerKey] }
        : {};
    if (remove) {
      delete existingMap[safeName];
    } else {
      existingMap[safeName] = buildJsonEntryForFormat(target.format, {
        url: endpointUrl,
        authHeader: authHeader || null,
      });
    }
    parsed[containerKey] = existingMap;
    nextText = `${JSON.stringify(parsed, null, 2)}\n`;
  }

  await atomicWriteText(target.path, nextText, exists ? undefined : 0o600);
  return { targetId: target.id, targetPath: target.path, serverName: safeName, removed: remove };
}
