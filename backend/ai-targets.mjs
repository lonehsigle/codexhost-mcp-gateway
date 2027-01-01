/**
 * Multi-AI client config synchronizer, native config inspector, and local MCP scanner.
 *
 * Responsibilities:
 * 1. Maintains 25 built-in AI client targets (+ user custom targets & project-level configs) across JSON, JSONC, TOML, and YAML.
 * 2. Writes ONLY the single unified local gateway entry (root or chosen category) into local AI clients
 *    while preserving unrelated settings, comments (TOML / YAML), VS Code metadata, and existing MCPs,
 *    creating an automatic backup before every write.
 * 3. Scans already-configured MCP servers across locally installed AI clients so users can consolidate
 *    them into the unified gateway with one click (automatically excluding loopback & vendor built-ins).
 */

import { access, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectLoopbackMcp,
  detectVendorBuiltinMcp,
  normalizeUpstreamConfig,
  sanitizeToolName,
  upstreamSignature,
} from "../shared/models.mjs";
import { atomicWriteText, expandUserPath } from "./store.mjs";

export const ALLOWED_TARGET_FORMATS = [
  "json-mcp-servers",
  "json-antigravity",
  "json-copilot",
  "json-servers",
  "json-mcp-remote",
  "json-opencode",
  "json-zcode",
  "codex-toml",
  "hermes-yaml",
  "dsh-cordis-yaml",
];

export const PROJECT_MCP_FORMATS = [
  {
    id: "claude-code",
    name: "Claude Code",
    relPath: ".mcp.json",
    format: "json-mcp-servers",
  },
  {
    id: "cursor",
    name: "Cursor",
    relPath: ".cursor/mcp.json",
    format: "json-mcp-servers",
  },
  {
    id: "vscode",
    name: "VS Code",
    relPath: ".vscode/mcp.json",
    format: "json-servers",
  },
  {
    id: "codex",
    name: "Codex CLI",
    relPath: ".codex/config.toml",
    format: "codex-toml",
  },
  {
    id: "opencode",
    name: "OpenCode",
    relPath: "opencode.json",
    format: "json-opencode",
  },
];

function claudeDesktopDefaultPath(home, platform) {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  }
  return path.join(home, ".config", "Claude", "claude_desktop_config.json");
}

function vscodeDefaultPath(home, platform) {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Code", "User", "mcp.json");
  }
  if (platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User", "mcp.json");
  }
  return path.join(home, ".config", "Code", "User", "mcp.json");
}

function devinDefaultPath(home, platform) {
  if (platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "devin", "mcp_config.json");
  }
  return path.join(home, ".config", "devin", "mcp_config.json");
}

function resolveEnvDir(env, key, fallback, home) {
  const raw = typeof env?.[key] === "string" ? env[key].trim() : "";
  return raw ? expandUserPath(raw, home) : fallback;
}

