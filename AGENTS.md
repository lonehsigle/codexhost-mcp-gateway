# MCP Unified Gateway

- Keep the CodexHost plugin dependency-free and compatible with Node 22 ESM.
- Share configuration normalization between the backend and page in `shared/models.mjs` and keep both locales in `shared/i18n.mjs` in sync.
- Run `node --test test/gateway.test.mjs` for regression coverage and `node scripts/pack.mjs` to build the plugin ZIP.
