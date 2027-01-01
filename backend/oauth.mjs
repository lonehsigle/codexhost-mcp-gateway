/**
 * Pure-Node MCP OAuth 2.1 manager (PKCE S256 + RFC 9728 / RFC 8414 / RFC 7591).
 *
 * Key design choices:
 * - Zero external dependencies, zero child_process usage.
 * - Non-blocking 2-phase browser login (`startLogin` returns `{ sessionId, authorizeUrl }`
 *   immediately; local `127.0.0.1` callback listener completes token exchange asynchronously).
 * - Multi-account isolation keyed by upstream ID (`upstream.id`).
 * - Tokens persist inside active storage directory (`oauth-tokens.json`, mode 0600) and are
 *   NEVER exposed raw to the frontend overview.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { readBoundedJson, readBoundedText } from "./http-utils.mjs";
import { atomicWriteJson } from "./store.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

export const OAUTH_TOKENS_FILE = "oauth-tokens.json";
const MAX_OAUTH_RESPONSE_BYTES = 512 * 1024;
const SESSION_TTL_MS = 240_000;
const TOKEN_SKEW_MS = 60_000;
const AUTO_REFRESH_THRESHOLD_MS = 5 * 60_000;
const AUTO_REFRESH_INTERVAL_MS = 60_000;
const DISCOVERY_TIMEOUT_MS = 12_000;

export class OAuthError extends Error {
  constructor(code, message, meta = null) {
    super(message);
    this.name = "OAuthError";
    this.code = code || "OAUTH_ERROR";
    if (meta && typeof meta === "object") this.meta = meta;
  }
}

const UNRESOLVED_AUTH_PLACEHOLDER_RE =
  /^(?:(?:Bearer|Basic)\s+)?(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|<[A-Z0-9_ -]+>|YOUR_[A-Z0-9_]+)$/i;

export function hasExplicitAuthHeader(headers) {
  if (!headers || typeof headers !== "object") return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization") {
      const val = String(v ?? "").trim();
      if (val && !UNRESOLVED_AUTH_PLACEHOLDER_RE.test(val)) return true;
    }
  }
  return false;
}

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function makePkcePair() {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderCallbackHtml({ ok, title, detail }) {
  const bg = ok ? "#16a34a" : "#dc2626";
  const sym = ok ? "✓" : "!";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif;
    background:#0b0f19; color:#f1f5f9; padding:24px; }
  .card { max-width:440px; width:100%; background:#131926; border:1px solid rgba(148,163,184,.2);
    border-radius:14px; padding:28px 24px; text-align:center; box-shadow:0 12px 32px rgba(0,0,0,.4); }
  .icon { width:46px; height:46px; border-radius:50%; margin:0 auto 14px; display:flex;
    align-items:center; justify-content:center; font-size:22px; font-weight:700;
    color:#fff; background:${bg}; }
  h1 { margin:0 0 8px; font-size:18px; }
  p { margin:0; font-size:13.5px; color:#94a3b8; line-height:1.6; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${sym}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function parseWwwAuthenticate(headerValue) {
  const raw = String(headerValue ?? "");
  const out = {};
  for (const match of raw.matchAll(/([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g)) {
    out[match[1].toLowerCase()] = match[2];
  }
  return out;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function assertSafeOAuthEndpointUrl(rawUrl, label = "endpoint") {
  let u;
  try {
    u = new URL(String(rawUrl ?? "").trim());
  } catch {
    throw new OAuthError("INVALID_ENDPOINT", `Invalid OAuth ${label} URL`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (u.protocol === "https:") {
    return u.href;
  }
  if (u.protocol === "http:" && LOOPBACK_HOSTS.has(host)) {
    return u.href;
  }
  throw new OAuthError(
    "INVALID_ENDPOINT",
    `Unsafe OAuth ${label} URL "${u.protocol}//${host}" (only https: or loopback http: is allowed)`,
  );
}

function isSafeOAuthEndpointUrl(rawUrl) {
  try {
    assertSafeOAuthEndpointUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

async function fetchJsonOptional(url, timeoutMs = DISCOVERY_TIMEOUT_MS, fetchImpl = fetch) {
  if (!isSafeOAuthEndpointUrl(url)) return null;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      return null;
    }
    const data = await readBoundedJson(res, MAX_OAUTH_RESPONSE_BYTES);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * Discover OAuth 2.1 Protected Resource (RFC 9728) & Authorization Server (RFC 8414 / OIDC) metadata.
 */