export function getBuiltinAiTargets(home = os.homedir(), platform = process.platform, env = process.env) {
  const claudeDesktop = claudeDesktopDefaultPath(home, platform);
  const vscode = vscodeDefaultPath(home, platform);
  const devin = devinDefaultPath(home, platform);
  const codexDir = resolveEnvDir(env, "CODEX_HOME", path.join(home, ".codex"), home);
  const claudeConfigDir = resolveEnvDir(env, "CLAUDE_CONFIG_DIR", path.join(home, ".claude"), home);
  const cursorDir = resolveEnvDir(env, "CURSOR_CONFIG_DIR", path.join(home, ".cursor"), home);
  const grokDir = resolveEnvDir(env, "GROK_HOME", path.join(home, ".grok"), home);
  const qwenDir = resolveEnvDir(env, "QWEN_HOME", path.join(home, ".qwen"), home);
  const kiroDir = resolveEnvDir(env, "KIRO_HOME", path.join(home, ".kiro"), home);
  const kimiCodeDir = resolveEnvDir(env, "KIMI_CODE_HOME", path.join(home, ".kimi-code"), home);
  const workbuddyDir = resolveEnvDir(env, "WORKBUDDY_CONFIG_DIR", path.join(home, ".workbuddy-ai"), home);
  const workbuddyCnDir = resolveEnvDir(env, "WORKBUDDYCN_CONFIG_DIR", path.join(home, ".workbuddy"), home);
  const hermesDir = resolveEnvDir(env, "HERMES_HOME", path.join(home, ".hermes"), home);
  const dshDir = resolveEnvDir(env, "DSH_HOME", path.join(home, ".dsh"), home);

  return [
    {
      id: "codex",
      name: "Codex CLI / Desktop",
      shortName: "Codex",
      format: "codex-toml",
      defaultPath: path.join(codexDir, "config.toml"),
      detectFiles: [path.join(codexDir, "config.toml"), path.join(codexDir, "auth.json")],
      builtin: true,
    },
    {
      id: "claude-code",
      name: "Claude Code",
      shortName: "Claude Code",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".claude.json"),
      detectFiles: [path.join(home, ".claude.json"), path.join(claudeConfigDir, "settings.json")],
      builtin: true,
    },
    {
      id: "antigravity",
      name: "Antigravity (agy)",
      shortName: "Antigravity",
      format: "json-antigravity",
      defaultPath: path.join(home, ".gemini", "config", "mcp_config.json"),
      detectFiles: [
        path.join(home, ".gemini", "config", "mcp_config.json"),
        path.join(home, ".gemini", "antigravity", "mcp_config.json"),
        path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      ],
      legacyScanPaths: [path.join(home, ".gemini", "antigravity", "mcp_config.json")],
      builtin: true,
    },
    {
      id: "cursor",
      name: "Cursor / Cursor CLI",
      shortName: "Cursor",
      format: "json-mcp-servers",
      defaultPath: path.join(cursorDir, "mcp.json"),
      detectFiles: [
        path.join(cursorDir, "mcp.json"),
        path.join(cursorDir, "cli-config.json"),
        path.join(cursorDir, "argv.json"),
      ],
      builtin: true,
    },
    {
      id: "vscode",
      name: "VS Code",
      shortName: "VS Code",
      format: "json-servers",
      defaultPath: vscode,
      detectFiles: [vscode, path.join(path.dirname(vscode), "settings.json")],
      builtin: true,
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      shortName: "Claude Desktop",
      format: "json-mcp-remote",
      defaultPath: claudeDesktop,
      detectFiles: [claudeDesktop],
      builtin: true,
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      shortName: "Gemini CLI",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".gemini", "settings.json"),
      detectFiles: [path.join(home, ".gemini", "settings.json")],
      builtin: true,
    },
    {
      id: "opencode",
      name: "OpenCode",
      shortName: "OpenCode",
      format: "json-opencode",
      defaultPath: path.join(home, ".config", "opencode", "opencode.json"),
      detectFiles: [
        path.join(home, ".config", "opencode", "opencode.json"),
        path.join(home, ".local", "share", "opencode", "auth.json"),
      ],
      builtin: true,
    },
    {
      id: "copilot",
      name: "GitHub Copilot CLI",
      shortName: "Copilot CLI",
      format: "json-copilot",
      defaultPath: path.join(home, ".copilot", "mcp-config.json"),
      detectFiles: [
        path.join(home, ".copilot", "mcp-config.json"),
        path.join(home, ".copilot", "config.json"),
      ],
      builtin: true,
    },
    {
      id: "grok",
      name: "Grok",
      shortName: "Grok",
      format: "codex-toml",
      defaultPath: path.join(grokDir, "config.toml"),
      detectFiles: [path.join(grokDir, "config.toml"), path.join(grokDir, "auth.json")],
      builtin: true,
    },
    {
      id: "pi",
      name: "Pi",
      shortName: "Pi",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".pi", "agent", "mcp.json"),
      detectFiles: [
        path.join(home, ".pi", "agent", "mcp.json"),
        path.join(home, ".pi", "agent", "settings.json"),
      ],
      builtin: true,
    },
    {
      id: "omp",
      name: "Oh My Pi (omp)",
      shortName: "OMP",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".omp", "agent", "mcp.json"),
      detectFiles: [
        path.join(home, ".omp", "agent", "mcp.json"),
        path.join(home, ".omp", "agent", "settings.json"),
        path.join(home, ".omp", "mcp.json"),
      ],
      builtin: true,
    },
    {
      id: "codebuddy",
      name: "CodeBuddy",
      shortName: "CodeBuddy",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".codebuddy", "mcp.json"),
      detectFiles: [
        path.join(home, ".codebuddy", "mcp.json"),
        path.join(home, ".codebuddy", "settings.json"),
      ],
      builtin: true,
    },
    {
      id: "qwen-code",
      name: "Qwen Code",
      shortName: "Qwen Code",
      format: "json-mcp-servers",
      defaultPath: path.join(qwenDir, "settings.json"),
      detectFiles: [path.join(qwenDir, "settings.json")],
      builtin: true,
    },
    {
      id: "kiro",
      name: "Kiro CLI",
      shortName: "Kiro",
      format: "json-mcp-servers",
      defaultPath: path.join(kiroDir, "settings", "mcp.json"),
      detectFiles: [
        path.join(kiroDir, "settings", "mcp.json"),
        path.join(kiroDir, "settings", "cli.json"),
      ],
      builtin: true,
    },
    {
      id: "kimi",
      name: "Kimi Code",
      shortName: "Kimi",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".kimi", "mcp.json"),
      detectFiles: [
        path.join(home, ".kimi", "mcp.json"),
        path.join(home, ".kimi", "config.toml"),
        path.join(kimiCodeDir, "config.toml"),
        path.join(kimiCodeDir, "state.json"),
        path.join(kimiCodeDir, "mcp.json"),
      ],
      legacyScanPaths: [path.join(kimiCodeDir, "mcp.json")],
      builtin: true,
    },
    {
      id: "workbuddy",
      name: "WorkBuddy",
      shortName: "WorkBuddy",
      format: "json-mcp-servers",
      defaultPath: path.join(workbuddyDir, "mcp.json"),
      detectFiles: [
        path.join(workbuddyDir, "mcp.json"),
        path.join(workbuddyDir, "settings.json"),
        path.join(workbuddyDir, "auth", "workbuddy-desktop-ai.info"),
      ],
      builtin: true,
    },
    {
      id: "workbuddy-cn",
      name: "WorkBuddy CN",
      shortName: "WorkBuddy CN",
      format: "json-mcp-servers",
      defaultPath: path.join(workbuddyCnDir, "mcp.json"),
      detectFiles: [
        path.join(workbuddyCnDir, "mcp.json"),
        path.join(workbuddyCnDir, "settings.json"),
        path.join(workbuddyCnDir, "auth", "workbuddy-desktop.info"),
      ],
      builtin: true,
    },
    {
      id: "qoder",
      name: "Qoder",
      shortName: "Qoder",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".qoder", "settings.json"),
      detectFiles: [path.join(home, ".qoder", "settings.json"), path.join(home, ".qoder", "mcp.json")],
      builtin: true,
    },
    {
      id: "qoder-cn",
      name: "Qoder CN",
      shortName: "Qoder CN",
      format: "json-mcp-servers",
      defaultPath: path.join(home, ".qoder-cn", "settings.json"),
      detectFiles: [path.join(home, ".qoder-cn", "settings.json"), path.join(home, ".qoder-cn", "mcp.json")],
      builtin: true,
    },
    {
      id: "zcode",
      name: "ZCode",
      shortName: "ZCode",
      format: "json-zcode",
      defaultPath: path.join(home, ".zcode", "cli", "config.json"),
      detectFiles: [path.join(home, ".zcode", "cli", "config.json"), path.join(home, ".zcode", "config.json")],
      builtin: true,
    },
    {
      id: "devin",
      name: "Devin CLI",
      shortName: "Devin",
      format: "json-mcp-servers",
      defaultPath: devin,
      detectFiles: [devin, path.join(path.dirname(devin), "config.json")],
      builtin: true,
    },
    {
      id: "hermes",
      name: "Hermes",
      shortName: "Hermes",
      format: "hermes-yaml",
      defaultPath: path.join(hermesDir, "config.yaml"),
      detectFiles: [path.join(hermesDir, "config.yaml"), path.join(hermesDir, ".env")],
      builtin: true,
    },
    {
      id: "deepseek-desktop",
      name: "DeepSeek Desktop (Cordis)",
      shortName: "DeepSeek Desktop",
      format: "dsh-cordis-yaml",
      defaultPath: path.join(dshDir, "profiles", "desktop", "cordis.patch.yml"),
      detectFiles: [
        path.join(dshDir, "profiles", "desktop", "cordis.patch.yml"),
        path.join(dshDir, "profiles", "desktop", "cordis.yml"),
      ],
      builtin: true,
    },
    {
      id: "deepseek-web",
      name: "DeepSeek Web (Cordis)",
      shortName: "DeepSeek Web",
      format: "dsh-cordis-yaml",
      defaultPath: path.join(dshDir, "profiles", "web", "cordis.patch.yml"),
      detectFiles: [
        path.join(dshDir, "profiles", "web", "cordis.patch.yml"),
        path.join(dshDir, "profiles", "web", "cordis.yml"),
      ],
      builtin: true,
    },
  ];
}

