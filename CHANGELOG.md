# Changelog

## 0.1.0 - 2026-12-05

- Initial release of **MCP Unified Gateway** (`manifestVersion: 2`, Desktop + Web cross-platform, zero external dependencies).
- Local single Streamable HTTP MCP gateway (`/mcp` progressive 4-meta-tool mode + direct flatten mode, plus per-category direct endpoints `/mcp/c/<slug>`).
- Full CRUD for custom categories, upstream MCP servers (`stdio` / `Streamable HTTP` / `SSE` + `mcpServers` JSON batch import), custom HTTP API tools (form, cURL auto-parser, OpenAPI 3 JSON import), per-tool overrides, and local AI client sync targets.
- One-click copy config snippets for Claude Code CLI, Codex `config.toml`, Cursor / Antigravity / generic HTTP JSON, Claude Desktop (`mcp-remote`), and Group Chat / Group Memory instructions.
- One-click local AI client sync with comment-preserving Codex TOML patching and automatic pre-write backups & restore.
- Built-in Tool Playground, call audit logs, JSON export/import, and user-customizable data storage directory with automatic migration.
