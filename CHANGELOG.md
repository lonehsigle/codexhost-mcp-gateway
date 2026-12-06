# Changelog

## 0.3.2 - 2026-12-06

- **Refined Plugin-Native UI & Visual Hierarchy**:
  - Derived elevated surfaces, tinted semantic badges, subtle shadows, and focus rings directly from CodexHost `--cx-page-*` host tokens via `color-mix()` so the page blends natively into both light and dark Desktop (Shadow DOM) and Web shells.
  - Compacted header and navigation into a segmented control bar with live resource/log counts, added an accent-tinted Smart Import trigger, and wrapped Smart Import's session button + Agent selector into a unified split-pill control.
  - Decluttered the category sidebar by revealing copy/edit/delete micro-actions on hover/active states (keeping full category names readable even inside narrow 820px embedded plugin panes) and layered resource card actions with ghost/icon buttons and subtle dividers.
  - Added refined custom `<select>` chevrons, modal backdrop blur with smooth entrance transitions, thin embedded scrollbars, sticky sidebar positioning, and refreshed marketplace screenshots.

## 0.3.1 - 2026-12-06

- **Quality & Reliability Hardening**:
  - Added a 15-second TTL cache and in-flight coalescing for CodexHost session discovery in `overview` reads so routine CRUD actions are never blocked by host listener latency, while Smart Import opening and Re-detect still force-refresh live harnesses.
  - Replaced naive `{...}` slicing with a string/escape-aware balanced JSON object scanner so prose path placeholders like `/v1/orders/{orderId}` before the JSON payload never break parsing.
  - Added strict `http(s)://` validation for extracted remote MCPs, smart inline `stdio` command/args splitting (`npx -y ...`), and `stdio` CLI arg placeholder detection & fill-back.
  - Replaced `setInterval` polling with non-reentrant chained `setTimeout` + bounded consecutive error cutoff and terminal error short-circuiting so the UI never hangs indefinitely if a session or host exits.
  - Hardened backend `poll()` against `cancel()` races, enforced a 10-minute session timeout, switched parser isolation workspace to per-instance `0700` `mkdtemp` with automatic cleanup on `dispose()`, bounded HTTP doc fetch streams to 512 KiB while rejecting binary MIME types, preserved modal input focus & scroll across re-renders (plus IME-safe `Escape`), and unified backend `PLUGIN_VERSION` from `manifest.json`.

## 0.3.0 - 2026-12-06

- **Zero-Config CodexHost Session Parsing for Smart Import**: Removed the redundant custom OpenAI-compatible AI gateway settings (Base URL / API Key / Model) from both Settings and Smart Import. The plugin now automatically discovers the running CodexHost local session bridge (`cli-credentials.json`), lists available CodexHost Harnesses, and lets users click **Parse with CodexHost Session** directly to dispatch a read-only parsing session with live progress, thread link copy, cancellation, and automatic candidate + secret placeholder fill-back.
- **Hardened Credentials & Isolation**: Strictly validates same-user `0600` non-symlink loopback `cli-credentials.json` with live PID verification, and runs parsing sessions in an isolated scratch directory so upstream gateway secrets in `gateway-state.json` / `oauth-tokens.json` are never exposed.

## 0.2.0 - 2026-12-05

- **Smart Quick Import (Local + User AI Gateway)**: Paste any documentation URL (including GitHub repos), raw Markdown/prose docs, CLI commands (`claude mcp add`, `codex mcp add`, `npx`, `uvx`), cURL snippets, or JSON to auto-extract MCP servers & HTTP APIs with a beginner-friendly secret placeholder fill wizard.
- **User-Configured AI Assisted Doc Parser**: Configure your own OpenAI-compatible AI gateway (Base URL, API Key, Model) in settings or inline inside Smart Import to parse complex unstructured prose documentation into ready-to-import MCP/API configs, with built-in connection testing.
- **Pure-Node MCP OAuth 2.1 Real-Time Browser Authorization**: Automatic HTTP 401 detection, RFC 9728 / RFC 8414 / RFC 7591 (DCR) + PKCE S256 browser sign-in with local loopback callback, manual Client ID + fixed callback port fallback for non-DCR providers, per-upstream multi-account token isolation (`oauth-tokens.json`), automatic background & on-401 token refresh, and automatic tool probing upon sign-in.

## 0.1.0 - 2026-12-05

- Initial release of **MCP Unified Gateway** (`manifestVersion: 2`, Desktop + Web cross-platform, zero external dependencies).
- Local single Streamable HTTP MCP gateway (`/mcp` progressive 4-meta-tool mode + direct flatten mode, plus per-category direct endpoints `/mcp/c/<slug>`).
- Full CRUD for custom categories, upstream MCP servers (`stdio` / `Streamable HTTP` / `SSE` + `mcpServers` JSON batch import), custom HTTP API tools (form, cURL auto-parser, OpenAPI 3 JSON import), per-tool overrides, and local AI client sync targets.
- One-click copy config snippets for Claude Code CLI, Codex `config.toml`, Cursor / Antigravity / generic HTTP JSON, Claude Desktop (`mcp-remote`), and Group Chat / Group Memory instructions.
- One-click local AI client sync with comment-preserving Codex TOML patching and automatic pre-write backups & restore.
- Built-in Tool Playground, call audit logs, JSON export/import, and user-customizable data storage directory with automatic migration.