/**
 * Strip `//` and block comments + trailing commas (outside JSON strings) for safe JSONC reading.
 */
export function stripJsonc(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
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

// ---------- Codex / Grok TOML Parsing & Comment-Preserving Patching ----------

function stripTomlInlineComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function findTomlTopLevelChar(str, target) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
    } else if (depth === 0 && ch === target) {
      return i;
    }
  }
  return -1;
}

function splitTomlTopLevel(str, delimiter) {
  const parts = [];
  let start = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
    } else if (depth === 0 && ch === delimiter) {
      const piece = str.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseTomlPathSegments(raw) {
  const out = [];
  const s = String(raw ?? "").trim();
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i += 1;
    if (i >= s.length) break;
    if (s[i] === '"') {
      let end = i + 1;
      let val = "";
      while (end < s.length) {
        if (s[end] === "\\" && end + 1 < s.length) {
          val += s[end + 1];
          end += 2;
        } else if (s[end] === '"') {
          break;
        } else {
          val += s[end++];
        }
      }
      out.push(val);
      i = end + 1;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) {
        out.push(s.slice(i + 1));
        break;
      }
      out.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      let end = i;
      while (end < s.length && s[end] !== "." && s[end] !== " " && s[end] !== "\t") end += 1;
      out.push(s.slice(i, end));
      i = end;
    }
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i += 1;
    if (s[i] === ".") i += 1;
  }
  return out;
}

function parseTomlValue(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTomlTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTomlTopLevel(inner, ",")) {
      const eq = findTomlTopLevelChar(pair, "=");
      if (eq === -1) continue;
      const keySegs = parseTomlPathSegments(pair.slice(0, eq));
      const key = keySegs[0] ?? pair.slice(0, eq).trim();
      obj[key] = parseTomlValue(pair.slice(eq + 1));
    }
    return obj;
  }
  return s;
}

function tomlBracketDelta(text) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let delta = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "[" || ch === "{") {
      delta += 1;
    } else if (ch === "]" || ch === "}") {
      delta -= 1;
    }
  }
  return delta;
}

/**
 * Parse all `[mcp_servers.<name>]` entries from Codex / Grok TOML text.
 */
