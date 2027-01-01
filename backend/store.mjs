/**
 * Atomic persistence & user-customizable storage directory manager.
 *
 * A tiny pointer file (`storage-pointer.json`) always lives in the CodexHost-assigned
 * `ctx.dataDir` so the plugin remembers the user's chosen custom storage directory across restarts.
 * All gateway state, credentials, call logs, and AI config backups live inside the active storage dir.
 */

import crypto from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const POINTER_FILE = "storage-pointer.json";
const STATE_FILE = "gateway-state.json";
const LOGS_FILE = "call-logs.json";
const OAUTH_FILE = "oauth-tokens.json";
const BACKUPS_DIR = "backups";
const SKILLS_DIR = "skills";
const MAX_LOGS = 100;
const MAX_BACKUPS = 40;

export function generateId(prefix = "id") {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

export function generateGatewayToken() {
  return `mgw_${crypto.randomBytes(24).toString("hex")}`;
}

export function expandUserPath(rawPath, home = os.homedir()) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export async function atomicWriteJson(filePath, value, mode = 0o600) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", mode });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function atomicWriteText(filePath, text, mode) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function readJsonOrNull(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

export function createDefaultState() {
  return {
    schemaVersion: 1,
    gateway: {
      enabled: true,
      host: "127.0.0.1",
      port: 4399,
      serverName: "mcp-gateway",
      rootMode: "progressive",
      authEnabled: true,
      readOnlyMode: false,
      maxToolOutputChars: 0,
      stdioIdleTimeoutSec: 600,
      followHostProxy: true,
      token: generateGatewayToken(),
    },
    sessionParser: {
      preferredHarnessId: "",
    },
    categories: [],
    upstreams: [],
    apis: [],
    clis: [],
    feeds: [],
    skills: [],
    skillSources: [],
    toolOverrides: {},
    customTargets: [],
    targetPathOverrides: {},
    targetSyncMeta: {},
  };
}

function safePlainRecord(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = v;
  }
  return out;
}

export function normalizeState(raw) {
  const def = createDefaultState();
  if (!raw || typeof raw !== "object") return def;
  const gw = raw.gateway && typeof raw.gateway === "object" ? raw.gateway : {};
  const port = Number.isInteger(gw.port) && gw.port >= 1 && gw.port <= 65535 ? gw.port : def.gateway.port;
  const host = typeof gw.host === "string" && gw.host.trim() ? gw.host.trim() : def.gateway.host;
  const rootMode = gw.rootMode === "direct" ? "direct" : "progressive";
  const token = typeof gw.token === "string" && gw.token.trim() ? gw.token.trim() : def.gateway.token;
  const serverName =
    typeof gw.serverName === "string" && gw.serverName.trim()
      ? gw.serverName.trim()
      : def.gateway.serverName;
  const rawMaxChars = Number(gw.maxToolOutputChars);
  const maxToolOutputChars =
    Number.isFinite(rawMaxChars) && rawMaxChars > 0
      ? Math.min(Math.max(Math.round(rawMaxChars), 2000), 200_000)
      : 0;
  const rawIdleSec = gw.stdioIdleTimeoutSec === undefined || gw.stdioIdleTimeoutSec === null
    ? def.gateway.stdioIdleTimeoutSec
    : Number(gw.stdioIdleTimeoutSec);
  const stdioIdleTimeoutSec =
    Number.isFinite(rawIdleSec) && rawIdleSec > 0
      ? Math.min(Math.max(Math.round(rawIdleSec), 30), 86_400)
      : rawIdleSec === 0
        ? 0
        : def.gateway.stdioIdleTimeoutSec;

  const sp = raw.sessionParser && typeof raw.sessionParser === "object" ? raw.sessionParser : {};

  return {
    schemaVersion: 1,
    gateway: {
      enabled: gw.enabled !== false,
      host,
      port,
      serverName,
      rootMode,
      authEnabled: gw.authEnabled !== false,
      readOnlyMode: gw.readOnlyMode === true,
      maxToolOutputChars,
      stdioIdleTimeoutSec,
      followHostProxy: gw.followHostProxy !== false,
      token,
    },
    sessionParser: {
      preferredHarnessId: typeof sp.preferredHarnessId === "string" ? sp.preferredHarnessId.trim() : "",
    },
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    upstreams: Array.isArray(raw.upstreams) ? raw.upstreams : [],
    apis: Array.isArray(raw.apis) ? raw.apis : [],
    clis: Array.isArray(raw.clis) ? raw.clis : [],
    feeds: Array.isArray(raw.feeds) ? raw.feeds : [],
    skills: Array.isArray(raw.skills) ? raw.skills : [],
    skillSources: Array.isArray(raw.skillSources) ? raw.skillSources : [],
    toolOverrides: safePlainRecord(raw.toolOverrides),
    customTargets: Array.isArray(raw.customTargets) ? raw.customTargets : [],
    targetPathOverrides: safePlainRecord(raw.targetPathOverrides),
    targetSyncMeta: safePlainRecord(raw.targetSyncMeta),
  };
}