export async function discoverOAuthMetadata(rawMcpUrl, wwwAuthHeader = "", { fetchImpl = fetch } = {}) {
  const mcpUrl = new URL(String(rawMcpUrl ?? "").trim());
  if (mcpUrl.protocol !== "http:" && mcpUrl.protocol !== "https:") {
    throw new OAuthError("INVALID_URL", "OAuth is only supported for http(s) MCP endpoints");
  }

  let parsedWww = parseWwwAuthenticate(wwwAuthHeader);
  if (!parsedWww.resource_metadata) {
    // Probe endpoint to collect WWW-Authenticate if caller didn't pass one
    try {
      const probe = await fetchImpl(mcpUrl.href, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "codexhost-mcp-gateway", version: PLUGIN_VERSION },
          },
        }),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      const h = probe.headers.get("www-authenticate");
      if (h) parsedWww = parseWwwAuthenticate(h);
      probe.body?.cancel?.().catch(() => {});
    } catch {
      // Proceed to well-known probes
    }
  }

  const cleanPath = mcpUrl.pathname.replace(/\/+$/, "");
  const prmCandidates = [];
  if (parsedWww.resource_metadata && isSafeOAuthEndpointUrl(parsedWww.resource_metadata)) {
    prmCandidates.push(parsedWww.resource_metadata);
  }
  if (cleanPath && cleanPath !== "/") {
    prmCandidates.push(`${mcpUrl.origin}/.well-known/oauth-protected-resource${cleanPath}`);
  }
  prmCandidates.push(`${mcpUrl.origin}/.well-known/oauth-protected-resource`);

  let prm = null;
  for (const candidate of prmCandidates) {
    prm = await fetchJsonOptional(candidate, DISCOVERY_TIMEOUT_MS, fetchImpl);
    if (prm && (Array.isArray(prm.authorization_servers) || prm.resource)) break;
  }

  const rawIssuerBase =
    Array.isArray(prm?.authorization_servers) && prm.authorization_servers[0]
      ? String(prm.authorization_servers[0]).replace(/\/+$/, "")
      : mcpUrl.origin;
  const issuerBase = isSafeOAuthEndpointUrl(rawIssuerBase) ? rawIssuerBase : mcpUrl.origin;

  let issuerUrl;
  try {
    issuerUrl = new URL(issuerBase);
  } catch {
    issuerUrl = new URL(mcpUrl.origin);
  }
  const issuerPath = issuerUrl.pathname.replace(/\/+$/, "");

  const asCandidates = [];
  if (issuerPath && issuerPath !== "/") {
    asCandidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`);
    asCandidates.push(`${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`);
    asCandidates.push(`${issuerBase}/.well-known/openid-configuration`);
  }
  asCandidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server`);
  asCandidates.push(`${issuerUrl.origin}/.well-known/openid-configuration`);

  let asMeta = null;
  for (const candidate of asCandidates) {
    asMeta = await fetchJsonOptional(candidate, DISCOVERY_TIMEOUT_MS, fetchImpl);
    if (asMeta && asMeta.authorization_endpoint && asMeta.token_endpoint) break;
  }

  if (!asMeta || !asMeta.authorization_endpoint || !asMeta.token_endpoint) {
    throw new OAuthError(
      "DISCOVERY_FAILED",
      `Could not discover OAuth 2.1 authorization_endpoint / token_endpoint for ${mcpUrl.origin}`,
    );
  }

  const authorizationEndpoint = assertSafeOAuthEndpointUrl(
    asMeta.authorization_endpoint,
    "authorization_endpoint",
  );
  const tokenEndpoint = assertSafeOAuthEndpointUrl(asMeta.token_endpoint, "token_endpoint");
  const registrationEndpoint = asMeta.registration_endpoint
    ? assertSafeOAuthEndpointUrl(asMeta.registration_endpoint, "registration_endpoint")
    : null;

  const scopesSupported = Array.isArray(prm?.scopes_supported)
    ? prm.scopes_supported
    : Array.isArray(asMeta.scopes_supported)
      ? asMeta.scopes_supported
      : [];

  return {
    resource: typeof prm?.resource === "string" && prm.resource ? prm.resource : mcpUrl.href,
    issuer: asMeta.issuer || issuerBase,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    scope: parsedWww.scope || scopesSupported.slice(0, 8).join(" ") || "",
    codeChallengeMethods: Array.isArray(asMeta.code_challenge_methods_supported)
      ? asMeta.code_challenge_methods_supported
      : ["S256"],
  };
}