export function parseCodexTomlServers(rawText, { homeDir = "" } = {}) {
  const lines = String(rawText ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const rawMap = {};
  let currentPath = [];

  for (let i = 0; i < lines.length; i += 1) {
    let stmt = stripTomlInlineComment(lines[i]).trim();
    if (!stmt) continue;

    // Join multiline array/inline-table assignments
    if (!stmt.startsWith("[")) {
      let open = tomlBracketDelta(stmt);
      while (open > 0 && i + 1 < lines.length) {
        i += 1;
        const part = stripTomlInlineComment(lines[i]).trim();
        if (part) {
          stmt += ` ${part}`;
          open += tomlBracketDelta(part);
        }
      }
    }

    if (stmt.startsWith("[")) {
      if (stmt.startsWith("[[") || !stmt.endsWith("]")) {
        currentPath = [];
        continue;
      }
      currentPath = parseTomlPathSegments(stmt.slice(1, -1));
      if (currentPath[0] === "mcp_servers" && currentPath.length >= 2) {
        const srv = currentPath[1];
        rawMap[srv] ??= {};
        if (currentPath.length === 3) {
          rawMap[srv][currentPath[2]] ??= {};
        }
      }
      continue;
    }

    if (currentPath[0] !== "mcp_servers" || currentPath.length < 2) continue;
    const eq = findTomlTopLevelChar(stmt, "=");
    if (eq === -1) continue;
    const keySegs = parseTomlPathSegments(stmt.slice(0, eq));
    const key = keySegs[0];
    if (!key) continue;
    const val = parseTomlValue(stmt.slice(eq + 1));
    const srv = currentPath[1];
    rawMap[srv] ??= {};
    if (currentPath.length === 2) {
      if (keySegs.length === 2) {
        if (!rawMap[srv][key] || typeof rawMap[srv][key] !== "object") rawMap[srv][key] = {};
        rawMap[srv][key][keySegs[1]] = val;
      } else {
        rawMap[srv][key] = val;
      }
    } else if (currentPath.length === 3) {
      const sub = currentPath[2];
      rawMap[srv][sub] ??= {};
      if (typeof rawMap[srv][sub] === "object") {
        rawMap[srv][sub][key] = val;
      }
    }
  }

  const servers = {};
  for (const [name, obj] of Object.entries(rawMap)) {
    const normalized = normalizeUpstreamConfig(
      name,
      {
        command: obj.command,
        args: obj.args,
        env: obj.env,
        cwd: obj.cwd,
        url: obj.url,
        http_headers: obj.http_headers,
        headers: obj.headers,
      },
      { homeDir },
    );
    if (normalized) {
      servers[name] = {
        ...normalized,
        enabled: obj.enabled !== false && obj.disabled !== true,
      };
    }
  }
  return servers;
}

/**
 * Surgically upsert or remove `[mcp_servers.<name>]` in a Codex / Grok TOML file,
 * preserving all comments and unrelated sections.
 */
export function patchCodexToml(rawText, serverName, entryOrNull) {
  const escaped = escapeRegExp(serverName);
  const headerRe = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\]\\s*(?:#.*)?$`,
  );
  const subHeaderRe = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\.`,
  );
  const anyTableRe = /^\s*\[\[?[^\]\r\n]+\]\]?\s*(?:#.*)?$/;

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

  const base = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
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
  const parsed = parseCodexTomlServers(rawText);
  if (parsed[serverName]) {
    return { synced: true, url: parsed[serverName].url || null };
  }
  return { synced: false, url: null };
}

// ---------- Hermes YAML Parsing & Comment-Preserving Patching ----------

function unquoteYamlScalar(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function stripYamlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function yamlIndent(line) {
  let n = 0;
  while (n < line.length && line[n] === " ") n += 1;
  return n;
}

function splitYamlKv(trimmed) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === ":" && (i + 1 === trimmed.length || /\s/.test(trimmed[i + 1]))) {
      const rawKey = trimmed.slice(0, i).trim();
      const key = String(unquoteYamlScalar(rawKey));
      const val = trimmed.slice(i + 1).trim();
      return { key, val };
    }
  }
  return null;
}

function parseYamlInlineArray(val) {
  const s = val.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return splitTomlTopLevel(inner, ",").map((item) => String(unquoteYamlScalar(item)));
}

function parseYamlInlineObject(val) {
  const s = val.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const inner = s.slice(1, -1).trim();
  const obj = {};
  if (!inner) return obj;
  for (const part of splitTomlTopLevel(inner, ",")) {
    const kv = splitYamlKv(part.trim());
    if (kv && kv.key && kv.key !== "__proto__" && kv.key !== "constructor" && kv.key !== "prototype") {
      obj[kv.key] = String(unquoteYamlScalar(kv.val) ?? "");
    }
  }
  return obj;
}

function findYamlSectionBounds(lines, sectionKey) {
  let start = -1;
  let end = -1;
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripYamlComment(lines[i]);
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const ind = yamlIndent(lines[i]);
    if (ind === 0) {
      if (start !== -1 && end === -1) {
        end = lastNonEmpty + 1;
      }
      const kv = splitYamlKv(trimmed);
      if (kv && kv.key === sectionKey) {
        start = i;
        lastNonEmpty = i;
      }
    } else if (start !== -1 && end === -1) {
      lastNonEmpty = i;
    }
  }
  if (start !== -1 && end === -1) end = lastNonEmpty + 1;
  return { start, end };
}

function parseYamlSectionServers(rawText, sectionKey, { homeDir = "" } = {}) {
  const lines = String(rawText ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const { start, end } = findYamlSectionBounds(lines, sectionKey);
  if (start === -1) return {};

  const serversRaw = {};
  let serverIndent = null;
  let currentServer = null;
  let fieldIndent = null;
  let currentSubField = null;

  for (let i = start + 1; i < end; i += 1) {
    const clean = stripYamlComment(lines[i]);
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const ind = yamlIndent(lines[i]);

    if (serverIndent === null) serverIndent = ind;

    if (ind === serverIndent) {
      const kv = splitYamlKv(trimmed);
      if (!kv) continue;
      currentServer = kv.key;
      serversRaw[currentServer] = {};
      fieldIndent = null;
      currentSubField = null;
      continue;
    }

    if (!currentServer || ind < serverIndent) continue;
    if (fieldIndent === null) fieldIndent = ind;

    if (ind === fieldIndent) {
      currentSubField = null;
      const kv = splitYamlKv(trimmed);
      if (!kv) continue;
      if (kv.val === "") {
        currentSubField = kv.key;
        if (kv.key === "args") serversRaw[currentServer].args = [];
        else if (kv.key === "env" || kv.key === "headers") serversRaw[currentServer][kv.key] = {};
      } else if (kv.key === "args" && kv.val.startsWith("[")) {
        serversRaw[currentServer].args = parseYamlInlineArray(kv.val) || [];
      } else if ((kv.key === "env" || kv.key === "headers") && kv.val.startsWith("{")) {
        serversRaw[currentServer][kv.key] = parseYamlInlineObject(kv.val) || {};
      } else {
        serversRaw[currentServer][kv.key] = unquoteYamlScalar(kv.val);
      }
      continue;
    }

    if (ind > fieldIndent && currentSubField) {
      if (trimmed.startsWith("- ")) {
        if (!Array.isArray(serversRaw[currentServer][currentSubField])) {
          serversRaw[currentServer][currentSubField] = [];
        }
        serversRaw[currentServer][currentSubField].push(String(unquoteYamlScalar(trimmed.slice(2))));
      } else {
        const kv = splitYamlKv(trimmed);
        if (kv) {
          if (
            !serversRaw[currentServer][currentSubField] ||
            typeof serversRaw[currentServer][currentSubField] !== "object"
          ) {
            serversRaw[currentServer][currentSubField] = {};
          }
          serversRaw[currentServer][currentSubField][kv.key] = String(unquoteYamlScalar(kv.val) ?? "");
        }
      }
    }
  }

  const out = {};
  for (const [name, obj] of Object.entries(serversRaw)) {
    const normalized = normalizeUpstreamConfig(name, obj, { homeDir });
    if (normalized) {
      out[name] = {
        ...normalized,
        enabled: obj.enabled !== false && obj.disabled !== true,
      };
    }
  }
  return out;
}

/**
 * Parse `mcp_servers:` entries from Hermes `~/.hermes/config.yaml`.
 */
export function parseHermesYamlServers(rawText, opts = {}) {
  return parseYamlSectionServers(rawText, "mcp_servers", opts);
}

/**
 * Parse `mcp-manager:` entries from DeepSeek Cordis `cordis.patch.yml`.
 */
export function parseDshCordisYamlServers(rawText, opts = {}) {
  return parseYamlSectionServers(rawText, "mcp-manager", opts);
}

function formatYamlKey(key) {
  return /^[a-zA-Z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function patchYamlSection(rawText, sectionKey, serverName, entryOrNull, { includeTypeHttp = false } = {}) {
  const eol = String(rawText ?? "").includes("\r\n") ? "\r\n" : "\n";
  const src = String(rawText ?? "").replace(/^\uFEFF/, "");
  const lines = src ? src.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const { start, end } = findYamlSectionBounds(lines, sectionKey);

  const buildBlockLines = (indentSize) => {
    const p1 = " ".repeat(indentSize);
    const p2 = " ".repeat(indentSize + 2);
    const p3 = " ".repeat(indentSize + 4);
    const block = [`${p1}${formatYamlKey(serverName)}:`];
    if (includeTypeHttp) {
      block.push(`${p2}type: http`);
    }
    block.push(`${p2}url: ${JSON.stringify(entryOrNull.url)}`, `${p2}enabled: true`);
    if (entryOrNull.authHeader) {
      block.push(`${p2}headers:`, `${p3}Authorization: ${JSON.stringify(entryOrNull.authHeader)}`);
    }
    return block;
  };

  if (start === -1) {
    if (entryOrNull === null) {
      return lines.length > 0 ? `${lines.join(eol)}${eol}` : "";
    }
    const base = [...lines];
    while (base.length > 0 && base[base.length - 1].trim() === "") base.pop();
    if (base.length > 0) base.push("");
    base.push(`${sectionKey}:`, ...buildBlockLines(2));
    return `${base.join(eol)}${eol}`;
  }

  // Filter out existing server block inside [start + 1, end)
  const sectionBody = lines.slice(start + 1, end);
  let itemIndent = 2;
  for (const line of sectionBody) {
    const trimmed = stripYamlComment(line).trim();
    if (trimmed) {
      itemIndent = Math.max(2, yamlIndent(line));
      break;
    }
  }

  const keptBody = [];
  let skipping = false;
  for (const line of sectionBody) {
    const rawTrimmed = line.trim();
    const trimmed = stripYamlComment(line).trim();
    const ind = yamlIndent(line);
    if (!trimmed && rawTrimmed.startsWith("#") && ind <= itemIndent) {
      skipping = false;
    } else if (trimmed && ind <= itemIndent) {
      const kv = splitYamlKv(trimmed);
      if (kv && kv.key === serverName) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) keptBody.push(line);
  }

  while (keptBody.length > 0 && keptBody[keptBody.length - 1].trim() === "") keptBody.pop();

  if (entryOrNull !== null) {
    keptBody.push(...buildBlockLines(itemIndent));
  }

  const headerLine = keptBody.length === 0 ? `${sectionKey}: {}` : `${sectionKey}:`;
  const nextLines = [...lines.slice(0, start), headerLine, ...keptBody, ...lines.slice(end)];
  return `${nextLines.join(eol)}${eol}`;
}

/**
 * Surgically upsert or remove a single server block inside Hermes `config.yaml`'s `mcp_servers:` section,
 * leaving all other top-level keys, comments, and sibling MCP servers untouched.
 */
export function patchHermesYaml(rawText, serverName, entryOrNull) {
  return patchYamlSection(rawText, "mcp_servers", serverName, entryOrNull);
}

/**
 * Surgically upsert or remove a single server block inside DeepSeek Cordis `cordis.patch.yml`'s `mcp-manager:` section.
 */
export function patchDshCordisYaml(rawText, serverName, entryOrNull) {
  return patchYamlSection(rawText, "mcp-manager", serverName, entryOrNull, { includeTypeHttp: true });
}

// ---------- JSON / JSONC Multi-Format Entry Builders & Readers ----------

function buildJsonEntryForFormat(format, { url, authHeader }, existingEntry = null) {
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
  if (format === "json-antigravity") {
    return {
      serverUrl: url,
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
    };
  }
  if (format === "json-copilot") {
    const preservedTools =
      Array.isArray(existingEntry?.tools) && existingEntry.tools.length > 0 ? existingEntry.tools : ["*"];
    return {
      type: "http",
      url,
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
      tools: preservedTools,
    };
  }
  if (format === "json-servers") {
    const preserved = {};
    if (existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry)) {
      for (const k of ["gallery", "version", "envFile", "oauth", "sandbox", "dev"]) {
        if (existingEntry[k] !== undefined) preserved[k] = existingEntry[k];
      }
    }
    return {
      type: "http",
      url,
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
      ...preserved,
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

function readJsonSection(parsed, format) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (format === "json-zcode") {
    if (parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp) && parsed.mcp.servers) {
      return parsed.mcp.servers;
    }
    return parsed.mcpServers || null;
  }
  const key = containerKeyForFormat(format);
  return parsed[key] && typeof parsed[key] === "object" && !Array.isArray(parsed[key]) ? parsed[key] : null;
}

/**
 * Parse all native MCP servers from a target's raw config text.
 */
export function parseNativeServersFromText(rawText, format, { homeDir = "" } = {}) {
  const src = String(rawText ?? "").replace(/^\uFEFF/, "");
  if (!src.trim()) return {};
  if (format === "codex-toml") {
    return parseCodexTomlServers(src, { homeDir });
  }
  if (format === "hermes-yaml") {
    return parseHermesYamlServers(src, { homeDir });
  }
  if (format === "dsh-cordis-yaml") {
    return parseDshCordisYamlServers(src, { homeDir });
  }
  const parsed = JSON.parse(stripJsonc(src));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Config file root is not a JSON object");
  }
  const section = readJsonSection(parsed, format);
  if (!section || typeof section !== "object" || Array.isArray(section)) return {};
  const servers = {};
  for (const [name, entry] of Object.entries(section)) {
    const normalized = normalizeUpstreamConfig(name, entry, { homeDir });
    if (normalized) {
      servers[name] = {
        ...normalized,
        enabled: entry.enabled !== false && entry.disabled !== true,
      };
    }
  }
  return servers;
}

function extractGatewayUrlFromEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.url === "string" && entry.url.trim()) return entry.url.trim();
  if (typeof entry.serverUrl === "string" && entry.serverUrl.trim()) return entry.serverUrl.trim();
  if (Array.isArray(entry.args)) {
    return entry.args.find((a) => typeof a === "string" && /^https?:\/\//i.test(a)) ?? null;
  }
  return null;
}

export function listAllTargets(
  state,
  { home = os.homedir(), platform = process.platform, env = process.env } = {},
) {
  const builtins = getBuiltinAiTargets(home, platform, env).map((item) => {
    const overridePath = state.targetPathOverrides?.[item.id];
    const resolvedPath = overridePath ? expandUserPath(overridePath, home) : item.defaultPath;
    const syncMeta = state.targetSyncMeta?.[item.id] || {};
    return {
      ...item,
      path: resolvedPath,
      customPath: overridePath || "",
      overridden: Boolean(overridePath && resolvedPath !== item.defaultPath),
      serverName: syncMeta.serverName || state.gateway.serverName,
      categorySlug: syncMeta.categorySlug || null,
    };
  });

  const customs = (Array.isArray(state.customTargets) ? state.customTargets : []).map((item) => {
    const syncMeta = state.targetSyncMeta?.[item.id] || {};
    const resolved = expandUserPath(item.path, home);
    return {
      id: item.id,
      name: item.name,
      shortName: item.name,
      format: ALLOWED_TARGET_FORMATS.includes(item.format) ? item.format : "json-mcp-servers",
      defaultPath: resolved,
      path: resolved,
      customPath: item.path,
      overridden: false,
      detectFiles: [resolved],
      builtin: false,
      serverName: syncMeta.serverName || item.serverName || state.gateway.serverName,
      categorySlug: syncMeta.categorySlug ?? item.categorySlug ?? null,
    };
  });

  return [...builtins, ...customs];
}

export async function inspectAiTargets(state, opts = {}) {
  const home = opts.home || os.homedir();
  const targets = listAllTargets(state, opts);
  const gw = state?.gateway || {};
  const loopbackOpts = {
    gatewayPort: opts.gatewayPort || gw.port || 4399,
    gatewayHost: gw.host || "127.0.0.1",
    gatewayServerName: gw.serverName || "mcp-gateway",
  };
  const inspected = [];

  for (const target of targets) {
    const exists = await fileExists(target.path);
    let detected = exists;
    if (!detected && Array.isArray(target.detectFiles)) {
      for (const probeFile of target.detectFiles) {
        if (await fileExists(probeFile)) {
          detected = true;
          break;
        }
      }
    }

    let synced = false;
    let syncedUrl = null;
    let parseError = null;
    let nativeServers = [];

    if (exists) {
      try {
        const raw = await readFile(target.path, "utf8");
        const parsedMap = parseNativeServersFromText(raw, target.format, { homeDir: home });
        const hit = parsedMap[target.serverName] || null;
        if (hit) {
          synced = true;
          syncedUrl = extractGatewayUrlFromEntry(hit);
        }
        nativeServers = Object.entries(parsedMap).map(([name, srv]) => {
          const builtinInfo = detectVendorBuiltinMcp(name, srv);
          const loopbackInfo = detectLoopbackMcp(name, srv, loopbackOpts);
          return {
            name,
            transport: srv.transport,
            preview: srv.transport === "stdio" ? [srv.command, ...(srv.args || [])].join(" ").trim() : srv.url,
            enabled: srv.enabled !== false,
            isBuiltin: builtinInfo.isBuiltin,
            builtinVendor: builtinInfo.vendor,
            isLoopback: loopbackInfo.isLoopback,
            loopbackReason: loopbackInfo.reason,
          };
        });
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    inspected.push({
      id: target.id,
      name: target.name,
      shortName: target.shortName || target.name,
      format: target.format,
      defaultPath: target.defaultPath,
      path: target.path,
      customPath: target.customPath,
      overridden: target.overridden,
      builtin: target.builtin,
      serverName: target.serverName,
      categorySlug: target.categorySlug,
      exists,
      detected,
      synced,
      syncedUrl,
      nativeCount: nativeServers.length,
      nativeServers,
      parseError,
    });
  }

  return inspected;
}

/**
 * Scan all local AI client configs (plus legacy paths like `~/.gemini/antigravity/mcp_config.json`)
 * to discover upstream MCP servers that can be consolidated into MCP Unified Gateway.
 */
export async function scanLocalClientMcps(state, opts = {}) {
  const home = opts.home || os.homedir();
  const targets = listAllTargets(state, opts);
  const gw = state?.gateway || {};
  const loopbackOpts = {
    gatewayPort: opts.gatewayPort || gw.port || 4399,
    gatewayHost: gw.host || "127.0.0.1",
    gatewayServerName: gw.serverName || "mcp-gateway",
  };

  const existingUpstreams = Array.isArray(state?.upstreams) ? state.upstreams : [];
  const existingSigs = new Set(existingUpstreams.map((u) => upstreamSignature(u)));
  const existingByNameAndEndpoint = new Set(
    existingUpstreams.map(
      (u) =>
        `${String(u.name || "").trim().toLowerCase()}::${
          u.transport === "stdio"
            ? `${u.command} ${(u.args || []).join(" ")}`.trim()
            : String(u.url || "").trim().replace(/\/+$/, "")
        }`,
    ),
  );

  const byKey = new Map();
  const excludedBuiltins = [];
  const excludedLoopbacks = [];
  const seenExcluded = new Set();

  const scanFile = async (sourceTarget, filePath) => {
    if (!(await fileExists(filePath))) return;
    let raw = "";
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      return;
    }
    let parsedMap = {};
    try {
      parsedMap = parseNativeServersFromText(raw, sourceTarget.format, { homeDir: home });
    } catch {
      return;
    }

    for (const [name, srv] of Object.entries(parsedMap)) {
      const loopback = detectLoopbackMcp(name, srv, loopbackOpts);
      if (loopback.isLoopback) {
        const key = `loop:${sourceTarget.id}:${name}`;
        if (!seenExcluded.has(key)) {
          seenExcluded.add(key);
          excludedLoopbacks.push({
            name,
            reason: loopback.reason,
            targetId: sourceTarget.id,
            targetName: sourceTarget.shortName || sourceTarget.name,
          });
        }
        continue;
      }

      const builtin = detectVendorBuiltinMcp(name, srv);
      if (builtin.isBuiltin) {
        const key = `builtin:${builtin.vendor}:${name}`;
        if (!seenExcluded.has(key)) {
          seenExcluded.add(key);
          excludedBuiltins.push({
            name,
            vendor: builtin.vendor,
            targetId: sourceTarget.id,
            targetName: sourceTarget.shortName || sourceTarget.name,
          });
        }
        continue;
      }

      const sig = upstreamSignature(srv);
      const dedupKey = `${name.toLowerCase()}::${sig}`;
      const nameEndpointKey = `${name.toLowerCase()}::${
        srv.transport === "stdio"
          ? `${srv.command} ${(srv.args || []).join(" ")}`.trim()
          : String(srv.url || "").trim().replace(/\/+$/, "")
      }`;
      const alreadyInGateway = existingSigs.has(sig) || existingByNameAndEndpoint.has(nameEndpointKey);

      const existing = byKey.get(dedupKey);
      if (existing) {
        if (!existing.presentIn.some((p) => p.targetId === sourceTarget.id)) {
          existing.presentIn.push({
            targetId: sourceTarget.id,
            targetName: sourceTarget.shortName || sourceTarget.name,
          });
        }
      } else {
        byKey.set(dedupKey, {
          candidateKey: dedupKey,
          name: srv.name,
          description: srv.description || "",
          transport: srv.transport,
          command: srv.command || "",
          args: Array.isArray(srv.args) ? srv.args : [],
          cwd: srv.cwd || "",
          env: srv.env || {},
          url: srv.url || "",
          headers: srv.headers || {},
          preview:
            srv.transport === "stdio"
              ? [srv.command, ...(srv.args || [])].join(" ").trim()
              : srv.url,
          alreadyInGateway,
          presentIn: [
            {
              targetId: sourceTarget.id,
              targetName: sourceTarget.shortName || sourceTarget.name,
            },
          ],
        });
      }
    }
  };

  for (const target of targets) {
    await scanFile(target, target.path);
    if (Array.isArray(target.legacyScanPaths)) {
      for (const legacyPath of target.legacyScanPaths) {
        if (legacyPath !== target.path) {
          await scanFile(target, legacyPath);
        }
      }
    }
  }

  const candidates = [...byKey.values()].sort((a, b) => {
    if (a.alreadyInGateway !== b.alreadyInGateway) return a.alreadyInGateway ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  return {
    candidates,
    newImportableCount: candidates.filter((c) => !c.alreadyInGateway).length,
    excludedBuiltins,
    excludedLoopbacks,
  };
}

/**
 * Safely read a target's raw config text for read-only inspection in the UI drawer.
 */
export async function readTargetRawConfig(target) {
  const MAX_BYTES = 256 * 1024;
  const exists = await fileExists(target.path);
  if (!exists) {
    return {
      targetId: target.id,
      targetName: target.name,
      path: target.path,
      format: target.format,
      exists: false,
      truncated: false,
      rawText: "",
    };
  }
  const buf = await readFile(target.path);
  const truncated = buf.byteLength > MAX_BYTES;
  const rawText = (truncated ? buf.subarray(0, MAX_BYTES) : buf).toString("utf8");
  return {
    targetId: target.id,
    targetName: target.name,
    path: target.path,
    format: target.format,
    exists: true,
    truncated,
    rawText,
  };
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
  let existingMode;
  let raw = "";
  if (exists) {
    try {
      const info = await stat(target.path);
      existingMode = info.mode & 0o777;
    } catch {
      existingMode = undefined;
    }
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
  } else if (target.format === "hermes-yaml") {
    nextText = patchHermesYaml(
      raw,
      safeName,
      remove ? null : { url: endpointUrl, authHeader: authHeader || null },
    );
  } else if (target.format === "dsh-cordis-yaml") {
    nextText = patchDshCordisYaml(
      raw,
      safeName,
      remove ? null : { url: endpointUrl, authHeader: authHeader || null },
    );
  } else if (target.format === "json-zcode") {
    let parsed = {};
    if (raw.trim()) {
      parsed = JSON.parse(stripJsonc(raw));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${target.path}`);
      }
    }
    const existingMcp =
      parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp) ? { ...parsed.mcp } : {};
    const existingServers =
      existingMcp.servers && typeof existingMcp.servers === "object" && !Array.isArray(existingMcp.servers)
        ? { ...existingMcp.servers }
        : {};
    if (remove) {
      delete existingServers[safeName];
    } else {
      existingServers[safeName] = buildJsonEntryForFormat(
        target.format,
        { url: endpointUrl, authHeader: authHeader || null },
        existingServers[safeName],
      );
    }
    parsed.mcp = { ...existingMcp, servers: existingServers };
    nextText = `${JSON.stringify(parsed, null, 2)}\n`;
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
      existingMap[safeName] = buildJsonEntryForFormat(
        target.format,
        { url: endpointUrl, authHeader: authHeader || null },
        existingMap[safeName],
      );
    }
    parsed[containerKey] = existingMap;
    nextText = `${JSON.stringify(parsed, null, 2)}\n`;
  }

  const writeMode = !remove && authHeader ? 0o600 : existingMode !== undefined ? existingMode : 0o600;
  await atomicWriteText(target.path, nextText, writeMode);
  return { targetId: target.id, targetPath: target.path, serverName: safeName, removed: remove };
}