export class GatewayStore {
  constructor(defaultDataDir, { home = os.homedir() } = {}) {
    this.defaultDataDir = path.resolve(defaultDataDir);
    this.home = home;
    this.customStorageDir = "";
    this.activeDataDir = this.defaultDataDir;
    this.state = null;
    this.logs = [];
    this._logWriteChain = Promise.resolve();
  }

  getPointerPath() {
    return path.join(this.defaultDataDir, POINTER_FILE);
  }

  getStatePath(dir = this.activeDataDir) {
    return path.join(dir, STATE_FILE);
  }

  getLogsPath(dir = this.activeDataDir) {
    return path.join(dir, LOGS_FILE);
  }

  getBackupsDir(dir = this.activeDataDir) {
    return path.join(dir, BACKUPS_DIR);
  }

  getSkillsDir(dir = this.activeDataDir) {
    return path.join(dir, SKILLS_DIR);
  }

  async init() {
    await mkdir(this.defaultDataDir, { recursive: true });
    const pointer = await readJsonOrNull(this.getPointerPath());
    const customRaw =
      pointer && typeof pointer.customStorageDir === "string" ? pointer.customStorageDir.trim() : "";
    if (customRaw) {
      const resolved = expandUserPath(customRaw, this.home);
      this.customStorageDir = customRaw;
      this.activeDataDir = resolved;
    } else {
      this.customStorageDir = "";
      this.activeDataDir = this.defaultDataDir;
    }
    await mkdir(this.activeDataDir, { recursive: true });

    const loaded = await readJsonOrNull(this.getStatePath());
    this.state = normalizeState(loaded);
    if (!loaded) {
      await this.saveState();
    }
    const savedLogs = await readJsonOrNull(this.getLogsPath());
    this.logs = Array.isArray(savedLogs) ? savedLogs.slice(0, MAX_LOGS) : [];
    return this.state;
  }

  getStorageInfo() {
    return {
      defaultStorageDir: this.defaultDataDir,
      customStorageDir: this.customStorageDir,
      activeStorageDir: this.activeDataDir,
      stateFilePath: this.getStatePath(),
    };
  }

  async saveState() {
    await atomicWriteJson(this.getStatePath(), this.state, 0o600);
  }

  #enqueueLogWrite() {
    const run = async () => {
      const snapshot = [...this.logs];
      await atomicWriteJson(this.getLogsPath(), snapshot, 0o600);
    };
    const next = this._logWriteChain.then(run, run);
    this._logWriteChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async appendLog(entry) {
    const record = {
      id: generateId("log"),
      timestamp: new Date().toISOString(),
      ...entry,
      ...(entry.sourceType === "cli" ? { argsPreview: "", error: entry.ok ? null : "CLI invocation failed" } : {}),
    };
    this.logs.unshift(record);
    if (this.logs.length > MAX_LOGS) {
      this.logs = this.logs.slice(0, MAX_LOGS);
    }
    try {
      await this.#enqueueLogWrite();
    } catch {
      // Non-fatal log write failure
    }
    return record;
  }

  async clearLogs() {
    this.logs = [];
    await this.#enqueueLogWrite();
  }