export class OAuthManager {
  constructor({ getStorageDir, onTokensChanged, fetchImpl = fetch }) {
    this.getStorageDir = getStorageDir;
    this.onTokensChanged = onTokensChanged;
    this.fetchImpl = typeof fetchImpl === "function" ? fetchImpl : fetch;
    /** @type {Record<string, object>} keyed by upstream.id */
    this.records = {};
    /** @type {Map<string, object>} active login sessions keyed by sessionId */
    this.sessions = new Map();
    /** @type {Map<string, Promise<string|null>>} inflight token refreshes */
    this.refreshInflight = new Map();
    this.refreshTimer = null;
  }

  #tokensPath() {
    return path.join(this.getStorageDir(), OAUTH_TOKENS_FILE);
  }

  async load() {
    try {
      const raw = await readFile(this.#tokensPath(), "utf8");
      const parsed = JSON.parse(raw);
      this.records = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      this.records = {};
    }
    this.#startRefreshTimer();
  }

  async #save() {
    await atomicWriteJson(this.#tokensPath(), this.records, 0o600);
    this.onTokensChanged?.();
  }

  #startRefreshTimer() {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      void this.autoRefreshExpiring();
    }, AUTO_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
  }

  /** Safe public metadata (NEVER contains raw accessToken / refreshToken / clientSecret). */
  getPublicStatusMap() {
    const map = {};
    const now = Date.now();
    for (const [upstreamId, rec] of Object.entries(this.records)) {
      if (!rec || typeof rec !== "object") continue;
      const expiresAt = typeof rec.expiresAt === "number" ? rec.expiresAt : null;
      const expired = expiresAt !== null && expiresAt <= now + TOKEN_SKEW_MS;
      map[upstreamId] = {
        authorized: Boolean(rec.accessToken),
        expired,
        expiresAt,
        hasRefreshToken: Boolean(rec.refreshToken),
        issuer: rec.issuer || null,
        scope: rec.scope || "",
        updatedAt: rec.updatedAt || null,
        lastError: rec.lastError || null,
        hasClientCredentials: Boolean(rec.clientId),
      };
    }
    return map;
  }

  async deleteForUpstream(upstreamId) {
    if (this.records[upstreamId]) {
      delete this.records[upstreamId];
      await this.#save();
    }
    for (const [sid, sess] of this.sessions.entries()) {
      if (sess.upstreamId === upstreamId) {
        this.cancelLogin(sid);
      }
    }
  }

  async startLogin({ upstream, clientId = "", clientSecret = "", scope = "", callbackPort = 0 } = {}) {
    if (!upstream || !upstream.id || !upstream.url) {
      throw new OAuthError("INVALID_UPSTREAM", "Valid HTTP/SSE upstream MCP is required");
    }

    // Close any prior pending login session for the same upstream
    for (const [sid, sess] of this.sessions.entries()) {
      if (sess.upstreamId === upstream.id) {
        this.cancelLogin(sid);
      }
    }

    const meta = await discoverOAuthMetadata(upstream.url, upstream.lastWwwAuthenticate || "", {
      fetchImpl: this.fetchImpl,
    });
    const portNum = Number.isInteger(Number(callbackPort)) && Number(callbackPort) > 0 ? Number(callbackPort) : 0;

    // 1. Start local 127.0.0.1 loopback callback listener
    const sessionId = randomUUID();
    const stateToken = base64Url(randomBytes(24));
    const pkce = makePkcePair();

    const session = {
      sessionId,
      upstreamId: upstream.id,
      upstreamName: upstream.name,
      upstreamUrl: upstream.url,
      state: "pending",
      error: null,
      authorizeUrl: "",
      redirectUri: "",
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      server: null,
      timer: null,
    };

    const callbackServer = http.createServer((req, res) => {
      void this.#handleCallback(session, meta, pkce, stateToken, req, res);
    });

    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(new OAuthError("CALLBACK_BIND_FAILED", `Loopback bind failed: ${err.message}`));
      callbackServer.once("error", onErr);
      callbackServer.listen(portNum, "127.0.0.1", () => {
        callbackServer.off("error", onErr);
        resolve();
      });
    });

    const boundPort = callbackServer.address().port;
    const redirectUri = `http://127.0.0.1:${boundPort}/oauth/callback`;
    session.server = callbackServer;
    session.redirectUri = redirectUri;

    // 2. Resolve Client ID (user-supplied -> saved -> RFC 7591 DCR)
    const saved = this.records[upstream.id] || {};
    let resolvedClientId = String(clientId || "").trim() || saved.clientId || "";
    let resolvedClientSecret = String(clientSecret || "").trim() || saved.clientSecret || "";

    if (!resolvedClientId) {
      try {
        if (!meta.registrationEndpoint) {
          throw new OAuthError(
            "DCR_UNSUPPORTED",
            "Authorization server does not support Dynamic Client Registration (RFC 7591). Please provide a Client ID and fixed callback port.",
            {
              issuer: meta.issuer,
              suggestedCallbackPort: 43980,
              suggestedRedirectUri: "http://127.0.0.1:43980/oauth/callback",
            },
          );
        }

        const dcrRes = await this.fetchImpl(meta.registrationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_name: "CodexHost MCP Unified Gateway",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });

        if (!dcrRes.ok) {
          const body = (await readBoundedText(dcrRes, { maxBytes: 16 * 1024 }).catch(() => ({ text: "" }))).text;
          throw new OAuthError(
            "DCR_UNSUPPORTED",
            `Dynamic Client Registration failed (HTTP ${dcrRes.status}). Provide a Client ID manually if this provider requires pre-registered apps. ${body.slice(0, 160)}`,
            {
              issuer: meta.issuer,
              suggestedCallbackPort: 43980,
              suggestedRedirectUri: "http://127.0.0.1:43980/oauth/callback",
            },
          );
        }

        const dcrData = await readBoundedJson(dcrRes, MAX_OAUTH_RESPONSE_BYTES);
        if (!dcrData?.client_id) {
          throw new OAuthError("DCR_UNSUPPORTED", "DCR response missing client_id");
        }
        resolvedClientId = String(dcrData.client_id);
        if (typeof dcrData.client_secret === "string" && dcrData.client_secret) {
          resolvedClientSecret = dcrData.client_secret;
        }
      } catch (err) {
        this.#closeSessionServer(session);
        throw err;
      }
    }

    session.clientId = resolvedClientId;
    session.clientSecret = resolvedClientSecret;
    session.scope = String(scope || "").trim() || meta.scope || "";
    session.meta = meta;

    const authUrl = new URL(meta.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", resolvedClientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", stateToken);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (session.scope) authUrl.searchParams.set("scope", session.scope);
    if (meta.resource) authUrl.searchParams.set("resource", meta.resource);

    session.authorizeUrl = authUrl.href;
    session.timer = setTimeout(() => {
      if (session.state === "pending") {
        session.state = "expired";
        session.error = "OAuth login timed out waiting for browser callback";
        this.#closeSessionServer(session);
      }
    }, SESSION_TTL_MS);
    session.timer.unref?.();

    this.#pruneFinishedSessions();
    this.sessions.set(sessionId, session);
    return {
      sessionId,
      upstreamId: upstream.id,
      authorizeUrl: session.authorizeUrl,
      redirectUri,
      expiresAt: session.expiresAt,
      issuer: meta.issuer,
    };
  }

  async #handleCallback(session, meta, pkce, expectedState, req, res) {
    try {
      const reqUrl = new URL(req.url || "/", session.redirectUri);
      if (reqUrl.pathname !== "/oauth/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }

      if (session.state !== "pending") {
        const isDone = session.state === "authorized";
        res.writeHead(isDone ? 200 : 409, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderCallbackHtml({
            ok: isDone,
            title: isDone ? "授权已完成 / Already Authorized" : "授权处理中 / Callback Already Handled",
            detail: isDone
              ? "授权已完成，可以关闭此页面并返回 CodexHost。"
              : "当前授权回调正在处理或已结束，请勿重复提交。",
          }),
        );
        return;
      }

      const returnedState = reqUrl.searchParams.get("state");
      if (returnedState !== expectedState) {
        // Ignore mismatched/stray requests without tearing down the active pending login session
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderCallbackHtml({
            ok: false,
            title: "校验失败 / State Mismatch",
            detail: "Invalid OAuth state parameter. The active login session is still waiting for the valid callback.",
          }),
        );
        return;
      }

      const errParam = reqUrl.searchParams.get("error");
      if (errParam) {
        const errDesc = reqUrl.searchParams.get("error_description") || errParam;
        session.state = "error";
        session.error = errDesc;
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderCallbackHtml({
            ok: false,
            title: "授权未完成 / Authorization Failed",
            detail: errDesc,
          }),
        );
        this.#closeSessionServer(session);
        return;
      }

      const code = reqUrl.searchParams.get("code");
      if (!code) {
        // Do not destroy the pending session on stray/prefetch requests missing `code`
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderCallbackHtml({
            ok: false,
            title: "缺少授权码 / Missing Authorization Code",
            detail: "Missing OAuth authorization code. Please complete sign-in in the authorization window.",
          }),
        );
        return;
      }

      // Lock session synchronously before async token exchange to prevent concurrent re-entry
      session.state = "exchanging";

      const form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("code", code);
      form.set("redirect_uri", session.redirectUri);
      form.set("client_id", session.clientId);
      form.set("code_verifier", pkce.verifier);
      if (session.clientSecret) form.set("client_secret", session.clientSecret);
      if (meta.resource) form.set("resource", meta.resource);

      const tokenRes = await this.fetchImpl(meta.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });

      const { text: tokenText } = await readBoundedText(tokenRes, {
        maxBytes: MAX_OAUTH_RESPONSE_BYTES,
        throwOnOverflow: true,
      });
      if (!tokenRes.ok) {
        throw new Error(`Token exchange failed (HTTP ${tokenRes.status}): ${tokenText.slice(0, 220)}`);
      }
      const tokenData = JSON.parse(tokenText);
      if (!tokenData?.access_token) {
        throw new Error("Token response missing access_token");
      }

      const expiresInSec = Number(tokenData.expires_in);
      const expiresAt =
        Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : null;

      this.records[session.upstreamId] = {
        upstreamId: session.upstreamId,
        upstreamUrl: session.upstreamUrl,
        issuer: meta.issuer,
        resource: meta.resource,
        tokenEndpoint: meta.tokenEndpoint,
        clientId: session.clientId,
        clientSecret: session.clientSecret || "",
        accessToken: String(tokenData.access_token),
        refreshToken: typeof tokenData.refresh_token === "string" ? tokenData.refresh_token : "",
        tokenType: tokenData.token_type || "Bearer",
        scope: typeof tokenData.scope === "string" ? tokenData.scope : session.scope || "",
        expiresAt,
        updatedAt: new Date().toISOString(),
        lastError: null,
      };
      await this.#save();

      session.state = "authorized";
      session.error = null;

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        renderCallbackHtml({
          ok: true,
          title: "授权成功 / Authorized",
          detail: `已完成「${session.upstreamName}」OAuth 登录，现在可以关闭此页面并返回 CodexHost。`,
        }),
      );
      this.#closeSessionServer(session);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      session.state = "error";
      session.error = msg;
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        renderCallbackHtml({
          ok: false,
          title: "令牌交换失败 / Token Exchange Error",
          detail: msg,
        }),
      );
      this.#closeSessionServer(session);
    }
  }

  #pruneFinishedSessions() {
    const cutoff = Date.now() - SESSION_TTL_MS * 2;
    for (const [sid, sess] of this.sessions.entries()) {
      if (sess.state !== "pending" && sess.createdAt < cutoff) {
        this.sessions.delete(sid);
      }
    }
  }

  #closeSessionServer(session) {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    if (session.server) {
      const srv = session.server;
      session.server = null;
      try {
        srv.close();
        srv.closeAllConnections?.();
      } catch {
        // Ignore
      }
    }
  }

  getLoginStatus(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      return { found: false, state: "unknown", error: "Session not found" };
    }
    return {
      found: true,
      sessionId: sess.sessionId,
      upstreamId: sess.upstreamId,
      state: sess.state,
      error: sess.error,
      authorizeUrl: sess.authorizeUrl,
      redirectUri: sess.redirectUri,
      expiresAt: sess.expiresAt,
    };
  }

  cancelLogin(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    sess.state = "cancelled";
    this.#closeSessionServer(sess);
    this.sessions.delete(sessionId);
  }

  async refreshToken(upstreamId) {
    if (this.refreshInflight.has(upstreamId)) {
      return this.refreshInflight.get(upstreamId);
    }
    const run = this.#doRefresh(upstreamId).finally(() => {
      this.refreshInflight.delete(upstreamId);
    });
    this.refreshInflight.set(upstreamId, run);
    return run;
  }

  async #doRefresh(upstreamId) {
    const rec = this.records[upstreamId];
    if (!rec || !rec.refreshToken || !rec.tokenEndpoint || !rec.clientId) {
      return null;
    }
    try {
      const safeTokenEndpoint = assertSafeOAuthEndpointUrl(rec.tokenEndpoint, "token_endpoint");
      const form = new URLSearchParams();
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", rec.refreshToken);
      form.set("client_id", rec.clientId);
      if (rec.clientSecret) form.set("client_secret", rec.clientSecret);
      if (rec.resource) form.set("resource", rec.resource);

      const res = await this.fetchImpl(safeTokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      const { text } = await readBoundedText(res, {
        maxBytes: MAX_OAUTH_RESPONSE_BYTES,
        throwOnOverflow: true,
      });
      if (!res.ok) {
        rec.lastError = `Refresh failed (HTTP ${res.status})`;
        await this.#save();
        return null;
      }
      const data = JSON.parse(text);
      if (!data?.access_token) return null;

      const expiresInSec = Number(data.expires_in);
      rec.accessToken = String(data.access_token);
      if (typeof data.refresh_token === "string" && data.refresh_token) {
        rec.refreshToken = data.refresh_token;
      }
      rec.expiresAt =
        Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : null;
      rec.updatedAt = new Date().toISOString();
      rec.lastError = null;
      await this.#save();
      return rec.accessToken;
    } catch (err) {
      rec.lastError = err instanceof Error ? err.message : String(err);
      await this.#save().catch(() => {});
      return null;
    }
  }

  async getValidAccessToken(upstreamId, { forceRefresh = false } = {}) {
    const rec = this.records[upstreamId];
    if (!rec || !rec.accessToken) return null;
    const now = Date.now();
    const isExpired = typeof rec.expiresAt === "number" && rec.expiresAt <= now + TOKEN_SKEW_MS;
    if (forceRefresh || isExpired) {
      if (!rec.refreshToken) return null;
      const refreshed = await this.refreshToken(upstreamId);
      return refreshed || null;
    }
    return rec.accessToken;
  }

  async autoRefreshExpiring() {
    const now = Date.now();
    for (const [upstreamId, rec] of Object.entries(this.records)) {
      if (!rec?.refreshToken || typeof rec.expiresAt !== "number") continue;
      if (rec.expiresAt - now <= AUTO_REFRESH_THRESHOLD_MS) {
        await this.refreshToken(upstreamId);
      }
    }
  }

  dispose() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const sess of this.sessions.values()) {
      this.#closeSessionServer(sess);
    }
    this.sessions.clear();
  }
}