/**
 * Write or remove the unified MCP gateway entry across one or more project-level config files
 * inside a repository directory (e.g. `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`,
 * `.codex/config.toml`, `opencode.json`), creating automatic backups before modifying existing files.
 */
export async function syncGatewayToProjectDir({
  projectDir,
  formats = [],
  endpointUrl,
  authHeader,
  serverName = "mcp-gateway",
  remove = false,
  store,
  home = os.homedir(),
}) {
  const resolvedDir = expandUserPath(projectDir, home);
  if (!resolvedDir) {
    throw new Error("Project directory path is required");
  }
  let dirStat;
  try {
    dirStat = await stat(resolvedDir);
  } catch {
    throw new Error(`Project directory does not exist: ${resolvedDir}`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Project path is not a directory: ${resolvedDir}`);
  }

  const wantedIds = new Set(
    (Array.isArray(formats) && formats.length > 0 ? formats : ["claude-code"]).map((f) => String(f).trim()),
  );
  const selectedDefs = PROJECT_MCP_FORMATS.filter((item) => wantedIds.has(item.id));
  if (selectedDefs.length === 0) {
    throw new Error("Please select at least one project MCP config format");
  }

  const results = [];
  for (const def of selectedDefs) {
    const targetPath = path.join(resolvedDir, ...def.relPath.split("/"));
    const res = await syncGatewayToTarget({
      target: {
        id: `project:${def.id}`,
        name: `Project · ${def.name} (${def.relPath})`,
        path: targetPath,
        format: def.format,
        serverName,
      },
      endpointUrl,
      authHeader,
      serverName,
      remove,
      store,
    });
    results.push({
      formatId: def.id,
      name: def.name,
      relPath: def.relPath,
      ...res,
    });
  }
  return {
    projectDir: resolvedDir,
    count: results.length,
    results,
  };
}