  /**
   * Switch active storage directory to a user-specified path (or reset to default if blank).
   * When `migrate` is true, copies current state, logs, and backups into the target folder first.
   */
  async setCustomStorageDir(rawDir, { migrate = true } = {}) {
    const trimmed = String(rawDir ?? "").trim();
    const targetDir = trimmed ? expandUserPath(trimmed, this.home) : this.defaultDataDir;
    const prevDir = this.activeDataDir;

    if (targetDir === prevDir) {
      this.customStorageDir = trimmed;
      await atomicWriteJson(this.getPointerPath(), { customStorageDir: trimmed || null }, 0o600);
      return this.getStorageInfo();
    }

    // Validate target is writable directory
    let existingInfo = null;
    try {
      existingInfo = await stat(targetDir);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (existingInfo && !existingInfo.isDirectory()) {
      throw new Error(`Target storage path is not a directory: ${targetDir}`);
    }
    await mkdir(targetDir, { recursive: true });

    await this._logWriteChain.catch(() => {});
    const existingTargetState = await readJsonOrNull(this.getStatePath(targetDir));
    if (migrate) {
      await atomicWriteJson(this.getStatePath(targetDir), this.state, 0o600);
      await atomicWriteJson(this.getLogsPath(targetDir), this.logs, 0o600);
      try {
        const prevOAuth = path.join(prevDir, OAUTH_FILE);
        const oauthDoc = await readJsonOrNull(prevOAuth);
        if (oauthDoc) {
          await atomicWriteJson(path.join(targetDir, OAUTH_FILE), oauthDoc, 0o600);
        }
      } catch {
        // No oauth tokens yet
      }
      try {
        const prevBackups = this.getBackupsDir(prevDir);
        const info = await stat(prevBackups);
        if (info.isDirectory()) {
          await cp(prevBackups, this.getBackupsDir(targetDir), { recursive: true, force: false });
        }
      } catch {
        // No backups directory yet
      }
      try {
        const prevSkills = this.getSkillsDir(prevDir);
        const info = await stat(prevSkills);
        if (info.isDirectory()) {
          await cp(prevSkills, this.getSkillsDir(targetDir), { recursive: true, force: false });
        }
      } catch {
        // No skills directory yet
      }
    } else if (existingTargetState) {
      this.state = normalizeState(existingTargetState);
      const targetLogs = await readJsonOrNull(this.getLogsPath(targetDir));
      this.logs = Array.isArray(targetLogs) ? targetLogs.slice(0, MAX_LOGS) : [];
    } else {
      await atomicWriteJson(this.getStatePath(targetDir), this.state, 0o600);
    }

    this.customStorageDir = trimmed;
    this.activeDataDir = targetDir;
    await atomicWriteJson(this.getPointerPath(), { customStorageDir: trimmed || null }, 0o600);
    return this.getStorageInfo();
  }

  async createBackup({ targetId, targetName, targetPath, content }) {
    const backupsDir = this.getBackupsDir();
    await mkdir(backupsDir, { recursive: true });
    const id = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const meta = {
      id,
      targetId,
      targetName,
      targetPath,
      createdAt: new Date().toISOString(),
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };
    await atomicWriteJson(path.join(backupsDir, `${id}.json`), meta, 0o600);
    await this.#pruneBackups();
    return {
      id: meta.id,
      targetId: meta.targetId,
      targetName: meta.targetName,
      targetPath: meta.targetPath,
      createdAt: meta.createdAt,
      bytes: meta.bytes,
    };
  }

  async listBackups() {
    const backupsDir = this.getBackupsDir();
    let entries = [];
    try {
      entries = await readdir(backupsDir);
    } catch {
      return [];
    }
    const items = [];
    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      const doc = await readJsonOrNull(path.join(backupsDir, file));
      if (!doc || typeof doc !== "object") continue;
      items.push({
        id: doc.id,
        targetId: doc.targetId,
        targetName: doc.targetName,
        targetPath: doc.targetPath,
        createdAt: doc.createdAt,
        bytes: doc.bytes ?? 0,
      });
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return items;
  }

  async readBackup(backupId) {
    const safeId = String(backupId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) throw new Error("Invalid backup id");
    const doc = await readJsonOrNull(path.join(this.getBackupsDir(), `${safeId}.json`));
    if (!doc || typeof doc.content !== "string") {
      throw new Error("Backup not found");
    }
    return doc;
  }

  async #pruneBackups() {
    const list = await this.listBackups();
    if (list.length <= MAX_BACKUPS) return;
    const toRemove = list.slice(MAX_BACKUPS);
    for (const item of toRemove) {
      try {
        await unlink(path.join(this.getBackupsDir(), `${item.id}.json`));
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
