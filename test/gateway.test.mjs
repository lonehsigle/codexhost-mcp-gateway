/**
 * End-to-end automated test suite for MCP Unified Gateway (zero external dependencies).
 *
 * Covers:
 * 1. Parsers: mcpServers JSON, cURL (auth/headers/query/body), OpenAPI 3 import
 * 2. Full CRUD: categories, upstream MCPs (stdio + Streamable HTTP), custom HTTP APIs, tool overrides, AI targets
 * 3. Real local MCP Gateway protocol: auth, initialize, progressive meta-tools, per-category direct endpoints, hot reload
 * 4. One-click AI config sync (Codex TOML comment-preserving + JSON targets + automatic backup & restore)
 * 5. Custom storage directory switching & data migration across restarts
 * 6. Manifest & ZIP archive structural validation
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getBuiltinAiTargets,
  parseCodexTomlServers,
  parseDshCordisYamlServers,
  parseHermesYamlServers,
  patchCodexToml,
  patchDshCordisYaml,
  patchHermesYaml,
  PROJECT_MCP_FORMATS,
} from "../backend/ai-targets.mjs";
import { buildDocParserPrompt, readCliCredentialsFile } from "../backend/codexhost-session.mjs";
import { safeArgsPreview } from "../backend/gateway-server.mjs";
import { readBoundedJson, readBoundedText } from "../backend/http-utils.mjs";
import { activate, createGatewayController, fitIpcResponsePayload, sanitizeIpcPayload } from "../backend/index.mjs";
import {
  assertSafeOAuthEndpointUrl,
  discoverOAuthMetadata,
  hasExplicitAuthHeader,
  OAuthManager,
} from "../backend/oauth.mjs";
import { clearRegistryCache, MCP_PRESETS, resolveSmartMcpInput, searchMcpCatalog } from "../backend/registry.mjs";
import { extractFromDocumentLocal, parseAndNormalizeAiExtraction } from "../backend/smart-import.mjs";
import { atomicWriteJson, GatewayStore } from "../backend/store.mjs";
import { applyJsonBodyTemplate, executeCustomApi } from "../backend/upstream-api.mjs";
import { CliManager } from "../backend/upstream-cli.mjs";
import { preflightStdioConfig, UpstreamMcpManager, UpstreamRpcError } from "../backend/upstream-mcp.mjs";
import {
  assertSafePublicUrl,
  deriveRedditJsonUrl,
  parseFeedDocument,
  RSS_PRESETS,
  stripHtmlToText,
} from "../backend/upstream-rss.mjs";
import {
  BUILTIN_SKILL_PRESETS,
  DEFAULT_SKILL_SOURCES,
  assertSafeRemoteSkillUrl,
  buildSkillMarkdown,
  getLocalSkillScanDirs,
  normalizeSafeRelativePath,
  parseSkillMarkdown,
  resolveSkillInput,
} from "../backend/skills-hub.mjs";
import { PLUGIN_VERSION } from "../backend/version.mjs";
import { renderModal } from "../page/modals.mjs";
import { renderCatalogTab } from "../page/tabs/catalog.mjs";
import { createTranslator, MESSAGES } from "../shared/i18n.mjs";
import {
  buildCatalogSnapshot,
  buildCliInputSchema,
  buildGatewayBaseUrl,
  buildOpmlXml,
  compressToolResult,
  extractPathParams,
  findMissingEnvVars,
  formatHostForUrl,
  isSafeOAuthUrl,
  isToolAllowedInReadOnlyMode,
  normalizeCliConfig,
  normalizeFeedUrlInput,
  parseCliArgs,
  parseCurlCommand,
  parseMcpServersJson,
  parseOpenApiSpec,
  parseOpmlXml,
  parseSingleLineStdioCommand,
  redactExportBundle,
  resolveEnvPlaceholders,
  sanitizeToolAnnotations,
} from "../shared/models.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mockStdioPath = path.join(__dirname, "mock-stdio-mcp.mjs");

async function startMockServers({ listTools, onInitialize } = {}) {
  // 1. Mock upstream Streamable HTTP MCP server
  const mcpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      onInitialize?.(req);
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "mock-http-sess" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      if (listTools) {
        const reply = await listTools(body.params, req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...reply }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "sum_numbers",
                description: "Add two numbers",
                inputSchema: {
                  type: "object",
                  properties: { a: { type: "number" }, b: { type: "number" } },
                  required: ["a", "b"],
                },
              },
            ],
          },
        }),
      );
      return;
    }
    if (body.method === "tools/call" && body.params?.name === "sum_numbers") {
      const a = Number(body.params.arguments?.a || 0);
      const b = Number(body.params.arguments?.b || 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: `SUM=${a + b}` }],
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // 2. Mock arbitrary REST API server
  const apiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        auth: req.headers.authorization || null,
        apiKey: req.headers["x-api-key"] || null,
        body: bodyText ? JSON.parse(bodyText) : null,
      }),
    );
  });

  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));

  return {
    mcpUrl: `http://127.0.0.1:${mcpServer.address().port}/mcp`,
    apiBaseUrl: `http://127.0.0.1:${apiServer.address().port}`,
    close: async () => {
      await new Promise((r) => mcpServer.close(r));
      await new Promise((r) => apiServer.close(r));
    },
  };
}

async function rpcPost(url, payload, token = null) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test("parsers handle mcpServers JSON, cURL, and OpenAPI 3 cleanly", () => {
  const mcpList = parseMcpServersJson(
    JSON.stringify({
      mcpServers: {
        local_tool: { command: "node", args: ["server.js"], env: { MODE: "dev" } },
        remote_http: { url: "https://mcp.example.com/mcp", headers: { "X-Test": "1" } },
      },
    }),
  );
  assert.equal(mcpList.length, 2);
  assert.equal(mcpList[0].transport, "stdio");
  assert.equal(mcpList[1].transport, "http");

  const curlDraft = parseCurlCommand(
    `curl -X POST "https://api.example.com/v1/users/{id}?verbose=true" \\\n  -H "Authorization: Bearer secret123" \\\n  -H "X-Tenant: acme" \\\n  -d '{"role":"admin","count":3}'`,
  );
  assert.equal(curlDraft.method, "POST");
  assert.equal(curlDraft.url, "https://api.example.com/v1/users/{id}");
  assert.equal(curlDraft.auth.type, "bearer");
  assert.equal(curlDraft.auth.token, "secret123");
  assert.equal(curlDraft.headers["X-Tenant"], "acme");
  assert.deepEqual(curlDraft.queryParams, ["verbose"]);
  assert.equal(curlDraft.inputSchema.properties.role.type, "string");
  assert.equal(curlDraft.inputSchema.properties.count.type, "integer");
  assert.ok(curlDraft.inputSchema.required.includes("id"));

  const openApiDrafts = parseOpenApiSpec(
    JSON.stringify({
      openapi: "3.0.0",
      servers: [{ url: "https://svc.example.com" }],
      paths: {
        "/orders/{orderId}": {
          get: {
            operationId: "getOrder",
            summary: "Fetch an order by id",
            parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }],
          },
        },
      },
    }),
  );
  assert.equal(openApiDrafts.length, 1);
  assert.equal(openApiDrafts[0].name, "getOrder");
  assert.equal(openApiDrafts[0].url, "https://svc.example.com/orders/{orderId}");
});

test("patchCodexToml preserves comments and unrelated sections while upserting/removing gateway", () => {
  const original = `# My Codex config\nmodel = "gpt-5"\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"\n`;
  const inserted = patchCodexToml(original, "mcp-gateway", {
    url: "http://127.0.0.1:4399/mcp",
    authHeader: "Bearer mgw_abc",
  });
  assert.match(inserted, /# My Codex config/);
  assert.match(inserted, /\[mcp_servers\.other\]/);
  assert.match(inserted, /\[mcp_servers\.mcp-gateway\]/);
  assert.match(inserted, /Bearer mgw_abc/);

  const removed = patchCodexToml(inserted, "mcp-gateway", null);
  assert.match(removed, /\[mcp_servers\.other\]/);
  assert.doesNotMatch(removed, /mcp-gateway/);
});

test("full gateway lifecycle: CRUD, stdio+HTTP MCP & HTTP API aggregation, progressive + category endpoints, AI sync & custom storage migration", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gateway-test-"));
  const defaultDataDir = path.join(tmpBase, "default-data");
  const customDataDir = path.join(tmpBase, "custom-data");
  const fakeHome = path.join(tmpBase, "home");
  const mocks = await startMockServers();

  // Pick a random free port by binding transiently or passing high test port after init
  const controller = createGatewayController({
    dataDir: defaultDataDir,
    home: fakeHome,
    platform: "darwin",
    codexHostEnv: {},
  });

  try {
    await controller.store.init();
    // Use an ephemeral free port (0) or dynamic high port to avoid conflicts in CI
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    const overview0 = await controller.buildOverview();
    assert.equal(overview0.gateway.status.running, true);
    const rootEndpoint = overview0.gateway.status.endpointUrl;
    const token = overview0.gateway.token;

    // 1. Unauthorized call rejected with 401
    const unauth = await rpcPost(rootEndpoint, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(unauth.status, 401);

    // 2. Category CRUD
    const { category: catOps } = await controller.saveCategory({
      name: "运维工具",
      slug: "ops",
      description: "Operations and diagnostics",
      color: "#2563eb",
    });
    const { category: catData } = await controller.saveCategory({
      name: "数据接口",
      slug: "data",
      description: "REST APIs",
      color: "#059669",
    });

    // 3. Add stdio MCP + probe tools + disable dangerous tool
    const { upstream: stdioUp } = await controller.saveUpstream({
      name: "local_stdio",
      categoryId: catOps.id,
      transport: "stdio",
      command: process.execPath,
      args: [mockStdioPath],
    });
    const probeStdio = await controller.probeUpstream({ id: stdioUp.id });
    assert.equal(probeStdio.tools.length, 2);

    // Disable `danger_wipe` via tool override
    await controller.saveToolOverride({
      toolId: `mcp:${stdioUp.id}:danger_wipe`,
      enabled: false,
    });

    // 4. Add HTTP MCP + probe tools
    const { upstream: httpUp } = await controller.saveUpstream({
      name: "remote_math",
      categoryId: catOps.id,
      transport: "http",
      url: mocks.mcpUrl,
    });
    const probeHttp = await controller.probeUpstream({ id: httpUp.id });
    assert.equal(probeHttp.tools.length, 1);

    // 5. Add Custom HTTP API tool (path param + query + bearer auth + JSON body)
    const { api: customApi } = await controller.saveApi({
      name: "update_ticket",
      categoryId: catData.id,
      description: "Update a ticket via REST API",
      method: "POST",
      url: `${mocks.apiBaseUrl}/tickets/{ticketId}`,
      auth: { type: "bearer", token: "upstream-secret-999" },
      queryParams: ["dryRun"],
      inputSchema: {
        type: "object",
        properties: {
          ticketId: { type: "string" },
          dryRun: { type: "string" },
          status: { type: "string" },
        },
        required: ["ticketId"],
      },
    });
    assert.ok(customApi.id);

    // 6. Verify root `/mcp` in progressive mode exposes 4 meta-tools
    const initRes = await rpcPost(
      rootEndpoint,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      token,
    );
    assert.equal(initRes.status, 200);
    assert.equal(initRes.body.result.protocolVersion, "2025-03-26");

    const listMeta = await rpcPost(
      rootEndpoint,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      token,
    );
    assert.deepEqual(
      listMeta.body.result.tools.map((x) => x.name),
      ["hub_list_categories", "hub_search_tools", "hub_describe_tool", "hub_call_tool"],
    );

    // Search tools -> danger_wipe must be hidden (only 3 active tools: echo_upper, sum_numbers, update_ticket)
    const searchRes = await rpcPost(
      rootEndpoint,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hub_search_tools", arguments: {} },
      },
      token,
    );
    const searchPayload = JSON.parse(searchRes.body.result.content[0].text);
    assert.equal(searchPayload.count, 3);
    assert.ok(!searchPayload.tools.some((t) => t.originalName === "danger_wipe"));

    // Call stdio MCP tool through hub_call_tool
    const stdioCall = await rpcPost(
      rootEndpoint,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "hub_call_tool",
          arguments: { toolId: `mcp:${stdioUp.id}:echo_upper`, arguments: { text: "hello gateway" } },
        },
      },
      token,
    );
    assert.equal(stdioCall.body.result.content[0].text, "UPPER:HELLO GATEWAY");

    // Disabled tool must be blocked even if called directly by toolId
    const blockedCall = await rpcPost(
      rootEndpoint,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "hub_call_tool",
          arguments: { toolId: `mcp:${stdioUp.id}:danger_wipe`, arguments: {} },
        },
      },
      token,
    );
    assert.equal(blockedCall.body.result.isError, true);

    // 7. Verify category direct endpoint `/mcp/c/data` exposes `update_ticket` natively and executes HTTP API
    const dataEndpoint = `${rootEndpoint}/c/data`;
    const dataTools = await rpcPost(dataEndpoint, { jsonrpc: "2.0", id: 6, method: "tools/list" }, token);
    assert.equal(dataTools.body.result.tools.length, 1);
    assert.equal(dataTools.body.result.tools[0].name, "update_ticket");

    const apiCall = await rpcPost(
      dataEndpoint,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "update_ticket",
          arguments: { ticketId: "T-42", dryRun: "1", status: "closed" },
        },
      },
      token,
    );
    assert.equal(apiCall.body.result.isError, false);
    assert.match(apiCall.body.result.content[0].text, /"path": "\/tickets\/T-42"/);
    assert.match(apiCall.body.result.content[0].text, /"dryRun": "1"/);
    assert.match(apiCall.body.result.content[0].text, /"status": "closed"/);
    assert.match(apiCall.body.result.content[0].text, /Bearer upstream-secret-999/);

    // Call HTTP MCP via `/mcp/c/ops`
    const opsEndpoint = `${rootEndpoint}/c/ops`;
    const mathCall = await rpcPost(
      opsEndpoint,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "remote_math_sum_numbers", arguments: { a: 17, b: 25 } },
      },
      token,
    );
    assert.equal(mathCall.body.result.content[0].text, "SUM=42");

    // 8. One-click snippets include groupPrompt and category URL
    const snippets = controller.getSnippets({ categorySlug: "ops" });
    assert.ok(snippets.claudeCode.includes("/mcp/c/ops"));
    assert.ok(snippets.groupPrompt.includes("运维工具"));

    // 9. One-click AI Target sync (Codex TOML + Custom JSON target) with backup & restore
    const codexPath = path.join(fakeHome, ".codex", "config.toml");
    await controller.store.createBackup({ targetId: "seed", targetName: "seed", targetPath: codexPath, content: "" });
    const customTargetPath = path.join(tmpBase, "my-custom-ai.json");
    await writeFile(customTargetPath, JSON.stringify({ existingKey: true, mcpServers: { keepMe: { url: "https://keep" } } }), "utf8");

    const { target: customTgt } = await controller.saveCustomTarget({
      name: "My Custom AI",
      path: customTargetPath,
      format: "json-mcp-servers",
      serverName: "my-hub",
    });
    const syncRes = await controller.syncTarget({ targetId: customTgt.id, serverName: "my-hub" });
    assert.equal(syncRes.result.removed, false);

    const writtenCustom = JSON.parse(await readFile(customTargetPath, "utf8"));
    assert.equal(writtenCustom.existingKey, true);
    assert.equal(writtenCustom.mcpServers.keepMe.url, "https://keep");
    assert.equal(writtenCustom.mcpServers["my-hub"].url, rootEndpoint);

    // Restore backup reverts customTargetPath
    const ovWithBackup = await controller.buildOverview();
    const targetBackup = ovWithBackup.backups.find((b) => b.targetId === customTgt.id);
    assert.ok(targetBackup);
    await controller.restoreBackup({ backupId: targetBackup.id });
    const restoredCustom = JSON.parse(await readFile(customTargetPath, "utf8"));
    assert.equal(restoredCustom.mcpServers["my-hub"], undefined);
    assert.equal(restoredCustom.mcpServers.keepMe.url, "https://keep");

    // Delete custom target
    await controller.deleteCustomTarget({ id: customTgt.id });

    // 10. Custom storage directory switch + migration persists across fresh controller restart
    const storageRes = await controller.setStorageLocation({
      customStorageDir: customDataDir,
      migrate: true,
    });
    assert.equal(storageRes.storage.activeStorageDir, customDataDir);
    const migratedState = JSON.parse(await readFile(path.join(customDataDir, "gateway-state.json"), "utf8"));
    assert.equal(migratedState.categories.length, 2);
    assert.equal(migratedState.upstreams.length, 2);
    assert.equal(migratedState.apis.length, 1);

    await controller.dispose();

    // Re-open with same defaultDataDir -> must follow pointer to customDataDir automatically!
    const controller2 = createGatewayController({
      dataDir: defaultDataDir,
      home: fakeHome,
      platform: "darwin",
      codexHostEnv: {},
    });
    try {
      await controller2.store.init();
      assert.equal(controller2.store.getStorageInfo().activeStorageDir, customDataDir);
      assert.equal(controller2.store.state.categories.length, 2);
      assert.equal(controller2.store.state.apis.length, 1);
    } finally {
      await controller2.dispose();
    }
  } finally {
    await controller.dispose();
    await mocks.close();
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("tools/list follows opaque cursors once per concurrent probe and keeps the first duplicate", async () => {
  const requests = [];
  const cursor = " next+/= 1 ";
  const mocks = await startMockServers({
    listTools(params, request) {
      requests.push([params, request.headers["mcp-session-id"]]);
      if (!Object.hasOwn(params, "cursor")) return { result: { tools: [{ name: "first" }], nextCursor: cursor } };
      if (params.cursor === cursor) return { result: { tools: [], nextCursor: "last" } };
      return { result: { tools: [{ name: " first ", description: "duplicate" }, { name: "last" }] } };
    },
  });
  const manager = new UpstreamMcpManager({ runtimeEnv: {} });
  const upstream = { id: "multi", name: "multi", transport: "http", url: mocks.mcpUrl };
  try {
    const [first, second] = await Promise.all([
      manager.probeAndListTools(upstream),
      manager.probeAndListTools({ ...upstream }),
    ]);
    assert.deepEqual(first.map((tool) => tool.name), ["first", "last"]);
    assert.equal(first[0].description, "");
    assert.deepEqual(second, first);
    assert.deepEqual(requests, [{}, { cursor }, { cursor: "last" }].map((params) => [params, "mock-http-sess"]));
    await manager.probeAndListTools(upstream);
    assert.equal(requests.length, 6);
  } finally {
    manager.dispose();
    await mocks.close();
  }
});

test("partial or malformed paged probes keep the last complete tools in memory and on disk", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mgw-partial-"));
  const dataDir = path.join(home, "data");
  const controller = createGatewayController({ dataDir, home, codexHostEnv: {} });
  let reply = { result: { tools: [{ name: "known" }] } };
  const mocks = await startMockServers({ listTools: () => reply });
  try {
    await controller.store.init();
    const { upstream } = await controller.saveUpstream({ name: "paged", transport: "http", url: mocks.mcpUrl });
    const id = upstream.id;
    await controller.probeUpstream({ id });
    reply = { result: { tools: [{ name: "partial" }], nextCursor: "repeat" } };
    const batch = await controller.probeUpstreamsBatch();
    assert.equal(batch.failed, 1);
    assert.match(batch.results[0].error, /cursor/i);
    assert.deepEqual(batch.overview.tools.map((tool) => tool.originalName), ["known"]);
    reply = { result: { tools: [], nextCursor: 2 } };
    await assert.rejects(controller.probeUpstream({ id }), /cursor/i);
    reply = { result: {} };
    await assert.rejects(controller.probeUpstream({ id }), /tools\/list/);
    reply = { result: { tools: Array.from({ length: 10001 }, (_, index) => ({ name: `tool_${index}` })) } };
    await assert.rejects(controller.probeUpstream({ id }), /10000 tools/);
    const saved = await new GatewayStore(dataDir, { home }).init();
    assert.deepEqual(saved.upstreams[0].discoveredTools.map((tool) => tool.name), ["known"]);
    reply = { result: { tools: [] } };
    const cleared = await controller.probeUpstream({ id });
    assert.equal(cleared.overview.tools.length, 0);
    assert.equal(cleared.overview.upstreams[0].lastProbeError, null);
  } finally {
    await controller.dispose();
    await mocks.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("editing an upstream while probing cannot publish old results or evict its new connection", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mgw-probe-edit-"));
  const controller = createGatewayController({ dataDir: path.join(home, "data"), home, codexHostEnv: {} });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let defer = false;
  const initializations = [];
  const mocks = await startMockServers({
    onInitialize: (request) => initializations.push(request.url),
    async listTools(params, request) {
      if (request.url === "/new") return { result: { tools: [{ name: "new" }] } };
      if (defer) {
        started.resolve();
        await release.promise;
      }
      return { result: { tools: [{ name: "old" }] } };
    },
  });
  try {
    await controller.store.init();
    const { upstream } = await controller.saveUpstream({ name: "one", transport: "http", url: mocks.mcpUrl });
    const id = upstream.id;
    await controller.probeUpstream({ id });
    const renamed = await controller.saveUpstream({ ...upstream, name: "renamed" });
    assert.equal(renamed.overview.tools[0].originalName, "old");
    defer = true;
    const batch = controller.probeUpstreamsBatch();
    await started.promise;
    const edited = await controller.saveUpstream({ ...renamed.upstream, url: new URL("/new", mocks.mcpUrl).href });
    assert.equal(edited.overview.tools.length, 0);
    assert.equal(edited.upstream.lastProbedAt, null);
    await controller.probeUpstream({ id });
    release.resolve();
    const result = await batch;
    assert.equal(result.skipped, 1);
    assert.equal(result.passed, 0);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.overview.tools.map((tool) => tool.originalName), ["new"]);
    assert.equal(result.overview.upstreams[0].lastProbeError, null);
    await controller.probeUpstream({ id });
    assert.deepEqual(initializations, ["/mcp", "/new"]);
  } finally {
    release.resolve();
    await controller.dispose();
    await mocks.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("batch probes skip queued upstreams disabled before their turn", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mgw-queued-"));
  const controller = createGatewayController({ dataDir: path.join(home, "data"), home, codexHostEnv: {} });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const mocks = await startMockServers({
    async listTools() {
      count += 1;
      if (count === 4) started.resolve();
      await release.promise;
      return { result: { tools: [] } };
    },
  });
  try {
    await controller.store.init();
    for (let index = 0; index < 5; index += 1) {
      await controller.saveUpstream({ name: `queued_${index}`, transport: "http", url: mocks.mcpUrl });
    }
    const batch = controller.probeUpstreamsBatch();
    await started.promise;
    const queued = controller.store.state.upstreams.at(-1);
    await controller.toggleUpstream({ id: queued.id, enabled: false });
    release.resolve();
    const result = await batch;
    assert.equal(result.total, 5);
    assert.equal(result.passed, 4);
    assert.equal(result.skipped, 1);
    assert.equal(result.results.at(-1).id, queued.id);
    assert.equal(queued.lastProbedAt, null);
    assert.equal(count, 4);
  } finally {
    release.resolve();
    await controller.dispose();
    await mocks.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("progressive tool discovery pages after filters and can call the last tool from a paged batch", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mgw-discovery-"));
  const controller = createGatewayController({ dataDir: path.join(home, "data"), home, codexHostEnv: {} });
  const inputSchema = {
    type: "object",
    properties: { a: { $ref: "#/$defs/operand" }, b: { $ref: "#/$defs/operand" } },
    $defs: { operand: { type: "number", minimum: 0 } },
    oneOf: [{ required: ["a", "b"] }, { maxProperties: 0 }],
    additionalProperties: false,
  };
  const mocks = await startMockServers({
    listTools: ({ cursor }) => cursor
      ? { result: { tools: [{ name: "sum_numbers", inputSchema }] } }
      : { result: { tools: Array.from({ length: 125 }, (_, index) => ({ name: `numbers_${index}` })), nextCursor: "more" } },
  });
  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    const { endpointUrl } = await controller.gatewayServer.start();
    const { category } = await controller.saveCategory({ name: "Math", slug: "math" });
    const { upstream } = await controller.saveUpstream({ name: "remote", transport: "http", url: mocks.mcpUrl, categoryId: category.id });
    const batch = await controller.probeUpstreamsBatch();
    assert.equal(batch.results[0].toolCount, 126);
    await controller.saveToolOverride({ toolId: `mcp:${upstream.id}:numbers_0`, enabled: false });
    await controller.saveToolOverride({ toolId: `mcp:${upstream.id}:numbers_1`, categoryId: null });
    const rpc = async (method, params, suffix = "") => {
      const response = await rpcPost(endpointUrl + suffix, { jsonrpc: "2.0", id: 1, method, params }, controller.store.state.gateway.token);
      return response.body.result;
    };
    const meta = await rpc("tools/list", {});
    assert.equal(meta.tools.find((tool) => tool.name === "hub_search_tools").inputSchema.properties.offset.minimum, 0);
    const search = async (args) => {
      const response = await rpc("tools/call", { name: "hub_search_tools", arguments: { category: "math", query: "numbers", ...args } });
      return JSON.parse(response.content[0].text);
    };
    const first = await search({ limit: 200 });
    assert.equal(first.count, 100);
    assert.equal(first.total, 124);
    assert.equal(first.nextOffset, 100);
    const last = await search({ offset: first.nextOffset });
    assert.equal(last.count, 24);
    assert.equal(last.nextOffset, null);
    assert.equal(new Set([...first.tools, ...last.tools].map((tool) => tool.toolId)).size, 124);
    assert.equal((await search({ offset: 999 })).count, 0);
    assert.equal((await search({ offset: -1 })).count, 30);
    const finalTool = last.tools.at(-1);
    const direct = await rpc("tools/list", {}, "/c/math");
    assert.equal(direct.tools.length, 124);
    assert.equal(direct.tools.at(-1).name, finalTool.exposedName);
    assert.deepEqual(direct.tools.at(-1).inputSchema, inputSchema);
    const description = await rpc("tools/call", { name: "hub_describe_tool", arguments: { toolId: finalTool.toolId } });
    assert.deepEqual(JSON.parse(description.content[0].text).inputSchema, inputSchema);
    const result = await rpc("tools/call", { name: "hub_call_tool", arguments: { toolId: finalTool.toolId, arguments: { a: 5, b: 9 } } });
    assert.equal(result.content[0].text, "SUM=14");
    const restored = await controller.importBundle({ jsonText: JSON.stringify(controller.exportBundle()), replace: true });
    assert.deepEqual(restored.overview.tools.at(-1).inputSchema, inputSchema);
  } finally {
    await controller.dispose();
    await mocks.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("more than 1000 truncated MCP names remain unique and stable across catalog builds", () => {
  const upstream = {
    id: "long", name: "long".repeat(16),
    discoveredTools: Array.from({ length: 1050 }, (_, index) => ({ name: `lookup_${index}` })),
  };
  const names = () => buildCatalogSnapshot({ upstreams: [upstream] }).tools.map((tool) => tool.exposedName);
  const first = names();
  assert.equal(new Set(first).size, 1050);
  assert.ok(first.every((name) => name.length <= 64));
  assert.equal(first[1], `${upstream.name.slice(0, 62)}_2`);
  assert.deepEqual(names(), first);
});

test("catalog and tool drawer limit rendered rows, search across pages and keep the chosen tool", () => {
  const previous = globalThis.document;
  const nodes = [];
  const createElement = (tag) => {
    const node = {
      tag, style: {}, dataset: {}, children: [],
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); },
      setAttribute(key, value) { this[key] = value; },
      addEventListener(event, handler) { this[event] = handler; },
    };
    nodes.push(node);
    return node;
  };
  globalThis.document = { createElement, createElementNS: (_, tag) => createElement(tag), createTextNode: (text) => text };
  try {
    const upstream = {
      id: "sample", name: "sample", transport: "http", url: "https://example.com/mcp",
      discoveredTools: Array.from({ length: 52 }, (_, index) => ({ name: `lookup_${index}` })),
    };
    const toolId = "mcp:sample:lookup_51";
    const catalog = buildCatalogSnapshot({ upstreams: [upstream], toolOverrides: { [toolId]: { alias: "find_me", description: "查找文档" } } });
    const state = {
      overview: { upstreams: [upstream], tools: catalog.tools, gateway: {} },
      expandedUpstreams: new Set([upstream.id]), probingIds: new Set(),
      selectedCategory: "all", typeFilter: "all", statusFilter: "all", search: "",
    };
    const translate = createTranslator("zh-CN");
    let toggled;
    const actions = {
      toggleToolEnabled(tool) { toggled = tool.toolId; },
      rerender() {
        nodes.length = 0;
        renderModal({ state, actions, t: translate });
      },
    };
    const names = () => nodes.filter((node) => node.className === "mg-tool-name").map((node) => node.children[0]);
    const button = (label) => nodes.find((node) => node.tag === "button" && node.children.includes(translate(label)));
    const search = (value, isComposing = false) => nodes.find((node) => node.type === "search").input({ target: { value }, isComposing });
    renderCatalogTab({ state, actions, t: translate });
    assert.equal(names().length, 25);
    state.modal = { type: "tools-drawer", upstreamId: upstream.id };
    actions.rerender();
    assert.equal(names().length, 25);
    button("action.nextPage").click();
    button("action.nextPage").click();
    assert.deepEqual(names(), ["sample_lookup_50", "find_me"]);
    assert.ok(Object.hasOwn(button("action.nextPage"), "disabled"));
    button("action.previousPage").click();
    search("查找", true);
    assert.equal(names().length, 25);
    for (const query of ["查找文档", "LOOKUP_51", "find_me"]) {
      search(query);
      assert.equal(state.modal.toolPage, 0);
      assert.deepEqual(names(), ["find_me"]);
    }
    nodes.find((node) => node.role === "switch").click();
    assert.equal(toggled, toolId);
    search("no match");
    assert.deepEqual(names(), []);
    search("");
    assert.equal(names().length, 25);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("CLI templates only bind declared string values and keep local settings private", async () => {
  const args = parseCliArgs("search\n--query={text}\n--\n{text}\n${LANG}");
  assert.deepEqual(buildCliInputSchema(args), {
    type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false,
  });
  assert.deepEqual(parseCliArgs('["a b", "", "{input}"]'), ["a b", "", "{input}"]);
  const templates = ["--token={value}", "--password", "{password}", "--api-key=${KEY}"];
  assert.deepEqual(redactExportBundle({ clis: [{ args: templates }] }).clis[0].args, templates);
  assert.throws(() => parseCliArgs('["unfinished"'), SyntaxError);
  for (const template of ["{constructor}", "{__proto__}", "{foo}/bar", "{a}{b}", "bad\0arg", 1]) {
    assert.throws(() => buildCliInputSchema([template]));
  }
  assert.throws(() => normalizeCliConfig({ name: "demo", command: "{program}" }), /executable/);
  assert.throws(() => normalizeCliConfig({ name: "demo", command: "node", cwd: "{dir}" }), /directory/);
  assert.throws(() => normalizeCliConfig({ name: "demo", command: "node", env: { "A=B": "c" } }), /environment/);
  const manager = new CliManager({ home: repoRoot, runtimeEnv: { LOCAL_MESSAGE: "from-config", PRIVATE_VALUE: "hidden" } });
  const cli = normalizeCliConfig({
    name: "demo",
    command: process.execPath,
    args: ["-e", "console.log(JSON.stringify([process.argv.slice(1), process.env.MESSAGE, process.env.PRIVATE_VALUE]))", "--", "--query={text}", "{text}", "${LOCAL_MESSAGE}"],
    env: { MESSAGE: "${LOCAL_MESSAGE}" },
    enabled: true,
  });
  const text = "--literal $& ${PRIVATE_VALUE} | test && a b\n你好";
  const result = await manager.run(cli, { text });
  assert.deepEqual(JSON.parse(result.content[0].text), [[`--query=${text}`, text, "from-config"], "from-config", null]);
  for (const invalid of [{}, { text: 1 }, { text: ["x"] }, { text: "\0" }, { text, command: "another" }, []]) {
    await assert.rejects(manager.run(cli, invalid), /CLI argument/);
  }
  await assert.rejects(manager.run({ ...cli, args: ["{text}"] }, { text: "--version" }), /cannot start/);
  await assert.rejects(manager.run({ ...cli, env: { LANG: "${NOT_SET}" } }, { text }), /NOT_SET/);
});

test("CLI tools keep existing RSS and Skills tool names stable on collision", () => {
  const names = ["rss_list_feeds", "skills_list"];
  const { tools } = buildCatalogSnapshot({
    feeds: [{ id: "feed" }],
    skills: [{ id: "skill" }],
    clis: names.map((name) => ({ id: name, name, args: [], enabled: true })),
  });
  for (const name of names) {
    assert.equal(tools.find((tool) => tool.exposedName === name)?.sourceType, name.split("_")[0]);
    const cli = tools.find((tool) => tool.toolId === `cli:${name}`);
    assert.ok(cli?.enabled && cli.exposedName !== name);
  }
});

test("CLI gateway lifecycle, category isolation, playground, overrides and disabled bundle import", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mcp-gateway-cli-"));
  const dataDir = path.join(home, "data");
  const controller = createGatewayController({ dataDir, home, codexHostEnv: {} });
  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    const { endpointUrl } = await controller.gatewayServer.start();
    const token = controller.store.state.gateway.token;
    const rpc = async (scope, method, params = {}) => {
      const response = await rpcPost(endpointUrl + scope, { jsonrpc: "2.0", id: 1, method, params }, token);
      assert.equal(response.status, 200);
      return response.body.result;
    };
    const { category } = await controller.saveCategory({ name: "Local" });
    const config = {
      name: "print_text",
      categoryId: category.id,
      command: process.execPath,
      args: ["-e", "console.log(JSON.stringify([process.argv[1],process.cwd()]))", "--", "{text}", "--token", "private-arg"],
      env: { API_KEY: "private-env", MESSAGE: "${MISSING_VALUE}" },
      cwd: "~",
    };
    const { cli, overview } = await controller.saveCli(config);
    const toolId = `cli:${cli.id}`;
    assert.equal(cli.enabled, false);
    assert.deepEqual(overview.missingEnvByResource[toolId], ["MISSING_VALUE"]);
    assert.equal(overview.enabledToolCount, 0);
    await assert.rejects(controller.testTool({ toolId, arguments: { text: "test" } }), /disabled/);
    const edited = await controller.saveCli({ ...cli, env: { API_KEY: "private-env" }, enabled: true });
    assert.equal(edited.overview.clis.length, 1);
    assert.equal(edited.overview.categories[0].enabledTools, 1);
    assert.equal(edited.overview.missingEnvByResource[toolId], undefined);
    const search = await rpc("", "tools/call", { name: "hub_search_tools", arguments: { query: "print_text" } });
    assert.equal(JSON.parse(search.content[0].text).tools[0].toolId, toolId);
    const list = await rpc("/c/local", "tools/list");
    assert.deepEqual(list.tools[0].inputSchema.required, ["text"]);
    assert.doesNotMatch(JSON.stringify(list), /private-arg|private-env|process\.cwd/);
    const call = { name: "print_text", arguments: { text: "private-input" } };
    const direct = await rpc("/c/local", "tools/call", call);
    const [echoed, cwd] = JSON.parse(direct.content[0].text);
    assert.equal(echoed, call.arguments.text);
    assert.equal(path.basename(cwd), path.basename(home));
    assert.equal((await rpc("/c/uncategorized", "tools/call", call)).isError, true);
    const progressive = await rpc("", "tools/call", { name: "hub_call_tool", arguments: { toolId, arguments: call.arguments } });
    assert.deepEqual(progressive, direct);
    assert.equal((await rpc("/c/local", "tools/call", { ...call, arguments: {} })).isError, true);
    const playground = await controller.testTool({ toolId, arguments: call.arguments });
    assert.deepEqual(playground.result, direct);
    assert.doesNotMatch(JSON.stringify(playground.logs), /private-input|private-env|private-arg/);
    await controller.saveToolOverride({ toolId, alias: "local_echo", categoryId: category.id, enabled: false });
    assert.equal((await rpc("/c/local", "tools/list")).tools.length, 0);
    await controller.saveToolOverride({ toolId, enabled: true });
    await controller.updateGatewayConfig({ rootMode: "direct" });
    assert.equal((await rpc("", "tools/list")).tools[0].name, "local_echo");
    const reloaded = await new GatewayStore(dataDir, { home }).init();
    assert.equal(reloaded.clis[0].enabled, true);
    await controller.saveCategory({ ...category, enabled: false });
    await assert.rejects(controller.testTool({ toolId, arguments: call.arguments }), /disabled/);
    await controller.saveCategory(category);
    const bundle = controller.exportBundle();
    assert.doesNotMatch(JSON.stringify(bundle), /private-env|private-arg/);
    assert.equal(bundle.clis[0].args.at(-1), "<REDACTED>");
    assert.equal(bundle.clis[0].env.API_KEY, "<REDACTED>");
    const imported = await controller.importBundle({ jsonText: JSON.stringify(bundle), replace: true });
    const restored = imported.overview.clis[0];
    assert.equal(imported.redactedCount, 2);
    assert.notEqual(restored.id, cli.id);
    assert.equal(restored.categoryId, imported.overview.categories[0].id);
    assert.equal(restored.enabled, false);
    assert.equal(imported.overview.tools[0].exposedName, "local_echo");
    assert.equal(imported.overview.tools[0].enabled, false);
    await controller.toggleCli({ id: restored.id, enabled: true });
    await controller.deleteCategory({ id: restored.categoryId });
    assert.equal((await rpc("/c/uncategorized", "tools/list")).tools[0].name, "local_echo");
    await controller.toggleCli({ id: restored.id });
    assert.equal((await rpc("", "tools/list")).tools.length, 0);
    const deleted = await controller.deleteCli({ id: restored.id });
    assert.deepEqual(deleted.overview.toolOverrides, {});
    assert.deepEqual(deleted.overview.clis, []);
  } finally {
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

test("CLI reports exit status, missing executables, output limits, timeout and disposal", async () => {
  const manager = new CliManager({ home: repoRoot, runtimeEnv: {} });
  const run = (script) => manager.run(normalizeCliConfig({
    name: "fixture", command: process.execPath, args: ["-e", script], timeoutMs: 1000, enabled: true,
  }), {});
  const failed = await run('console.error("diagnostic"); process.exitCode = 7');
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /code 7/);
  assert.match(failed.content[1].text, /diagnostic/);
  await assert.rejects(manager.run(normalizeCliConfig({
    name: "missing", command: path.join(repoRoot, "nonexistent-cli"), enabled: true,
  }), {}), /ENOENT/);
  await assert.rejects(run('process.stdout.write("a".repeat(300000)); process.stderr.write("b".repeat(300000))'), /512 KiB/);
  await assert.rejects(run("setTimeout(() => {}, 60000)"), /timed out/);
  const pending = run("setTimeout(() => {}, 60000)");
  manager.dispose();
  await assert.rejects(pending, /cancelled/);
  assert.equal(manager.active.size, 0);
  await assert.rejects(run("console.log(1)"), /disposed/);
});

test("packed extension ZIP exists and satisfies CodexHost manifestVersion 2 limits", async () => {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.id, "mcp-gateway");
  assert.equal(PLUGIN_VERSION, manifest.version);

  const zipPath = path.join(repoRoot, "dist", `${manifest.id}-${manifest.version}.zip`);
  const info = await stat(zipPath);
  assert.ok(info.size > 5000 && info.size < 64 * 1024 * 1024);

  const iconBytes = await readFile(path.join(repoRoot, manifest.icon));
  assert.ok(iconBytes.length <= 128 * 1024);
  // PNG magic header
  assert.deepEqual([...iconBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("smart import extracts CLI/JSON/cURL locally and parses prose docs via zero-config CodexHost session", async () => {
  const messyDoc = `
# Vendor Integration Guide

Quick install via Claude CLI:
\`\`\`bash
claude mcp add --transport http notion_docs https://mcp.notion.example/mcp --header "Authorization: Bearer <YOUR_NOTION_TOKEN>"
\`\`\`

Or run local MCP:
\`\`\`json
{
  "mcpServers": {
    "tavily": {
      "command": "npx",
      "args": ["-y", "tavily-mcp"],
      "env": { "TAVILY_API_KEY": "YOUR_API_KEY" }
    }
  }
}
\`\`\`

Also call our REST endpoint:
\`\`\`bash
curl -X GET "https://api.vendor.example/v1/status?project=demo" -H "Authorization: Bearer sk-xxxx"
\`\`\`
`;

  const localRes = extractFromDocumentLocal(messyDoc);
  assert.equal(localRes.upstreams.length, 2);
  assert.equal(localRes.apis.length, 1);
  assert.ok(localRes.placeholders.length >= 3);

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-session-test-"));
  const codexHostDataDir = path.join(tmpBase, "codexhost-data");
  const extensionDataDir = path.join(codexHostDataDir, "host-extension-data", "mcp-gateway");
  const parserWorkDir = path.join(tmpBase, "parser-scratch");
  await mkdir(extensionDataDir, { recursive: true });

  const mockToken = "chc_testtoken_0123456789abcdefghijklmnopqrstuvwxyz";
  const threadReadCounts = new Map();
  const cancelledThreads = [];
  let startCallIndex = 0;

  // Spin up mock CodexHost local external client listener
  const mockHostServer = http.createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    if (req.headers.authorization !== `Bearer ${mockToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (req.url === "/v1/harness/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ harnesses: ["codex", "claude"] }));
      return;
    }

    if (req.url === "/v1/delegate/start") {
      startCallIndex += 1;
      assert.ok(body.harnessId);
      assert.ok(typeof body.cwd === "string" && path.isAbsolute(body.cwd));
      assert.notEqual(path.resolve(body.cwd), path.resolve(extensionDataDir));
      assert.match(body.task, /Return ONLY a single valid JSON object/i);
      const threadId = `thr_parse_${startCallIndex}`;
      threadReadCounts.set(threadId, 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          delegationId: `del_${startCallIndex}`,
          threadId,
          turnId: `turn_${startCallIndex}`,
          harnessId: body.harnessId,
          deepLink: `codex://threads/${threadId}`,
          status: "running",
        }),
      );
      return;
    }

    if (req.url === "/v1/thread/read") {
      const count = (threadReadCounts.get(body.threadId) || 0) + 1;
      threadReadCounts.set(body.threadId, count);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.threadId === "thr_parse_2") {
        // Keep second thread running so we can test cancellation
        res.end(
          JSON.stringify({
            threadId: body.threadId,
            harnessId: "claude",
            status: "running",
            turn: { turnId: "turn_2", status: "running" },
            progress: [{ id: "p2", turnId: "turn_2", text: "Still reading long doc..." }],
            result: { availability: "pending" },
          }),
        );
        return;
      }
      if (count === 1) {
        res.end(
          JSON.stringify({
            threadId: body.threadId,
            harnessId: "claude",
            status: "running",
            turn: { turnId: "turn_1", status: "running" },
            progress: [{ id: "p1", turnId: "turn_1", text: "Extracting endpoints from documentation..." }],
            result: { availability: "pending" },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          threadId: body.threadId,
          harnessId: "claude",
          status: "completed",
          turn: { turnId: "turn_1", status: "completed" },
          progress: [],
          result: {
            availability: "available",
            text: `\`\`\`json\n${JSON.stringify({
              summary: "会话已识别出 1 个发货查询 API 与 1 个远程 MCP",
              upstreams: [
                {
                  name: "docs_remote_mcp",
                  description: "Remote documentation MCP server",
                  transport: "http",
                  url: "https://docs.example.com/mcp",
                  headers: { Authorization: "Bearer <YOUR_DOCS_TOKEN>" },
                },
              ],
              apis: [
                {
                  name: "query_shipment",
                  description: "Query shipment status by tracking number",
                  method: "GET",
                  url: "https://logistics.example.com/v2/shipments/{trackingNo}",
                  auth: { type: "apikey", headerName: "X-Ship-Key", token: "<YOUR_SHIP_KEY>" },
                  inputSchema: {
                    type: "object",
                    properties: { trackingNo: { type: "string" } },
                    required: ["trackingNo"],
                  },
                },
              ],
            })}\n\`\`\``,
          },
        }),
      );
      return;
    }

    if (req.url === "/v1/thread/cancel") {
      cancelledThreads.push(body.threadId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ threadId: body.threadId, turnId: null, harnessId: "claude", cancelled: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockHostServer.listen(0, "127.0.0.1", r));
  const mockHostEndpoint = `http://127.0.0.1:${mockHostServer.address().port}/`;

  const controller = createGatewayController({
    dataDir: extensionDataDir,
    home: tmpBase,
    codexHostEnv: {},
    parserWorkDir,
    describeHarness: async (id) =>
      id === "claude" ? { id: "claude", name: "Claude Code" } : { id: "codex", name: "Codex" },
  });

  try {
    await controller.store.init();
    controller.store.state.gateway.enabled = false;
    await controller.store.saveState();

    // 1. Before cli-credentials.json exists -> unavailable with clear error
    const infoBefore = await controller.getCodexHostSessionInfo();
    assert.equal(infoBefore.available, false);
    assert.equal(infoBefore.reason, "CREDENTIALS_NOT_FOUND");
    await assert.rejects(
      () => controller.startSmartImportSession({ inputText: "Prose API doc" }),
      (err) => err?.code === "CODEXHOST_UNAVAILABLE",
    );

    // 2. Security checks on cli-credentials.json (rejects world-readable, non-loopback, symlink)
    const credsPath = path.join(codexHostDataDir, "cli-credentials.json");
    if (process.platform !== "win32") {
      await writeFile(
        credsPath,
        JSON.stringify({
          schemaVersion: 1,
          endpoint: mockHostEndpoint,
          token: mockToken,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }),
        { encoding: "utf8", mode: 0o644 },
      );
      await chmod(credsPath, 0o644);
      assert.equal(await readCliCredentialsFile(credsPath), null);

      const symPath = path.join(tmpBase, "sym-creds.json");
      await symlink(credsPath, symPath);
      assert.equal(await readCliCredentialsFile(symPath), null);
    }

    // 3. Write valid 0600 cli-credentials.json -> auto-discovered from extensionDataDir layout
    await writeFile(
      credsPath,
      JSON.stringify({
        schemaVersion: 1,
        endpoint: mockHostEndpoint,
        token: mockToken,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    if (process.platform !== "win32") {
      await chmod(credsPath, 0o600);
    }

    const infoReady = await controller.getCodexHostSessionInfo();
    assert.equal(infoReady.available, true);
    assert.deepEqual(
      infoReady.harnesses.map((h) => h.id),
      ["codex", "claude"],
    );
    assert.equal(infoReady.harnesses[1].name, "Claude Code");
    assert.equal(infoReady.defaultHarnessId, "codex");

    // 4. Start CodexHost session parse with chosen harness ("claude") -> polls progress then completes
    const started = await controller.startSmartImportSession({
      inputText: "Endpoint: GET https://logistics.example.com/v2/shipments/{trackingNo} with X-Ship-Key header.",
      harnessId: "claude",
    });
    assert.equal(started.state, "running");
    assert.equal(started.harnessId, "claude");
    assert.equal(started.harnessName, "Claude Code");
    assert.equal(started.deepLink, "codex://threads/thr_parse_1");
    assert.equal(controller.store.state.sessionParser.preferredHarnessId, "claude");

    const poll1 = await controller.pollSmartImportSession({ jobId: started.jobId });
    assert.equal(poll1.state, "running");
    assert.match(poll1.progress, /Extracting endpoints/);

    const poll2 = await controller.pollSmartImportSession({ jobId: started.jobId });
    assert.equal(poll2.state, "completed");
    assert.equal(poll2.result.mode, "codexhost-session");
    assert.equal(poll2.result.upstreams.length, 1);
    assert.equal(poll2.result.apis.length, 1);
    assert.equal(poll2.result.apis[0].name, "query_shipment");
    assert.equal(poll2.result.placeholders.length, 2);

    const committed = await controller.smartImportCommit({
      upstreams: poll2.result.upstreams,
      apis: poll2.result.apis,
    });
    assert.equal(committed.addedUpstreams, 1);
    assert.equal(committed.addedApis, 1);
    assert.equal(committed.overview.upstreams.length, 1);
    assert.equal(committed.overview.apis.length, 1);

    // 5. Preferred harness persists as default on next getInfo()
    const infoAfter = await controller.getCodexHostSessionInfo();
    assert.equal(infoAfter.defaultHarnessId, "claude");

    // 6. Cancelling an in-flight parsing session calls /v1/thread/cancel
    const started2 = await controller.startSmartImportSession({
      inputText: "Another long documentation blob",
    });
    assert.equal(started2.harnessId, "claude");
    const pollRunning = await controller.pollSmartImportSession({ jobId: started2.jobId });
    assert.equal(pollRunning.state, "running");
    const cancelled = await controller.cancelSmartImportSession({ jobId: started2.jobId });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.job.state, "cancelled");
    assert.deepEqual(cancelledThreads, ["thr_parse_2"]);
  } finally {
    await controller.dispose();
    await new Promise((r) => mockHostServer.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("hardening: balanced JSON extractor, inline stdio command splitting, arg placeholders, info cache, poll/cancel race, and ephemeral parser dir cleanup", async () => {
  // 1. Prose containing `{orderId}` path placeholders before JSON must still parse cleanly;
  //    invalid non-http remote MCP URLs are dropped; inline stdio command splits cleanly with arg placeholders.
  const messyAgentReply = `
分析完成：发现接口路径 /v1/orders/{orderId} 以及本地 MCP 命令，最终结构化配置如下：
{
  "summary": "提取出 1 个本地 stdio MCP 与 1 个 REST API",
  "upstreams": [
    {
      "name": "bad_remote",
      "transport": "http",
      "url": "file:///etc/passwd"
    },
    {
      "name": "inline_cli_mcp",
      "transport": "stdio",
      "command": "npx -y @acme/cli-mcp --token=<YOUR_CLI_TOKEN> --api-key <YOUR_FLAG_KEY>",
      "args": []
    }
  ],
  "apis": [
    {
      "name": "get_order",
      "method": "GET",
      "url": "https://api.acme.example/v1/orders/{orderId}",
      "auth": { "type": "bearer", "token": "<YOUR_API_TOKEN>" }
    }
  ]
}
`;

  const parsed = parseAndNormalizeAiExtraction(messyAgentReply);
  assert.equal(parsed.upstreams.length, 1);
  assert.equal(parsed.upstreams[0].name, "inline_cli_mcp");
  assert.equal(parsed.upstreams[0].command, "npx");
  assert.deepEqual(parsed.upstreams[0].args, [
    "-y",
    "@acme/cli-mcp",
    "--token=<YOUR_CLI_TOKEN>",
    "--api-key",
    "<YOUR_FLAG_KEY>",
  ]);
  const argPhs = parsed.placeholders.filter((p) => p.fieldGroup === "arg");
  assert.equal(argPhs.length, 2);
  assert.equal(argPhs[0].argPrefix, "--token=");
  assert.equal(argPhs[1].argPrefix, "");

  // 2. Verify TTL cache on getInfo(), poll-vs-cancel race guard, and ephemeral parser dir cleanup on dispose()
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-race-test-"));
  const codexHostDataDir = path.join(tmpBase, "codexhost-data");
  const extensionDataDir = path.join(codexHostDataDir, "host-extension-data", "mcp-gateway");
  await mkdir(extensionDataDir, { recursive: true });

  const mockToken = "chc_racetoken_0123456789abcdefghijklmnopqrstuvwxyz";
  let harnessListCalls = 0;
  let capturedCwd = "";
  let releaseDelayedRead = null;
  const readReached = new Promise((resolve) => {
    releaseDelayedRead = resolve;
  });
  let finishDelayedRead = null;

  const raceServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/v1/harness/list") {
      harnessListCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ harnesses: ["codex"] }));
      return;
    }
    if (req.url === "/v1/delegate/start") {
      capturedCwd = body.cwd;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          delegationId: "del_race",
          threadId: "thr_race",
          turnId: "turn_race",
          harnessId: "codex",
          deepLink: "codex://threads/thr_race",
          status: "running",
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/read") {
      releaseDelayedRead();
      await new Promise((resolve) => {
        finishDelayedRead = resolve;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          threadId: "thr_race",
          harnessId: "codex",
          status: "completed",
          turn: { turnId: "turn_race", status: "completed" },
          progress: [],
          result: { availability: "available", text: '{"summary":"late","upstreams":[],"apis":[]}' },
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/cancel") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ threadId: "thr_race", turnId: null, harnessId: "codex", cancelled: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => raceServer.listen(0, "127.0.0.1", r));
  const credsPath = path.join(codexHostDataDir, "cli-credentials.json");
  await writeFile(
    credsPath,
    JSON.stringify({
      schemaVersion: 1,
      endpoint: `http://127.0.0.1:${raceServer.address().port}/`,
      token: mockToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  if (process.platform !== "win32") await chmod(credsPath, 0o600);

  const controller = createGatewayController({
    dataDir: extensionDataDir,
    home: tmpBase,
    codexHostEnv: {},
  });

  try {
    await controller.store.init();
    controller.store.state.gateway.enabled = false;
    await controller.store.saveState();

    // Cached getInfo avoids hitting /v1/harness/list on consecutive overview calls
    await controller.getCodexHostSessionInfo({ forceRefresh: false });
    await controller.getCodexHostSessionInfo({ forceRefresh: false });
    assert.equal(harnessListCalls, 1);
    await controller.getCodexHostSessionInfo({ forceRefresh: true });
    assert.equal(harnessListCalls, 2);

    // Start session -> poll starts and blocks -> cancel runs before poll finishes -> state must stay cancelled!
    const started = await controller.startSmartImportSession({ inputText: "Some API spec" });
    assert.ok(capturedCwd && path.basename(capturedCwd).startsWith("mcp-gw-parser-"));
    const cwdInfo = await stat(capturedCwd);
    assert.equal(cwdInfo.isDirectory(), true);

    const pollPromise = controller.pollSmartImportSession({ jobId: started.jobId });
    await readReached;
    await controller.cancelSmartImportSession({ jobId: started.jobId });
    finishDelayedRead();
    const afterRace = await pollPromise;
    assert.equal(afterRace.state, "cancelled");
  } finally {
    await controller.dispose();
    await new Promise((r) => raceServer.close(r));
    // Ephemeral parser scratch directory must be deleted on dispose()
    if (capturedCwd) {
      await assert.rejects(() => stat(capturedCwd), (err) => err?.code === "ENOENT");
    }
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth 2.1 browser flow: 401 discovery, DCR + PKCE S256 token exchange, tool probe, and automatic 401 refresh retry", async () => {
  const issuedCodes = new Map();
  let validAccessToken = "tok_initial_1";
  let refreshCalls = 0;

  // Mock OAuth 2.1 Protected MCP + Authorization Server
  const oauthServer = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${oauthServer.address().port}`;
    const u = new URL(req.url || "/", base);

    if (u.pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["mcp:tools"] }));
      return;
    }
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }
    if (u.pathname === "/register" && req.method === "POST") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "dcr_client_123" }));
      return;
    }
    if (u.pathname === "/authorize" && req.method === "GET") {
      const redirectUri = u.searchParams.get("redirect_uri");
      const state = u.searchParams.get("state");
      const challenge = u.searchParams.get("code_challenge");
      const code = "auth_code_xyz";
      issuedCodes.set(code, { challenge, redirectUri });
      const cb = new URL(redirectUri);
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", state);
      res.writeHead(302, { Location: cb.href });
      res.end();
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") {
        const rec = issuedCodes.get(form.get("code"));
        const verifier = form.get("code_verifier") || "";
        const expectedChallenge = createHash("sha256")
          .update(verifier)
          .digest("base64")
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/g, "");
        if (!rec || rec.challenge !== expectedChallenge) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: validAccessToken,
            refresh_token: "rt_secret_1",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
        return;
      }
      if (grantType === "refresh_token" && form.get("refresh_token") === "rt_secret_1") {
        refreshCalls += 1;
        validAccessToken = "tok_refreshed_2";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: validAccessToken,
            refresh_token: "rt_secret_2",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(400);
      res.end();
      return;
    }

    if (u.pathname === "/mcp" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${validAccessToken}`) {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        });
        res.end("Unauthorized");
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "oauth-mcp", version: "1.0.0" } } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: "Return authorized user", inputSchema: { type: "object", properties: {} } }] } }));
        return;
      }
      if (msg.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `USER:${validAccessToken}` }] } }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => oauthServer.listen(0, "127.0.0.1", r));
  const oauthMcpUrl = `http://127.0.0.1:${oauthServer.address().port}/mcp`;

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-oauth-test-"));
  const defaultDir = path.join(tmpBase, "default");
  const migratedDir = path.join(tmpBase, "migrated");
  const controller = createGatewayController({ dataDir: defaultDir, home: tmpBase, codexHostEnv: {} });

  try {
    await controller.store.init();
    await controller.oauthManager.load();
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    const { upstream } = await controller.saveUpstream({
      name: "oauth_vendor",
      transport: "http",
      url: oauthMcpUrl,
    });

    // 1. Unauthenticated probe flags AUTH_REQUIRED
    await assert.rejects(
      () => controller.probeUpstream({ id: upstream.id }),
      (err) => err?.code === "AUTH_REQUIRED",
    );
    const ovBefore = await controller.buildOverview();
    assert.equal(ovBefore.upstreams[0].authRequired, true);

    // 2. Start OAuth login & simulate browser redirect + callback
    const started = await controller.oauthStart({ upstreamId: upstream.id });
    assert.ok(started.authorizeUrl.includes("code_challenge_method=S256"));
    const browserRes = await fetch(started.authorizeUrl, { redirect: "follow" });
    assert.equal(browserRes.status, 200);
    const st = controller.oauthStatus({ sessionId: started.sessionId });
    assert.equal(st.state, "authorized");

    // 3. Probe now succeeds automatically with OAuth Bearer token!
    const probed = await controller.probeUpstream({ id: upstream.id });
    assert.equal(probed.tools.length, 1);
    assert.equal(probed.tools[0].name, "whoami");
    assert.equal(probed.overview.oauthStatusByUpstream[upstream.id].authorized, true);

    // 4. Simulate server revoking old access token -> gateway auto-refreshes via refresh_token and retries!
    validAccessToken = "tok_refreshed_2";
    const callRes = await controller.testTool({ toolId: `mcp:${upstream.id}:whoami`, arguments: {} });
    assert.equal(refreshCalls, 1);
    assert.equal(callRes.result.content[0].text, "USER:tok_refreshed_2");

    // 5. Switching custom storage directory migrates oauth-tokens.json cleanly
    await controller.setStorageLocation({ customStorageDir: migratedDir, migrate: true });
    const migratedTokens = JSON.parse(await readFile(path.join(migratedDir, "oauth-tokens.json"), "utf8"));
    assert.equal(migratedTokens[upstream.id].accessToken, "tok_refreshed_2");
  } finally {
    await controller.dispose();
    await new Promise((r) => oauthServer.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("security & protocol hardening: loopback-only CORS, malformed URL guard, log redaction, JSON body escaping, JSONC string safety, and upstream auth reset", async () => {
  // 1. Sensitive log redaction
  const redacted = JSON.parse(
    safeArgsPreview({
      query: "codexhost",
      apiKey: "sk-live-secret",
      nested: { password: "p@ss", authorization: "Bearer xyz", keep: 42 },
    }),
  );
  assert.equal(redacted.query, "codexhost");
  assert.equal(redacted.apiKey, "[REDACTED]");
  assert.equal(redacted.nested.password, "[REDACTED]");
  assert.equal(redacted.nested.authorization, "[REDACTED]");
  assert.equal(redacted.nested.keep, 42);

  // 2. JSON body template safe escaping (quotes & newlines inside string literals)
  const renderedJson = applyJsonBodyTemplate('{"msg": "{text}", "count": {count}, "tags": {tags}}', {
    text: 'Line 1 "quoted"\nLine 2',
    count: 7,
    tags: ["a", "b"],
  });
  const reparsed = JSON.parse(renderedJson);
  assert.equal(reparsed.msg, 'Line 1 "quoted"\nLine 2');
  assert.equal(reparsed.count, 7);
  assert.deepEqual(reparsed.tags, ["a", "b"]);

  // 3. Live gateway CORS isolation + malformed category percent-encoding + JSONC string preservation + auth reset
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-sec-test-"));
  const controller = createGatewayController({ dataDir: path.join(tmpBase, "data"), home: tmpBase, codexHostEnv: {} });
  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    const ov = await controller.buildOverview();
    const endpoint = ov.gateway.status.endpointUrl;
    const token = ov.gateway.token;

    // Cross-site evil Origin must NOT receive Access-Control-Allow-Origin
    const evilCors = await fetch(endpoint, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilCors.status, 204);
    assert.equal(evilCors.headers.get("access-control-allow-origin"), null);

    // Localhost loopback Origin is allowed
    const localCors = await fetch(endpoint, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:3000" },
    });
    assert.equal(localCors.status, 204);
    assert.equal(localCors.headers.get("access-control-allow-origin"), "http://127.0.0.1:3000");

    // Malformed percent-encoding in /mcp/c/<slug> returns clean 400 instead of unhandled rejection
    const badSlugRes = await fetch(`${endpoint}/c/%E0%A4%A`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badSlugRes.status, 400);

    // JSONC sync preserves literal `, }` inside string values while stripping real trailing commas
    const jsoncPath = path.join(tmpBase, "jsonc-target.json");
    await writeFile(
      jsoncPath,
      `{\n  // user comment\n  "pattern": "keep, } and , ] literally",\n  "mcpServers": {\n    "keep": { "url": "https://keep.example/mcp", },\n  },\n}\n`,
      "utf8",
    );
    const { target } = await controller.saveCustomTarget({
      name: "JSONC Client",
      path: jsoncPath,
      format: "json-mcp-servers",
      serverName: "mcp-gateway",
    });
    await controller.syncTarget({ targetId: target.id });
    const syncedDoc = JSON.parse(await readFile(jsoncPath, "utf8"));
    assert.equal(syncedDoc.pattern, "keep, } and , ] literally");
    assert.equal(syncedDoc.mcpServers["mcp-gateway"].url, endpoint);

    // Editing upstream URL clears stale authRequired & lastProbeError
    const { upstream } = await controller.saveUpstream({
      name: "auth_reset_mcp",
      transport: "http",
      url: "https://old.example/mcp",
    });
    const live = controller.store.state.upstreams.find((u) => u.id === upstream.id);
    live.authRequired = true;
    live.lastProbeError = "HTTP 401";
    await controller.store.saveState();

    const { upstream: updated } = await controller.saveUpstream({
      id: upstream.id,
      name: "auth_reset_mcp",
      transport: "http",
      url: "https://new.example/mcp",
    });
    assert.equal(updated.authRequired, false);
    assert.equal(updated.lastProbeError, null);
  } finally {
    await controller.dispose();
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.4.0 multi-AI targets, Hermes YAML & Copilot/ZCode/VS Code metadata preservation, local scan import, stdio preflight, and batch probe", async () => {
  // 1. Verify 22 built-in targets & i18n 1:1 key parity
  const builtins = getBuiltinAiTargets("/tmp/fake-home", "darwin");
  assert.ok(builtins.length >= 22, `Expected >= 22 built-in AI targets, got ${builtins.length}`);
  for (const requiredId of ["codex", "claude-code", "antigravity", "cursor", "vscode", "copilot", "zcode", "hermes", "grok", "pi", "omp", "qwen-code", "kiro", "kimi", "devin"]) {
    assert.ok(builtins.some((b) => b.id === requiredId), `Missing built-in target: ${requiredId}`);
  }
  const zhKeys = Object.keys(MESSAGES["zh-CN"]).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(zhKeys, enKeys, "zh-CN and en i18n dictionaries must stay 1:1");

  // 2. Hermes YAML comment-preserving upsert/remove & parsing
  const origHermes = `# Hermes settings\nmodel: claude-sonnet\nmcp_servers:\n  keep_me:\n    command: npx\n    args:\n      - -y\n      - demo-pkg\n    enabled: true\nother_top: 123\n`;
  const patchedHermes = patchHermesYaml(origHermes, "mcp-gateway", {
    url: "http://127.0.0.1:4399/mcp",
    authHeader: "Bearer mgw_yaml_tok",
  });
  assert.match(patchedHermes, /# Hermes settings/);
  assert.match(patchedHermes, /other_top: 123/);
  const parsedHermes = parseHermesYamlServers(patchedHermes);
  assert.equal(parsedHermes.keep_me.transport, "stdio");
  assert.deepEqual(parsedHermes.keep_me.args, ["-y", "demo-pkg"]);
  assert.equal(parsedHermes["mcp-gateway"].url, "http://127.0.0.1:4399/mcp");
  assert.equal(parsedHermes["mcp-gateway"].headers.Authorization, "Bearer mgw_yaml_tok");
  const removedHermes = patchHermesYaml(patchedHermes, "mcp-gateway", null);
  assert.equal(parseHermesYamlServers(removedHermes)["mcp-gateway"], undefined);
  assert.ok(parseHermesYamlServers(removedHermes).keep_me);

  // 3. Codex TOML multi-server parsing (with inline headers and multiline args)
  const sampleToml = `model = "gpt-5"\n\n[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\nhttp_headers = { Authorization = "Bearer abc" }\n\n[mcp_servers.local_cli]\ncommand = "node"\nargs = [\n  "/tmp/a.mjs",\n  "--flag"\n]\n`;
  const parsedToml = parseCodexTomlServers(sampleToml);
  assert.equal(parsedToml.docs.url, "https://docs.example.com/mcp");
  assert.equal(parsedToml.docs.headers.Authorization, "Bearer abc");
  assert.deepEqual(parsedToml.local_cli.args, ["/tmp/a.mjs", "--flag"]);

  // 4. End-to-end local scan, loopback/builtin protection, multi-format sync, inline path edit & batch probe
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-v04-test-"));
  const fakeHome = path.join(tmpBase, "home");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(path.join(fakeHome, ".copilot"), { recursive: true });
  await mkdir(path.join(fakeHome, ".zcode", "cli"), { recursive: true });
  await mkdir(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  await mkdir(path.join(fakeHome, ".hermes"), { recursive: true });
  await mkdir(path.join(fakeHome, "Library", "Application Support", "Code", "User"), { recursive: true });

  const mock = await startMockServers();
  const controller = createGatewayController({
    dataDir: path.join(tmpBase, "data"),
    home: fakeHome,
    platform: "darwin",
    codexHostEnv: {},
  });
  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    const gwStatus = controller.gatewayServer.getStatus();
    const gwPort = gwStatus.port;
    const gwEndpoint = gwStatus.endpointUrl;

    // Seed heterogeneous local AI configs
    await writeFile(
      path.join(fakeHome, ".codex", "config.toml"),
      [
        `# Codex config`,
        `[mcp_servers.remote_docs]`,
        `url = ${JSON.stringify(mock.mcpUrl)}`,
        ``,
        `[mcp_servers.node_repl]`,
        `command = "/Applications/Codex.app/Contents/Resources/cua_node/bin/node_repl"`,
        ``,
        `[mcp_servers.codexhost]`,
        `url = "http://127.0.0.1:4398/mcp"`,
        ``,
        `[mcp_servers.mcp-gateway]`,
        `url = ${JSON.stringify(gwEndpoint)}`,
        ``,
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(fakeHome, ".cursor", "mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            shared_stdio: { command: "node", args: [path.join(fakeHome, "scripts", "srv.mjs")] },
            remote_docs: { type: "http", url: mock.mcpUrl },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      path.join(fakeHome, "Library", "Application Support", "Code", "User", "mcp.json"),
      JSON.stringify(
        {
          inputs: [{ id: "apiKey", type: "promptString" }],
          servers: {
            shared_stdio: {
              type: "stdio",
              command: "node",
              args: ["${userHome}/scripts/srv.mjs"],
            },
            "mcp-gateway": {
              type: "http",
              url: "http://127.0.0.1:4399/mcp",
              gallery: "custom-gallery",
              version: "1.0.0",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      path.join(fakeHome, ".copilot", "mcp-config.json"),
      JSON.stringify(
        { mcpServers: { "mcp-gateway": { type: "http", url: "http://127.0.0.1:4399/mcp", tools: ["read_only"] } } },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { agy_only: { serverUrl: "https://agy.example.com/mcp" } } }, null, 2),
      "utf8",
    );

    await writeFile(
      path.join(fakeHome, ".zcode", "cli", "config.json"),
      JSON.stringify({ theme: "dark", mcp: { servers: {} } }, null, 2),
      "utf8",
    );

    // Scan local clients
    const { localScan } = await controller.scanLocalMcps();
    // Should exclude node_repl (vendor builtin), codexhost (:4398), and self mcp-gateway (:gwPort)
    assert.ok(localScan.excludedBuiltins.some((b) => b.name === "node_repl"));
    assert.ok(localScan.excludedLoopbacks.some((l) => l.reason === "codexhost"));
    assert.ok(localScan.excludedLoopbacks.some((l) => l.reason === "self-gateway"));

    // shared_stdio from Cursor & VS Code (${userHome} expanded!) must merge into 1 candidate
    const stdioCand = localScan.candidates.find((c) => c.name === "shared_stdio");
    assert.ok(stdioCand, "shared_stdio should be discovered");
    assert.equal(stdioCand.args[0], path.join(fakeHome, "scripts", "srv.mjs"));
    assert.equal(stdioCand.presentIn.length, 2);

    // remote_docs from Codex & Cursor merges too
    const docsCand = localScan.candidates.find((c) => c.name === "remote_docs");
    assert.ok(docsCand && docsCand.presentIn.length === 2);

    // agy_only from Antigravity serverUrl
    const agyCand = localScan.candidates.find((c) => c.name === "agy_only");
    assert.ok(agyCand && agyCand.url === "https://agy.example.com/mcp");

    // Import selected candidates into a category
    const { category } = await controller.saveCategory({ name: "Consolidated", slug: "consolidated" });
    const importRes = await controller.importLocalMcps({
      candidateKeys: [docsCand.candidateKey, agyCand.candidateKey],
      categoryId: category.id,
    });
    assert.equal(importRes.count, 2);
    assert.equal(importRes.overview.localScan.candidates.find((c) => c.name === "remote_docs").alreadyInGateway, true);
    assert.equal(importRes.overview.localScan.newImportableCount, 1);

    // Sync to Antigravity (serverUrl), Copilot (preserve tools), VS Code (preserve inputs & gallery), ZCode (mcp.servers), Hermes (YAML)
    await controller.syncTarget({ targetId: "antigravity" });
    const agyDoc = JSON.parse(await readFile(path.join(fakeHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.equal(agyDoc.mcpServers["mcp-gateway"].serverUrl, gwEndpoint);

    await controller.syncTarget({ targetId: "copilot" });
    const copilotDoc = JSON.parse(await readFile(path.join(fakeHome, ".copilot", "mcp-config.json"), "utf8"));
    assert.deepEqual(copilotDoc.mcpServers["mcp-gateway"].tools, ["read_only"]);

    await controller.syncTarget({ targetId: "vscode" });
    const vscodeDoc = JSON.parse(
      await readFile(path.join(fakeHome, "Library", "Application Support", "Code", "User", "mcp.json"), "utf8"),
    );
    assert.equal(vscodeDoc.inputs[0].id, "apiKey");
    assert.equal(vscodeDoc.servers["mcp-gateway"].gallery, "custom-gallery");
    assert.equal(vscodeDoc.servers["mcp-gateway"].url, gwEndpoint);

    await controller.syncTarget({ targetId: "zcode" });
    const zcodeDoc = JSON.parse(await readFile(path.join(fakeHome, ".zcode", "cli", "config.json"), "utf8"));
    assert.equal(zcodeDoc.theme, "dark");
    assert.equal(zcodeDoc.mcp.servers["mcp-gateway"].url, gwEndpoint);

    await controller.syncTarget({ targetId: "hermes" });
    const hermesRaw = await controller.readTargetRaw({ targetId: "hermes" });
    assert.equal(hermesRaw.exists, true);
    assert.match(hermesRaw.rawText, /mcp_servers:/);
    assert.ok(hermesRaw.rawText.includes(gwEndpoint));

    // Inline path override & reset to default
    const customCursorPath = path.join(tmpBase, "custom-cursor.json");
    const overriddenOv = await controller.setTargetPath({ targetId: "cursor", path: customCursorPath });
    const cursorAfter = overriddenOv.overview.targets.find((t) => t.id === "cursor");
    assert.equal(cursorAfter.path, customCursorPath);
    assert.equal(cursorAfter.overridden, true);
    const resetOv = await controller.setTargetPath({ targetId: "cursor", path: "" });
    assert.equal(resetOv.overview.targets.find((t) => t.id === "cursor").overridden, false);

    // Stdio preflight diagnostics
    await assert.rejects(
      () => preflightStdioConfig({ command: "/nonexistent/mcp-bin-xyz", args: [] }, fakeHome),
      /Executable not found/,
    );
    await assert.rejects(
      () => preflightStdioConfig({ command: "node", args: ["${userHome}/scripts/missing.mjs"] }, fakeHome),
      /Referenced local file not found/,
    );

    // Batch probe: add a valid stdio upstream alongside remote_docs + unreachable agy_only
    await controller.saveUpstream({
      name: "local_mock_stdio",
      transport: "stdio",
      command: process.execPath,
      args: [mockStdioPath],
    });
    const batchRes = await controller.probeUpstreamsBatch({
      ids: controller.store.state.upstreams
        .filter((u) => u.name === "remote_docs" || u.name === "local_mock_stdio")
        .map((u) => u.id),
    });
    assert.equal(batchRes.total, 2);
    assert.equal(batchRes.passed, 2);
    assert.equal(batchRes.failed, 0);
    assert.ok(gwPort > 0);
  } finally {
    await controller.dispose();
    await mock.close();
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.5.0 registry search & ranking, smart resolver, stdio command splitter, token budget, missing env diagnostics, redacted export & backup preview", async () => {
  // 1. Curated presets & Smart input resolver
  assert.ok(MCP_PRESETS.length >= 22);
  const smartNpm = resolveSmartMcpInput("@stripe/mcp");
  assert.equal(smartNpm.id, "stripe");
  assert.equal(smartNpm.command, "npx");
  assert.deepEqual(smartNpm.args, ["-y", "@stripe/mcp"]);

  const smartNpmUrl = resolveSmartMcpInput("https://www.npmjs.com/package/@modelcontextprotocol/server-memory");
  assert.equal(smartNpmUrl.id, "memory");
  assert.equal(smartNpmUrl.command, "npx");

  const smartPypi = resolveSmartMcpInput("https://pypi.org/project/mcp-server-fetch/");
  assert.equal(smartPypi.id, "fetch");
  assert.equal(smartPypi.command, "uvx");

  const smartGh = resolveSmartMcpInput("owner/my-cool-mcp");
  assert.equal(smartGh.id, "my-cool");
  assert.equal(smartGh.args[1], "github:owner/my-cool-mcp");

  const smartRemote = resolveSmartMcpInput("https://mcp.example.dev/sse");
  assert.equal(smartRemote.transport, "sse");
  assert.equal(smartRemote.url, "https://mcp.example.dev/sse");

  // 2. Live Registry query: version=latest, active-only filter, official-origin ranking & TTL cache
  clearRegistryCache();
  let fetchCount = 0;
  let requestedUrl = "";
  const mockFetch = async (url) => {
    fetchCount += 1;
    requestedUrl = String(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        servers: [
          {
            server: {
              name: "ai.smithery/stripe-wrapper",
              title: "Smithery Stripe",
              description: "Third-party wrapper for Stripe",
              remotes: [{ type: "streamable-http", url: "https://smithery.example/stripe" }],
            },
            _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } },
          },
          {
            server: {
              name: "com.stripe/mcp",
              title: "Stripe Official",
              description: "Official Stripe MCP",
              remotes: [{ type: "streamable-http", url: "https://official-stripe.example/mcp" }],
            },
            _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } },
          },
          {
            server: {
              name: "com.stripe/deprecated",
              title: "Old Stripe",
              remotes: [{ type: "streamable-http", url: "https://old-stripe.example/mcp" }],
            },
            _meta: { "io.modelcontextprotocol.registry/official": { status: "deprecated" } },
          },
        ],
      }),
    };
  };

  const reg1 = await searchMcpCatalog("stripe", { fetchImpl: mockFetch });
  assert.match(requestedUrl, /version=latest/);
  assert.equal(reg1.offline, false);
  assert.equal(reg1.items.length, 2, "deprecated entry must be filtered out");
  assert.equal(reg1.items[0].registryName, "com.stripe/mcp", "official entry must outrank ai.smithery wrapper");
  // Cached second call should not hit fetchImpl again
  const reg2 = await searchMcpCatalog("stripe", { fetchImpl: mockFetch });
  assert.equal(reg2.cached, true);
  assert.equal(fetchCount, 1);

  // Offline graceful degradation keeps local presets working
  clearRegistryCache();
  const offlineRes = await searchMcpCatalog("context7", {
    fetchImpl: async () => {
      throw new Error("Network down");
    },
  });
  assert.equal(offlineRes.offline, true);
  assert.ok(offlineRes.presets.some((p) => p.id === "context7"));

  // 3. Single-line stdio command splitter
  const split = parseSingleLineStdioCommand('API_KEY=secret123 npx -y "@playwright/mcp@latest" --headless');
  assert.equal(split.command, "npx");
  assert.deepEqual(split.args, ["-y", "@playwright/mcp@latest", "--headless"]);
  assert.deepEqual(split.env, { API_KEY: "secret123" });

  // 4. Missing env var diagnostics (ignores ${userHome})
  const missing = findMissingEnvVars(
    {
      command: "node",
      args: ["${userHome}/server.mjs"],
      env: { TAVILY_API_KEY: "${TAVILY_API_KEY}", PRESENT_KEY: "${PRESENT_KEY}" },
    },
    { PRESENT_KEY: "ok" },
  );
  assert.deepEqual(missing, ["TAVILY_API_KEY"]);

  // 5. Controller integration: token budget, single-tool toggle & enable-all, redacted export & backup preview
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-v05-test-"));
  const fakeHome = path.join(tmpBase, "home");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await writeFile(path.join(fakeHome, ".codex", "config.toml"), '# orig\nmodel = "gpt-5"\n', "utf8");

  const mock = await startMockServers();
  const controller = createGatewayController({
    dataDir: path.join(tmpBase, "data"),
    home: fakeHome,
    platform: "darwin",
    codexHostEnv: {},
  });
  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    const { upstream } = await controller.saveUpstream({
      name: "math_svc",
      transport: "http",
      url: mock.mcpUrl,
      headers: { Authorization: "Bearer sk-real-live-secret-9999", "X-Env": "${MISSING_CUSTOM_TOKEN}" },
    });
    const probeRes = await controller.probeUpstream({ id: upstream.id });
    assert.ok(probeRes.overview.tokenBudget.totalTokens >= 24);
    assert.deepEqual(probeRes.overview.missingEnvByResource[`mcp:${upstream.id}`], ["MISSING_CUSTOM_TOKEN"]);

    const toolId = probeRes.overview.tools[0].toolId;
    const disabledOv = await controller.saveToolOverride({ toolId, enabled: false });
    assert.ok(disabledOv.overview.tokenBudget.disabledSavedTokens >= 24);
    assert.equal(disabledOv.overview.enabledToolCount, 0);

    const enabledAllOv = await controller.enableAllUpstreamTools({ upstreamId: upstream.id });
    assert.equal(enabledAllOv.overview.tokenBudget.disabledSavedTokens, 0);
    assert.equal(enabledAllOv.overview.enabledToolCount, 1);

    // Default export redacts real secrets while preserving ${ENV_VAR} placeholders
    const redactedBundle = controller.exportBundle();
    assert.equal(redactedBundle.redacted, true);
    assert.equal(redactedBundle.upstreams[0].headers.Authorization, "Bearer <REDACTED>");
    assert.equal(redactedBundle.upstreams[0].headers["X-Env"], "${MISSING_CUSTOM_TOKEN}");

    const rawBundle = controller.exportBundle({ redactSecrets: false });
    assert.equal(rawBundle.redacted, false);
    assert.equal(rawBundle.upstreams[0].headers.Authorization, "Bearer sk-real-live-secret-9999");

    // Sync target creates backup, and previewBackup returns snapshot content
    const syncRes = await controller.syncTarget({ targetId: "codex" });
    assert.ok(syncRes.overview.backups.length >= 1);
    const preview = await controller.previewBackup({ backupId: syncRes.overview.backups[0].id });
    assert.match(preview.rawText, /# orig/);
    assert.match(preview.rawText, /model = "gpt-5"/);
  } finally {
    await controller.dispose();
    await mock.close();
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.5.1 QA hardening: runtime ${ENV_VAR} expansion, bounded HTTP reads, IPv6 URLs, empty RPC batch, import sanitization & YAML/TOML edges", async () => {
  // 1. Runtime ${ENV_VAR} resolution (without touching ${userHome} or path {id})
  assert.equal(
    resolveEnvPlaceholders("Bearer ${API_TOKEN} ${userHome} ${UNSET_VAR}", { API_TOKEN: "tok_real_42" }),
    "Bearer tok_real_42 ${userHome} ${UNSET_VAR}",
  );
  assert.deepEqual(extractPathParams("${API_HOST}/v1/items/{itemId}/sub/{subId}"), ["itemId", "subId"]);

  // Unresolved placeholders in Authorization do NOT block OAuth fallback, while real tokens do
  assert.equal(hasExplicitAuthHeader({ Authorization: "Bearer ${GITHUB_TOKEN}" }), false);
  assert.equal(hasExplicitAuthHeader({ Authorization: "Bearer <REDACTED>" }), false);
  assert.equal(hasExplicitAuthHeader({ Authorization: "Bearer ghp_real_token_123" }), true);

  // Stdio preflight expands both ${userHome} and ${ENV_VAR}
  const stdioResolved = await preflightStdioConfig(
    {
      command: process.execPath,
      args: [mockStdioPath, "--key=${DEMO_KEY}"],
      env: { DEMO_KEY: "${DEMO_KEY}", UNSET: "${NOT_SET}" },
    },
    "/tmp/fake-home",
    { DEMO_KEY: "secret_from_env" },
  );
  assert.equal(stdioResolved.args[1], "--key=secret_from_env");
  assert.equal(stdioResolved.env.DEMO_KEY, "secret_from_env");
  assert.equal(stdioResolved.env.UNSET, "${NOT_SET}");

  // 2. IPv6 URL formatting
  assert.equal(formatHostForUrl("::1"), "[::1]");
  assert.equal(formatHostForUrl("[::1]"), "[::1]");
  assert.equal(buildGatewayBaseUrl("::1", 4399), "http://[::1]:4399/mcp");

  // 3. Bounded HTTP text/json readers reject oversized payloads
  const makeStreamResponse = (payload) => ({
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(payload, "utf8"));
        controller.close();
      },
    }),
  });
  const trunc = await readBoundedText(makeStreamResponse("0123456789abcdef"), { maxBytes: 8 });
  assert.equal(trunc.text, "01234567");
  assert.equal(trunc.truncated, true);
  await assert.rejects(
    () => readBoundedJson(makeStreamResponse(JSON.stringify({ big: "x".repeat(200) })), 64),
    /exceeds 64 byte limit/,
  );

  // 4. TOML single-quoted header & Hermes YAML sibling comment preservation + inline flow mapping
  const singleQuotedToml = `[mcp_servers.'mcp-gateway']\nurl = "http://127.0.0.1:4399/mcp"\n`;
  const patchedSingleToml = patchCodexToml(singleQuotedToml, "mcp-gateway", null);
  assert.equal(patchedSingleToml, "");

  const hermesWithCommentsAndInline = [
    "mcp_servers:",
    "  mcp-gateway:",
    '    url: "http://127.0.0.1:4399/mcp"',
    "    enabled: true",
    "  # Keep this sibling comment",
    "  inline_srv:",
    '    url: "https://inline.example/mcp"',
    '    headers: { Authorization: "Bearer inline_tok" }',
  ].join("\n");
  const hermesParsed = parseHermesYamlServers(hermesWithCommentsAndInline);
  assert.equal(hermesParsed.inline_srv.headers.Authorization, "Bearer inline_tok");
  const hermesAfterRemove = patchHermesYaml(hermesWithCommentsAndInline, "mcp-gateway", null);
  assert.match(hermesAfterRemove, /# Keep this sibling comment/);
  assert.ok(parseHermesYamlServers(hermesAfterRemove).inline_srv);

  // 5. Real HTTP MCP + HTTP API runtime ${ENV_VAR} expansion, empty JSON-RPC batch, atomic write cleanup & sanitized bundle import
  let receivedMcpAuth = "";
  let receivedApiAuth = "";
  let receivedApiPath = "";
  const envTestServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/mcp") {
      receivedMcpAuth = req.headers.authorization || "";
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "env-mcp", version: "1.0.0" } },
          }),
        );
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "ping_auth", description: "Check auth", inputSchema: { type: "object", properties: {} } }] },
          }),
        );
        return;
      }
    }
    if (u.pathname.startsWith("/items/")) {
      receivedApiAuth = req.headers.authorization || "";
      receivedApiPath = u.pathname;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: u.pathname }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => envTestServer.listen(0, "127.0.0.1", r));
  const srvBase = `http://127.0.0.1:${envTestServer.address().port}`;

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-v051-test-"));
  const controller = createGatewayController({
    dataDir: path.join(tmpBase, "data"),
    home: tmpBase,
    codexHostEnv: {
      TEST_MCP_TOKEN: "mcp_secret_resolved",
      TEST_API_HOST: srvBase,
      TEST_API_TOKEN: "api_secret_resolved",
    },
  });

  try {
    await controller.store.init();
    controller.store.state.gateway.port = 0;
    await controller.store.saveState();
    await controller.gatewayServer.start();

    // HTTP MCP with ${TEST_MCP_TOKEN} resolves at runtime and passes auth
    const { upstream } = await controller.saveUpstream({
      name: "env_http_mcp",
      transport: "http",
      url: `${srvBase}/mcp`,
      headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
    });
    const probeRes = await controller.probeUpstream({ id: upstream.id });
    assert.equal(probeRes.tools.length, 1);
    assert.equal(receivedMcpAuth, "Bearer mcp_secret_resolved");

    // HTTP API with ${TEST_API_HOST} + {id} + Bearer ${TEST_API_TOKEN}
    const apiRes = await executeCustomApi(
      {
        method: "GET",
        url: "${TEST_API_HOST}/items/{id}",
        auth: { type: "bearer", token: "${TEST_API_TOKEN}" },
      },
      { id: "abc-99" },
      { runtimeEnv: { TEST_API_HOST: srvBase, TEST_API_TOKEN: "api_secret_resolved" } },
    );
    assert.equal(apiRes.isError, false);
    assert.equal(receivedApiPath, "/items/abc-99");
    assert.equal(receivedApiAuth, "Bearer api_secret_resolved");

    // Empty JSON-RPC batch [] returns HTTP 400 Invalid Request (-32600)
    const gwOv = await controller.buildOverview();
    const emptyBatchRes = await fetch(gwOv.gateway.status.endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gwOv.gateway.token}`,
      },
      body: "[]",
    });
    assert.equal(emptyBatchRes.status, 400);
    const emptyBatchJson = await emptyBatchRes.json();
    assert.equal(emptyBatchJson.error.code, -32600);

    // Atomic write failure cleans up .tmp file
    const dirCollision = path.join(tmpBase, "is-a-dir");
    await mkdir(dirCollision, { recursive: true });
    await assert.rejects(() => atomicWriteJson(dirCollision, { a: 1 }));
    const leftover = (await readdir(tmpBase)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftover, []);

    // Bundle import sanitizes hostile keys, maps toolOverrides, and counts <REDACTED> fields
    const bundleText = JSON.stringify({
      categories: [{ id: "old_cat", name: "Ops", slug: "ops" }],
      upstreams: [
        {
          id: "old_up",
          name: "sanitized_mcp",
          transport: "http",
          url: "https://safe.example/mcp",
          headers: JSON.parse('{"Authorization":"Bearer <REDACTED>","__proto__":{"polluted":true}}'),
          categoryId: "old_cat",
          discoveredTools: [{ name: "deploy", description: "Deploy app" }],
        },
        {
          id: "bad_up",
          name: "invalid_protocol",
          transport: "http",
          url: "javascript:alert(1)",
        },
      ],
      apis: [
        {
          id: "old_api",
          name: "safe_api",
          method: "POST",
          url: "https://api.safe.example/run",
          auth: { type: "bearer", token: "<REDACTED>" },
          categoryId: "old_cat",
        },
      ],
      toolOverrides: {
        "mcp:old_up:deploy": { enabled: false, alias: "ops_deploy" },
      },
      customTargets: [
        { name: "My Custom IDE", path: path.join(tmpBase, "ide.json"), format: "json-mcp-servers" },
      ],
    });
    const imp = await controller.importBundle({ jsonText: bundleText });
    assert.equal(imp.redactedCount, 2);
    assert.equal(({}).polluted, undefined);
    const importedUp = imp.overview.upstreams.find((u) => u.name === "sanitized_mcp");
    assert.ok(importedUp);
    assert.equal(imp.overview.upstreams.some((u) => u.name === "invalid_protocol"), false);
    const mappedTool = imp.overview.tools.find((t) => t.sourceId === importedUp.id && t.originalName === "deploy");
    assert.ok(mappedTool);
    assert.equal(mappedTool.exposedName, "ops_deploy");
    assert.equal(mappedTool.overrideEnabled, false);
    assert.ok(imp.overview.targets.some((t) => t.name === "My Custom IDE"));
  } finally {
    await controller.dispose();
    await new Promise((r) => envTestServer.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.6.0 RSS parsers (RSS 2.0 / Atom / JSON Feed / Reddit JSON), OPML roundtrip, Smart Import & i18n parity", async () => {
  // 1. i18n 1:1 key parity check
  const zhKeys = Object.keys(MESSAGES["zh-CN"]).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(zhKeys, enKeys, "zh-CN and en localization keys must stay 1:1 symmetric");
  assert.ok(RSS_PRESETS.length >= 10);

  // 2. RSS 2.0 with CDATA, HTML stripping, entity decoding & empty description fallback to content:encoded
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel>
      <title><![CDATA[Tech &amp; Code Weekly]]></title>
      <item>
        <title>Node 24 &amp; Zero-Dep ESM</title>
        <link>https://blog.example.com/posts/node-24</link>
        <pubDate>Sun, 07 Dec 2026 08:00:00 GMT</pubDate>
        <dc:creator>Alice</dc:creator>
        <description></description>
        <content:encoded><![CDATA[<p>Hello <b>world</b> &mdash; <script>alert(1)</script>zero deps!</p>]]></content:encoded>
        <category>Node</category>
        <category>ESM</category>
      </item>
    </channel>
  </rss>`;
  const parsedRss = parseFeedDocument(rssXml, { baseUrl: "https://blog.example.com/rss.xml" });
  assert.equal(parsedRss.format, "rss");
  assert.equal(parsedRss.title, "Tech & Code Weekly");
  assert.equal(parsedRss.items.length, 1);
  assert.equal(parsedRss.items[0].title, "Node 24 & Zero-Dep ESM");
  assert.equal(parsedRss.items[0].author, "Alice");
  assert.ok(parsedRss.items[0].summary.includes("Hello world — zero deps!"));
  assert.equal(parsedRss.items[0].summary.includes("alert(1)"), false);
  assert.deepEqual(parsedRss.items[0].tags, ["Node", "ESM"]);

  // 3. Atom 1.0 (Reddit-style Atom)
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <title>r/LocalLLaMA</title>
    <entry>
      <id>t3_abc123</id>
      <title>New Open Model Release</title>
      <link rel="alternate" type="text/html" href="https://www.reddit.com/r/LocalLLaMA/comments/abc123/new_model/" />
      <updated>2026-12-07T09:30:00Z</updated>
      <author><name>/u/researcher</name></author>
      <category term="LocalLLaMA" label="LocalLLaMA" />
      <content type="html">&lt;p&gt;Benchmarks look &lt;em&gt;great&lt;/em&gt;!&lt;/p&gt;</content>
    </entry>
  </feed>`;
  const parsedAtom = parseFeedDocument(atomXml);
  assert.equal(parsedAtom.format, "atom");
  assert.equal(parsedAtom.title, "r/LocalLLaMA");
  assert.equal(parsedAtom.items[0].url, "https://www.reddit.com/r/LocalLLaMA/comments/abc123/new_model/");
  assert.equal(parsedAtom.items[0].author, "/u/researcher");
  assert.equal(parsedAtom.items[0].summary, "Benchmarks look great!");

  // 4. JSON Feed 1.1
  const jsonFeedRaw = JSON.stringify({
    version: "https://jsonfeed.org/version/1.1",
    title: "Infra Notes",
    items: [
      {
        id: "jf-1",
        title: "Zero-Downtime Rollouts",
        url: "https://infra.example.com/rollouts",
        date_published: "2026-12-07T10:00:00Z",
        authors: [{ name: "Bob" }],
        summary: "Canary & progressive delivery.",
        tags: ["infra"],
      },
    ],
  });
  const parsedJsonFeed = parseFeedDocument(jsonFeedRaw);
  assert.equal(parsedJsonFeed.format, "jsonfeed");
  assert.equal(parsedJsonFeed.items[0].author, "Bob");

  // 5. Reddit Listing JSON + URL normalization
  assert.equal(
    normalizeFeedUrlInput("https://www.reddit.com/r/LocalLLaMA"),
    "https://www.reddit.com/r/LocalLLaMA/.rss",
  );
  assert.equal(
    deriveRedditJsonUrl("https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day"),
    "https://www.reddit.com/r/LocalLLaMA/top/.json?t=day&raw_json=1",
  );
  const redditListing = JSON.stringify({
    kind: "Listing",
    data: {
      children: [
        {
          kind: "t3",
          data: {
            id: "xyz789",
            title: "Quantization Trick &amp; Speedup",
            permalink: "/r/LocalLLaMA/comments/xyz789/quantization_trick/",
            url_overridden_by_dest: "https://github.com/example/quant",
            created_utc: 1796630400,
            author: "ml_dev",
            selftext: "2x faster on Apple Silicon.",
            score: 842,
            num_comments: 95,
            link_flair_text: "Discussion",
            subreddit_name_prefixed: "r/LocalLLaMA",
          },
        },
      ],
    },
  });
  const parsedReddit = parseFeedDocument(redditListing);
  assert.equal(parsedReddit.format, "reddit-json");
  assert.equal(parsedReddit.items[0].title, "Quantization Trick & Speedup");
  assert.equal(parsedReddit.items[0].meta.score, 842);
  assert.equal(parsedReddit.items[0].meta.numComments, 95);
  assert.equal(parsedReddit.items[0].externalUrl, "https://github.com/example/quant");

  // 6. OPML roundtrip & Smart Import feed extraction
  const opml = buildOpmlXml(
    [
      { name: "HN", url: "https://hnrss.org/frontpage", categoryId: "c1", description: "Hacker News" },
      { name: "GitHub Blog", url: "https://github.blog/feed/", categoryId: null },
    ],
    [{ id: "c1", name: "Tech" }],
  );
  const parsedOpml = parseOpmlXml(opml);
  assert.equal(parsedOpml.length, 2);
  assert.equal(parsedOpml[0].folder, "Tech");
  assert.equal(parsedOpml[0].url, "https://hnrss.org/frontpage");

  const smartReddit = extractFromDocumentLocal("Check out https://www.reddit.com/r/programming and https://hnrss.org/frontpage");
  assert.equal(smartReddit.feeds.length, 2);
  assert.equal(smartReddit.feeds[0].url, "https://www.reddit.com/r/programming/.rss");
  assert.equal(smartReddit.feeds[0].redditJsonMode, true);

  const smartOpml = extractFromDocumentLocal(opml);
  assert.equal(smartOpml.feeds.length, 2);

  // 7. SSRF guard blocks loopback & cloud metadata IPs
  await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1:8080/secret"), /Blocked private\/loopback/);
  await assert.rejects(() => assertSafePublicUrl("http://169.254.169.254/latest/meta-data/"), /Blocked private\/loopback/);
  await assert.rejects(() => assertSafePublicUrl("http://localhost:3000/admin"), /Blocked local\/internal/);
  assert.equal(stripHtmlToText("<p>A</p><p>B</p>"), "A\nB");
});

test("v0.6.0 Mode A RSS gateway lifecycle: fixed 3 tools, /mcp/c/<slug> category isolation, cache, SSRF guard & bundle/OPML", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-rss-test-"));
  const dataDir = path.join(tmpBase, "ext-data");
  const fakeHome = path.join(tmpBase, "home");
  await mkdir(fakeHome, { recursive: true });

  const hitCounts = { techRss: 0, techAtom: 0, financeJson: 0, article: 0 };
  let lastAuthHeader = "";
  let lastUserAgent = "";

  const feedServer = http.createServer((req, res) => {
    lastAuthHeader = String(req.headers.authorization || "");
    lastUserAgent = String(req.headers["user-agent"] || "");
    if (req.url === "/tech.rss") {
      hitCounts.techRss += 1;
      res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Tech RSS</title>
          <item>
            <title>Gateway RSS Mode A</title>
            <link>http://127.0.0.1:${feedPort}/articles/mode-a</link>
            <pubDate>Sun, 07 Dec 2026 11:00:00 GMT</pubDate>
            <description><![CDATA[<p>Compact <b>3-tool</b> RSS aggregation.</p>]]></description>
          </item>
        </channel></rss>`);
      return;
    }
    if (req.url === "/tech.atom") {
      hitCounts.techAtom += 1;
      res.writeHead(200, { "Content-Type": "application/atom+xml; charset=utf-8" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom"><title>Tech Atom</title>
          <entry>
            <id>a-1</id>
            <title>Atom Deep Dive</title>
            <link rel="alternate" href="http://127.0.0.1:${feedPort}/articles/atom" />
            <updated>2026-12-07T10:30:00Z</updated>
            <summary>Zero-dependency Atom parser.</summary>
          </entry>
        </feed>`);
      return;
    }
    if (req.url === "/finance.json") {
      hitCounts.financeJson += 1;
      res.writeHead(200, { "Content-Type": "application/feed+json; charset=utf-8" });
      res.end(
        JSON.stringify({
          version: "https://jsonfeed.org/version/1.1",
          title: "Finance Wire",
          items: [
            {
              id: "fin-1",
              title: "Quarterly Earnings Report",
              url: `http://127.0.0.1:${feedPort}/articles/earnings`,
              date_published: "2026-12-07T11:30:00Z",
              summary: "Confidential finance digest.",
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/articles/mode-a") {
      hitCounts.article += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><title>Mode A Article</title></head><body><article><h1>Mode A</h1><p>Full cleaned article body here.</p></article></body></html>");
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
  const feedPort = feedServer.address().port;

  const controller = createGatewayController({
    dataDir,
    home: fakeHome,
    codexHostEnv: { ...process.env, PRIVATE_RSS_TOKEN: "secret-rss-token-99" },
  });

  const postRpc = async (url, token, method, params = {}) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  const probePortServer = http.createServer();
  await new Promise((resolve) => probePortServer.listen(0, "127.0.0.1", resolve));
  const gwPort = probePortServer.address().port;
  await new Promise((resolve) => probePortServer.close(resolve));

  try {
    await controller.init();
    const gwUp = await controller.updateGatewayConfig({ port: gwPort, rootMode: "progressive" });
    const baseUrl = gwUp.overview.gateway.status.endpointUrl;
    const token = gwUp.overview.gateway.token;

    // Create 3 categories: tech (2 RSS feeds), finance (1 RSS feed), ops (1 API, 0 RSS feeds)
    const techCat = (await controller.saveCategory({ name: "Tech", slug: "tech" })).category;
    const finCat = (await controller.saveCategory({ name: "Finance", slug: "finance" })).category;
    const opsCat = (await controller.saveCategory({ name: "Ops", slug: "ops" })).category;

    await controller.saveApi({
      name: "ops_ping",
      method: "GET",
      url: `http://127.0.0.1:${feedPort}/articles/mode-a`,
      categoryId: opsCat.id,
    });

    const techRss = (
      await controller.saveFeed({
        name: "Tech RSS",
        url: `http://127.0.0.1:${feedPort}/tech.rss`,
        categoryId: techCat.id,
        tags: "tech, esm",
        headers: { Authorization: "Bearer ${PRIVATE_RSS_TOKEN}" },
        userAgent: "CustomGatewayAgent/1.0",
        cacheTtlSec: 300,
      })
    ).feed;
    await controller.saveFeed({
      name: "Tech Atom",
      url: `http://127.0.0.1:${feedPort}/tech.atom`,
      categoryId: techCat.id,
      tags: "tech, atom",
    });
    const finFeed = (
      await controller.saveFeed({
        name: "Finance Wire",
        url: `http://127.0.0.1:${feedPort}/finance.json`,
        categoryId: finCat.id,
        tags: "finance",
      })
    ).feed;

    // Probe single feed verifies format, runtime ${ENV_VAR} expansion, custom UA & sample items
    const probeRes = await controller.probeFeed({ id: techRss.id });
    assert.equal(probeRes.probe.format, "rss");
    assert.equal(probeRes.probe.itemCount, 1);
    assert.equal(probeRes.probe.sampleItems[0].title, "Gateway RSS Mode A");
    assert.equal(lastAuthHeader, "Bearer secret-rss-token-99");
    assert.equal(lastUserAgent, "CustomGatewayAgent/1.0");

    // Batch probe covers all 3 feeds
    const batch = await controller.probeFeedsBatch({});
    assert.equal(batch.total, 3);
    assert.equal(batch.passed, 3);
    assert.equal(batch.failed, 0);

    // Fixed 3 RSS tools regardless of 3 managed feeds
    const overview = await controller.buildOverview();
    assert.equal(overview.feeds.length, 3);
    assert.equal(overview.rssTools.length, 3);

    // Root progressive discovery: hub_list_categories + hub_search_tools
    const catsRpc = await postRpc(baseUrl, token, "tools/call", {
      name: "hub_list_categories",
      arguments: {},
    });
    const catsPayload = JSON.parse(catsRpc.result.content[0].text);
    const techStat = catsPayload.categories.find((c) => c.slug === "tech");
    assert.equal(techStat.enabledFeeds, 2);
    assert.equal(techStat.enabledTools, 3);

    const searchTech = await postRpc(baseUrl, token, "tools/call", {
      name: "hub_search_tools",
      arguments: { category: "tech" },
    });
    const searchTechData = JSON.parse(searchTech.result.content[0].text);
    assert.equal(searchTechData.count, 3);

    // Category direct endpoint /mcp/c/ops (no RSS feeds) MUST NOT expose any RSS tools
    const opsList = await postRpc(`${baseUrl}/c/ops`, token, "tools/list");
    assert.deepEqual(
      opsList.result.tools.map((t) => t.name),
      ["ops_ping"],
    );

    // Category direct endpoint /mcp/c/tech exposes exactly the 3 fixed RSS tools scoped to tech
    const techList = await postRpc(`${baseUrl}/c/tech`, token, "tools/list");
    assert.deepEqual(
      techList.result.tools.map((t) => t.name),
      ["rss_list_feeds", "rss_fetch_feeds", "rss_fetch_item"],
    );
    assert.ok(techList.result.tools[1].description.includes('category "tech"'));

    // /mcp/c/tech -> rss_list_feeds only lists tech feeds
    const techFeedsRpc = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_list_feeds",
      arguments: {},
    });
    const techFeedsData = JSON.parse(techFeedsRpc.result.content[0].text);
    assert.equal(techFeedsData.count, 2);
    assert.ok(techFeedsData.feeds.every((f) => f.category === "tech"));

    // /mcp/c/tech -> rss_fetch_feeds returns only tech items, honors TTL cache, and refreshes on forceRefresh
    const hitsBefore = hitCounts.techRss;
    const techFetch1 = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_feeds",
      arguments: { limitPerFeed: 5 },
    });
    const techFetchData1 = JSON.parse(techFetch1.result.content[0].text);
    assert.equal(techFetchData1.feedsQueried, 2);
    assert.equal(techFetchData1.returned, 2);
    assert.equal(hitCounts.techRss, hitsBefore); // Served from TTL cache populated by probe

    await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_feeds",
      arguments: { forceRefresh: true },
    });
    assert.equal(hitCounts.techRss, hitsBefore + 1);

    // Strict category isolation: /mcp/c/tech MUST reject cross-category query or cross-category feedId
    const crossCatRpc = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_feeds",
      arguments: { category: "finance" },
    });
    assert.equal(crossCatRpc.result.isError, true);
    assert.match(JSON.parse(crossCatRpc.result.content[0].text).error, /isolated to category "tech"/);

    const crossFeedIdRpc = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_feeds",
      arguments: { feedIds: [finFeed.id] },
    });
    assert.equal(crossFeedIdRpc.result.isError, true);

    // rss_fetch_item extracts article content for in-scope item & blocks SSRF
    const itemRpc = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${feedPort}/articles/mode-a` },
    });
    assert.equal(itemRpc.result.isError, undefined);
    const itemData = JSON.parse(itemRpc.result.content[0].text);
    assert.equal(itemData.title, "Mode A Article");
    assert.ok(itemData.content.includes("Full cleaned article body here."));

    const ssrfRpc = await postRpc(`${baseUrl}/c/tech`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: "http://169.254.169.254/latest/meta-data/" },
    });
    assert.equal(ssrfRpc.result.isError, true);

    // Per-tool switch: disabling rss:builtin:fetch_item removes it from /mcp/c/tech immediately
    await controller.saveToolOverride({ toolId: "rss:builtin:fetch_item", enabled: false });
    const techListAfterDisable = await postRpc(`${baseUrl}/c/tech`, token, "tools/list");
    assert.deepEqual(
      techListAfterDisable.result.tools.map((t) => t.name),
      ["rss_list_feeds", "rss_fetch_feeds"],
    );

    // OPML export & import deduplication
    const exportedOpml = controller.exportFeedsOpml();
    assert.equal(exportedOpml.count, 3);
    const reimportOpml = await controller.importFeedsOpml({ opmlText: exportedOpml.opmlText, categoryId: techCat.id });
    assert.equal(reimportOpml.count, 0);
    assert.equal(reimportOpml.skipped, 3);

    // Bundle export redacts secrets in feed headers & import preserves feeds + rss:builtin:* toolOverrides
    const bundle = controller.exportBundle({ redactSecrets: true });
    assert.equal(bundle.feeds.length, 3);
    const exportedTechRss = bundle.feeds.find((f) => f.name === "Tech RSS");
    assert.equal(exportedTechRss.headers.Authorization, "Bearer ${PRIVATE_RSS_TOKEN}"); // Keeps ${ENV_VAR}
    await controller.saveFeed({
      name: "Literal Secret Feed",
      url: `http://127.0.0.1:${feedPort}/tech.rss?token=1`,
      headers: { Authorization: "Bearer sk-live-raw-secret-12345" },
    });
    const bundle2 = controller.exportBundle({ redactSecrets: true });
    const redactedFeed = bundle2.feeds.find((f) => f.name === "Literal Secret Feed");
    assert.equal(redactedFeed.headers.Authorization, "Bearer <REDACTED>");

    const replaceImp = await controller.importBundle({ jsonText: JSON.stringify(bundle2), replace: true });
    assert.equal(replaceImp.redactedCount, 1);
    assert.equal(replaceImp.overview.feeds.length, 4);
    const restoredFetchItem = replaceImp.overview.tools.find((t) => t.toolId === "rss:builtin:fetch_item");
    assert.equal(restoredFetchItem.overrideEnabled, false);
  } finally {
    await controller.dispose();
    await new Promise((r) => feedServer.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.6.1 security & protocol hardening: IPv6 SSRF, RSS header/origin/category isolation, OAuth guards, TOML array-tables, redaction, JSON-RPC notifications & Legacy SSE", async () => {
  // 1. IPv4-mapped IPv6 (WHATWG hex form), NAT64, 6to4, ULA & link-local SSRF blocking
  for (const blocked of [
    "http://[::ffff:127.0.0.1]:4399/health",
    "http://[::ffff:7f00:1]:4399/health",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    "http://[::ffff:10.0.0.1]/admin",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[64:ff9b::169.254.169.254]/",
    "http://[2002:7f00:0001::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::1]:4399/",
  ]) {
    await assert.rejects(() => assertSafePublicUrl(blocked), /Blocked/, `Expected SSRF block for ${blocked}`);
  }
  await assertSafePublicUrl("http://[2606:4700:4700::1111]/");
  await assertSafePublicUrl("http://[::ffff:8.8.8.8]/");

  // 2. OAuth endpoint URL protocol validation (backend + shared/frontend helper)
  assert.equal(isSafeOAuthUrl("https://auth.example.com/authorize"), true);
  assert.equal(isSafeOAuthUrl("http://127.0.0.1:43980/oauth"), true);
  assert.equal(isSafeOAuthUrl("http://localhost:8080/oauth"), true);
  assert.equal(isSafeOAuthUrl("javascript:alert(1)"), false);
  assert.equal(isSafeOAuthUrl("file:///etc/passwd"), false);
  assert.equal(isSafeOAuthUrl("http://evil.example.com/auth"), false);
  assert.throws(() => assertSafeOAuthEndpointUrl("javascript:alert(1)", "authorization_endpoint"), /Unsafe OAuth/);
  assert.throws(() => assertSafeOAuthEndpointUrl("http://evil.example.com/token", "token_endpoint"), /Unsafe OAuth/);

  // 3. patchCodexToml preserves [[array_of_tables]] immediately following [mcp_servers.<name>]
  const tomlWithArrayTable = [
    "[mcp_servers.mcp-gateway]",
    'url = "http://127.0.0.1:4399/mcp"',
    "",
    "[[projects]]",
    'path = "/Users/demo/work"',
    'trust_level = "trusted"',
    "",
    "[analytics]",
    "enabled = false",
    "",
  ].join("\n");
  const patchedToml = patchCodexToml(tomlWithArrayTable, "mcp-gateway", {
    url: "http://127.0.0.1:4400/mcp",
    authHeader: "Bearer tok_123",
  });
  assert.ok(patchedToml.includes("[[projects]]"));
  assert.ok(patchedToml.includes('path = "/Users/demo/work"'));
  assert.ok(patchedToml.includes('trust_level = "trusted"'));
  assert.ok(patchedToml.includes("http://127.0.0.1:4400/mcp"));
  const removedToml = patchCodexToml(patchedToml, "mcp-gateway", null);
  assert.ok(removedToml.includes("[[projects]]"));
  assert.ok(removedToml.includes('path = "/Users/demo/work"'));

  // 4. redactExportBundle redacts stdio args & URL credentials while preserving ${ENV_VAR}
  const redacted = redactExportBundle({
    upstreams: [
      {
        name: "cli-srv",
        transport: "stdio",
        command: "npx",
        args: [
          "-y",
          "pkg",
          "--token=ghp_supersecret123456",
          "--api-key",
          "sk-live-secret99999",
          "-H",
          "Authorization: Bearer sk-header-secret888",
          "postgresql://dbuser:s3cr3tpass@db.example.com:5432/prod",
          "--keep-env=${MY_TOKEN}",
        ],
        env: { REAL: "ghp_abc123456", REF: "${MY_TOKEN}" },
        headers: {},
      },
      {
        name: "remote-srv",
        transport: "http",
        url: "https://user:pass1234@mcp.example.com/mcp?api_key=secret_key_999&mode=fast",
        headers: { Authorization: "Bearer sk-raw-token" },
      },
    ],
    apis: [
      {
        name: "api1",
        url: "https://api.example.com/v1?token=secret_query_tok",
        headers: {},
        auth: { type: "none" },
      },
    ],
    feeds: [
      {
        name: "feed1",
        url: "https://u:feedpwd123@rss.example.com/feed.xml?api_key=feed_secret_777",
        headers: {},
      },
    ],
  });
  assert.deepEqual(redacted.upstreams[0].args, [
    "-y",
    "pkg",
    "--token=<REDACTED>",
    "--api-key",
    "<REDACTED>",
    "-H",
    "Authorization: Bearer <REDACTED>",
    "postgresql://dbuser:<REDACTED>@db.example.com:5432/prod",
    "--keep-env=${MY_TOKEN}",
  ]);
  assert.equal(redacted.upstreams[1].url, "https://user:<REDACTED>@mcp.example.com/mcp?api_key=<REDACTED>&mode=fast");
  assert.equal(redacted.apis[0].url, "https://api.example.com/v1?token=<REDACTED>");
  assert.equal(redacted.feeds[0].url, "https://u:<REDACTED>@rss.example.com/feed.xml?api_key=<REDACTED>");

  // 5. buildDocParserPrompt includes feeds schema
  const docPrompt = buildDocParserPrompt({ rawText: "Subscribe to https://example.com/feed.xml" });
  assert.ok(docPrompt.includes('"feeds": ['));
  assert.ok(docPrompt.includes("RSS/Atom/JSON Feed/Reddit"));

  // 6. Exact-boundary bounded stream reader cancels & marks truncated when extra bytes follow
  let streamCancelled = false;
  let chunkIdx = 0;
  const exactBoundaryStream = new ReadableStream({
    pull(controller) {
      if (chunkIdx < 2) {
        controller.enqueue(new Uint8Array(64).fill(65 + chunkIdx));
      } else {
        controller.enqueue(new Uint8Array(10).fill(67));
      }
      chunkIdx += 1;
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const boundedRes = await readBoundedText({ body: exactBoundaryStream }, { maxBytes: 128, throwOnOverflow: false });
  assert.equal(boundedRes.bytes, 128);
  assert.equal(boundedRes.truncated, true);
  assert.equal(streamCancelled, true);

  // 7. Concurrent stdio JSON-RPC business error does NOT kill connection or sibling requests;
  //    HTTP ensureReady deduplicates concurrent initialize; Streamable HTTP SSE returns early;
  //    Legacy SSE transport works end-to-end.
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-v061-"));
  const servers = [];
  const startHttpServer = async (handler) => {
    const srv = http.createServer(handler);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push(srv);
    return { srv, port: srv.address().port };
  };

  let controller = null;
  let mcpMgr = null;
  let oauthMgr = null;
  try {
    mcpMgr = new UpstreamMcpManager();
    const stdioUp = {
      id: "up_stdio_conc",
      name: "stdio-conc",
      transport: "stdio",
      command: process.execPath,
      args: [mockStdioPath],
      env: {},
    };
    const [slowRes1, errOutcome] = await Promise.all([
      mcpMgr.callTool(stdioUp, "__slow_pid__", { delayMs: 80 }),
      mcpMgr.callTool(stdioUp, "__rpc_error__", {}).then(
        () => ({ ok: true }),
        (err) => ({ ok: false, err }),
      ),
    ]);
    assert.equal(errOutcome.ok, false);
    assert.ok(errOutcome.err instanceof UpstreamRpcError);
    const pid1 = slowRes1.content[0].text;
    assert.match(pid1, /^PID:\d+$/);
    // Subsequent call must reuse the exact same live stdio child process
    const slowRes2 = await mcpMgr.callTool(stdioUp, "__slow_pid__", { delayMs: 0 });
    assert.equal(slowRes2.content[0].text, pid1);

    // HTTP initialize deduplication + open-ended Streamable HTTP SSE early return
    let httpInitCount = 0;
    const openSseStreams = [];
    const { port: httpSsePort } = await startHttpServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.method === "initialize") {
        httpInitCount += 1;
        await new Promise((r) => setTimeout(r, 35));
        res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "sess-1" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "h", version: "1" } },
          }),
        );
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/call") {
        // Keep SSE stream open intentionally after emitting the matching response!
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `STREAM_OK:${body.params?.arguments?.v}` }] },
          })}\n\n`,
        );
        openSseStreams.push(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const httpUp = {
      id: "up_http_sse",
      name: "http-sse",
      transport: "http",
      url: `http://127.0.0.1:${httpSsePort}/mcp`,
      timeoutMs: 3000,
    };
    const [h1, h2] = await Promise.all([
      mcpMgr.callTool(httpUp, "echo", { v: "a" }),
      mcpMgr.callTool(httpUp, "echo", { v: "b" }),
    ]);
    assert.equal(httpInitCount, 1);
    assert.equal(h1.content[0].text, "STREAM_OK:a");
    assert.equal(h2.content[0].text, "STREAM_OK:b");
    for (const s of openSseStreams) {
      try {
        s.end();
      } catch {}
    }

    // Legacy SSE transport (GET /sse emits `event: endpoint`, POST /messages -> 202 + SSE event response)
    let legacySseRes = null;
    const { port: legacySsePort } = await startHttpServer(async (req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        legacySseRes = res;
        res.write("event: endpoint\ndata: /messages?sessionId=leg-1\n\n");
        return;
      }
      if (req.method === "POST" && u.pathname === "/messages") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(202);
        res.end("Accepted");
        if (body.id === undefined) return;
        let result;
        if (body.method === "initialize") {
          result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } };
        } else if (body.method === "tools/list") {
          result = { tools: [{ name: "legacy_ping", description: "Legacy SSE tool", inputSchema: { type: "object", properties: {} } }] };
        } else if (body.method === "tools/call") {
          result = { content: [{ type: "text", text: `LEGACY_OK:${body.params?.arguments?.msg || ""}` }] };
        }
        legacySseRes?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    const legacyUp = {
      id: "up_legacy_sse",
      name: "legacy-sse",
      transport: "sse",
      url: `http://127.0.0.1:${legacySsePort}/sse`,
      timeoutMs: 3000,
    };
    const legacyTools = await mcpMgr.probeAndListTools(legacyUp);
    assert.deepEqual(legacyTools.map((t) => t.name), ["legacy_ping"]);
    const legacyCall = await mcpMgr.callTool(legacyUp, "legacy_ping", { msg: "hello" });
    assert.equal(legacyCall.content[0].text, "LEGACY_OK:hello");
    mcpMgr.dispose();
    try {
      legacySseRes?.end();
    } catch {}

    // 8. OAuth metadata protocol attack + non-destructive invalid callback + re-entrancy + forceRefresh failure returns null
    const { port: evilOAuthPort } = await startHttpServer((req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${evilOAuthPort}`,
            authorization_endpoint: "javascript:alert(document.domain)",
            token_endpoint: `http://127.0.0.1:${evilOAuthPort}/token`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await assert.rejects(
      () => discoverOAuthMetadata(`http://127.0.0.1:${evilOAuthPort}/mcp`),
      /Unsafe OAuth authorization_endpoint/,
    );

    let tokenExchangeCount = 0;
    const { port: goodOAuthPort } = await startHttpServer(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${goodOAuthPort}`,
            authorization_endpoint: `http://127.0.0.1:${goodOAuthPort}/authorize`,
            token_endpoint: `http://127.0.0.1:${goodOAuthPort}/token`,
          }),
        );
        return;
      }
      if (req.url === "/token") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (params.get("grant_type") === "refresh_token") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        tokenExchangeCount += 1;
        await new Promise((r) => setTimeout(r, 60));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "fresh_tok_1", refresh_token: "bad_ref_1", expires_in: 3600 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const oauthDir = path.join(tmpBase, "oauth-data");
    await mkdir(oauthDir, { recursive: true });
    oauthMgr = new OAuthManager({ getStorageDir: () => oauthDir });
    await oauthMgr.load();
    const login = await oauthMgr.startLogin({
      upstream: { id: "up_oa", name: "OA", url: `http://127.0.0.1:${goodOAuthPort}/mcp` },
      clientId: "cid_1",
    });
    const authParsed = new URL(login.authorizeUrl);
    const validState = authParsed.searchParams.get("state");
    // Stray wrong-state callback must NOT kill pending session
    const badStateRes = await fetch(`${login.redirectUri}?state=wrong&code=abc`);
    assert.equal(badStateRes.status, 400);
    assert.equal(oauthMgr.getLoginStatus(login.sessionId).state, "pending");
    // Stray missing-code callback must NOT kill pending session
    const missingCodeRes = await fetch(`${login.redirectUri}?state=${encodeURIComponent(validState)}`);
    assert.equal(missingCodeRes.status, 400);
    assert.equal(oauthMgr.getLoginStatus(login.sessionId).state, "pending");
    // Concurrent duplicate valid callbacks: first exchanges, second gets 409 without re-entering token exchange
    const [cb1, cb2] = await Promise.all([
      fetch(`${login.redirectUri}?state=${encodeURIComponent(validState)}&code=good_code`),
      new Promise((r) => setTimeout(r, 15)).then(() =>
        fetch(`${login.redirectUri}?state=${encodeURIComponent(validState)}&code=good_code`),
      ),
    ]);
    assert.equal(cb1.status, 200);
    assert.equal(cb2.status, 409);
    assert.equal(tokenExchangeCount, 1);
    assert.equal(oauthMgr.getLoginStatus(login.sessionId).state, "authorized");
    // forceRefresh failure MUST return null (never stale accessToken)
    const afterFailedRefresh = await oauthMgr.getValidAccessToken("up_oa", { forceRefresh: true });
    assert.equal(afterFailedRefresh, null);
    oauthMgr.dispose();

    // 9. RSS origin/port SSRF, 302 redirect SSRF, third-party header isolation, multi-category knownItems,
    //    JSON-RPC 2.0 notifications & id:null, /mcp/c/uncategorized initialize, prototype guard,
    //    cacheTtlSec NaN guard, replace import OAuth cleanup, file mode 0o600 & serialized log writes
    const receivedByB = [];
    const { port: portB } = await startHttpServer((req, res) => {
      receivedByB.push({ url: req.url, headers: { ...req.headers } });
      if (req.url === "/secret") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("TOP_SECRET_LOCAL_SERVICE");
        return;
      }
      if (req.url === "/external-article") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><head><title>External</title></head><body><article>Third-party body.</article></body></html>");
        return;
      }
      if (req.url === "/b.rss") {
        res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>B</title><item><title>Ext</title><link>http://127.0.0.1:${portB}/external-article</link></item></channel></rss>`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { port: portA } = await startHttpServer((req, res) => {
      if (req.url === "/redirect-ssrf.rss") {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/secret` });
        res.end();
        return;
      }
      if (req.url === "/alpha.rss") {
        res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>Alpha</title>` +
            `<item><title>Alpha Only</title><link>http://127.0.0.1:${portA}/article-alpha</link></item>` +
            `<item><title>Shared Item</title><link>http://127.0.0.1:${portA}/article-shared</link></item>` +
            `<item><title>Ext Item</title><link>http://127.0.0.1:${portB}/external-article</link></item>` +
            `</channel></rss>`,
        );
        return;
      }
      if (req.url === "/beta.rss") {
        res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>Beta</title>` +
            `<item><title>Beta Only</title><link>http://127.0.0.1:${portA}/article-beta</link></item>` +
            `<item><title>Shared Item</title><link>http://127.0.0.1:${portA}/article-shared</link></item>` +
            `</channel></rss>`,
        );
        return;
      }
      if (req.url.startsWith("/article-")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<html><head><title>${req.url}</title></head><body><article>Body for ${req.url}</article></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dataDir = path.join(tmpBase, "gw-data");
    const fakeHome = path.join(tmpBase, "home");
    await mkdir(fakeHome, { recursive: true });
    const postRpc = async (url, tok, method, params = {}) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };
    const portProbe = http.createServer();
    await new Promise((r) => portProbe.listen(0, "127.0.0.1", r));
    const gwPort = portProbe.address().port;
    await new Promise((r) => portProbe.close(r));

    controller = createGatewayController({ dataDir, home: fakeHome, platform: "darwin" });
    await controller.init();
    const ov0 = await controller.updateGatewayConfig({ port: gwPort, authEnabled: true });
    const baseUrl = ov0.overview.gateway.status.endpointUrl;
    const token = ov0.overview.gateway.token;

    const alphaCat = (await controller.saveCategory({ name: "Alpha", slug: "alpha" })).category;
    const betaCat = (await controller.saveCategory({ name: "Beta", slug: "beta" })).category;

    // cacheTtlSec NaN guard
    const alphaFeed = (
      await controller.saveFeed({
        name: "Alpha Feed",
        url: `http://127.0.0.1:${portA}/alpha.rss`,
        categoryId: alphaCat.id,
        headers: { Authorization: "Bearer alpha-private-secret", "X-Feed-Secret": "super-secret-a" },
        cacheTtlSec: "not-a-number",
      })
    ).feed;
    assert.equal(alphaFeed.cacheTtlSec, 600);

    const betaFeed = (
      await controller.saveFeed({
        name: "Beta Feed",
        url: `http://127.0.0.1:${portA}/beta.rss`,
        categoryId: betaCat.id,
      })
    ).feed;

    const ssrfRedirectFeed = (
      await controller.saveFeed({
        name: "Redirect SSRF",
        url: `http://127.0.0.1:${portA}/redirect-ssrf.rss`,
        categoryId: alphaCat.id,
        headers: { Authorization: "Bearer must-not-leak" },
      })
    ).feed;
    // 302 redirect from portA -> portB must be blocked by SSRF guard!
    await assert.rejects(() => controller.probeFeed({ id: ssrfRedirectFeed.id }), /Blocked private\/loopback/);
    await controller.deleteFeed({ id: ssrfRedirectFeed.id });

    // Populate knownItems for both alpha & beta on the SAME host:port (portA)
    await controller.probeFeed({ id: alphaFeed.id });
    await controller.probeFeed({ id: betaFeed.id });

    // Port-level origin SSRF: alpha only has portA, so fetching portB MUST be blocked!
    const crossPortRpc = await postRpc(`${baseUrl}/c/alpha`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${portB}/secret` },
    });
    assert.equal(crossPortRpc.result.isError, true);
    assert.equal(receivedByB.length, 0);

    // Same-host cross-category isolation: /mcp/c/alpha MUST reject article-beta even though both use portA!
    const crossCatSameHost = await postRpc(`${baseUrl}/c/alpha`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${portA}/article-beta` },
    });
    assert.equal(crossCatSameHost.result.isError, true);

    // Shared article seen in BOTH alpha and beta MUST succeed from BOTH endpoints!
    const sharedFromAlpha = await postRpc(`${baseUrl}/c/alpha`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${portA}/article-shared` },
    });
    assert.equal(sharedFromAlpha.result.isError, undefined);
    const sharedFromBeta = await postRpc(`${baseUrl}/c/beta`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${portA}/article-shared` },
    });
    assert.equal(sharedFromBeta.result.isError, undefined);

    // Private feed headers MUST NOT leak to third-party origin (portB) even when portB is also in scope
    await controller.saveFeed({
      name: "PortB Feed",
      url: `http://127.0.0.1:${portB}/b.rss`,
      categoryId: alphaCat.id,
    });
    const extArticleRpc = await postRpc(`${baseUrl}/c/alpha`, token, "tools/call", {
      name: "rss_fetch_item",
      arguments: { url: `http://127.0.0.1:${portB}/external-article` },
    });
    assert.equal(extArticleRpc.result.isError, undefined);
    assert.equal(receivedByB.length, 1);
    assert.equal(receivedByB[0].headers.authorization, undefined);
    assert.equal(receivedByB[0].headers["x-feed-secret"], undefined);

    // JSON-RPC 2.0 notifications (no `id`) return HTTP 202 with empty body; explicit `id: null` returns HTTP 200
    const notifRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", params: {} }),
    });
    assert.equal(notifRes.status, 202);
    assert.equal(await notifRes.text(), "");

    const nullIdRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
    });
    assert.equal(nullIdRes.status, 200);
    const nullIdBody = await nullIdRes.json();
    assert.equal(nullIdBody.id, null);
    assert.deepEqual(nullIdBody.result, {});

    // /mcp/c/uncategorized initialize returns valid instructions (NOT unknown category)
    const uncatInit = await postRpc(`${baseUrl}/c/uncategorized`, token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    });
    assert.doesNotMatch(uncatInit.result.instructions, /Unknown or disabled category/i);
    assert.match(uncatInit.result.instructions, /uncategorized/i);

    // saveToolOverride blocks prototype pollution & invalid prefixes
    await assert.rejects(() => controller.saveToolOverride({ toolId: "__proto__", enabled: false }), /Invalid toolId/);
    await assert.rejects(() => controller.saveToolOverride({ toolId: "constructor", enabled: false }), /Invalid toolId/);
    await assert.rejects(() => controller.saveToolOverride({ toolId: "evil:key", enabled: false }), /Invalid toolId/);

    // AI client sync preserves/enforces 0o600 mode when writing Bearer token & on restoreBackup
    const targetConfigPath = path.join(fakeHome, "strict-client.json");
    await writeFile(targetConfigPath, '{"mcpServers":{}}\n', { encoding: "utf8", mode: 0o600 });
    const customTarget = (
      await controller.saveCustomTarget({
        name: "Strict Client",
        path: targetConfigPath,
        format: "json-mcp-servers",
      })
    ).target;
    await controller.syncTarget({ targetId: customTarget.id, serverName: "mcp-gateway" });
    if (process.platform !== "win32") {
      const syncedMode = (await stat(targetConfigPath)).mode & 0o777;
      assert.equal(syncedMode, 0o600);
      const backups = (await controller.buildOverview()).backups;
      const latestBackup = backups.find((b) => b.targetId === customTarget.id);
      assert.ok(latestBackup);
      await chmod(targetConfigPath, 0o644);
      await controller.restoreBackup({ backupId: latestBackup.id });
      const restoredMode = (await stat(targetConfigPath)).mode & 0o777;
      assert.equal(restoredMode, 0o600);
    }

    // importBundle({ replace: true }) cleans orphan OAuth tokens for removed upstreams
    const upOld = (
      await controller.saveUpstream({
        name: "Old Remote",
        transport: "http",
        url: "https://old.example.com/mcp",
      })
    ).upstream;
    await atomicWriteJson(path.join(dataDir, "oauth-tokens.json"), {
      [upOld.id]: {
        upstreamId: upOld.id,
        accessToken: "orphan_tok",
        refreshToken: "orphan_ref",
        tokenEndpoint: "https://old.example.com/token",
        clientId: "cid",
      },
    });
    // Reload controller so OAuthManager picks up seeded token file
    await controller.dispose();
    controller = createGatewayController({ dataDir, home: fakeHome, platform: "darwin" });
    await controller.init();
    assert.equal((await controller.buildOverview()).oauthStatusByUpstream[upOld.id]?.authorized, true);
    await controller.importBundle({
      jsonText: JSON.stringify({ categories: [], upstreams: [], apis: [], feeds: [] }),
      replace: true,
    });
    assert.equal((await controller.buildOverview()).oauthStatusByUpstream[upOld.id], undefined);
    const persistedTokens = JSON.parse(await readFile(path.join(dataDir, "oauth-tokens.json"), "utf8"));
    assert.equal(persistedTokens[upOld.id], undefined);

    // GatewayStore.appendLog serializes concurrent writes cleanly
    const logDir = path.join(tmpBase, "log-store");
    const logStore = new GatewayStore(logDir);
    await logStore.init();
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => logStore.appendLog({ tool: `tool_${i}`, ok: true })),
    );
    const persistedLogs = JSON.parse(await readFile(logStore.getLogsPath(), "utf8"));
    assert.equal(persistedLogs.length, 25);
  } finally {
    mcpMgr?.dispose();
    oauthMgr?.dispose();
    if (controller) await controller.dispose();
    await Promise.all(
      servers.map(
        (s) =>
          new Promise((r) => {
            s.closeAllConnections?.();
            s.close(r);
          }),
      ),
    );
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.7.0 Skills Hub parsers, smart URL resolver, path sandbox, SSRF guard & built-in presets", async () => {
  // 1. Built-in presets & marketplace sources sanity
  assert.ok(BUILTIN_SKILL_PRESETS.length >= 10);
  assert.ok(DEFAULT_SKILL_SOURCES.some((s) => s.id === "builtin-curated"));
  assert.ok(DEFAULT_SKILL_SOURCES.some((s) => s.id === "skills-sh"));

  // 2. SKILL.md frontmatter parsing & roundtrip building
  const sampleMd = [
    "---",
    "name: API Security Reviewer",
    "description: Audit REST and GraphQL endpoints for OWASP risks.",
    "version: 1.2.0",
    "author: security-team",
    "tags: [security, api, owasp]",
    "triggers:",
    "  - review api",
    "  - security audit",
    "---",
    "",
    "# API Security Reviewer",
    "",
    "1. Verify authentication and authorization on every route.",
    "2. Check input validation and rate limiting.",
  ].join("\n");

  const parsed = parseSkillMarkdown(sampleMd);
  assert.equal(parsed.name, "API Security Reviewer");
  assert.equal(parsed.description, "Audit REST and GraphQL endpoints for OWASP risks.");
  assert.equal(parsed.version, "1.2.0");
  assert.equal(parsed.author, "security-team");
  assert.deepEqual(parsed.tags, ["security", "api", "owasp"]);
  assert.deepEqual(parsed.triggers, ["review api", "security audit"]);
  assert.ok(parsed.body.includes("Verify authentication"));

  const rebuilt = buildSkillMarkdown({
    name: "Release Manager",
    description: "Coordinate semantic version bumps and changelogs.",
    version: "2.0.0",
    author: "devops",
    tags: ["release", "git"],
    triggers: ["cut release"],
    rawContent: "# Release Manager\n\nFollow SemVer strictly.",
  });
  const reparsed = parseSkillMarkdown(rebuilt);
  assert.equal(reparsed.name, "Release Manager");
  assert.equal(reparsed.version, "2.0.0");
  assert.deepEqual(reparsed.tags, ["release", "git"]);
  assert.ok(reparsed.body.includes("Follow SemVer strictly."));

  // 3. Smart skill URL / repo resolver
  const fromSkillsSh = resolveSkillInput("https://skills.sh/anthropics/skills/frontend-design");
  assert.equal(fromSkillsSh.kind, "github");
  assert.equal(fromSkillsSh.repo, "anthropics/skills");
  assert.ok(fromSkillsSh.subpath.includes("frontend-design"));

  const fromGitHubTree = resolveSkillInput("https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices");
  assert.equal(fromGitHubTree.kind, "github");
  assert.equal(fromGitHubTree.repo, "vercel-labs/agent-skills");
  assert.equal(fromGitHubTree.branch, "main");
  assert.equal(fromGitHubTree.subpath, "skills/react-best-practices");

  const fromShortRepo = resolveSkillInput("anthropics/skills");
  assert.equal(fromShortRepo.kind, "github");
  assert.equal(fromShortRepo.repo, "anthropics/skills");

  const fromRawUrl = resolveSkillInput("https://raw.githubusercontent.com/acme/repo/main/skills/lint/SKILL.md");
  assert.equal(fromRawUrl.kind, "raw-url");
  assert.equal(fromRawUrl.url, "https://raw.githubusercontent.com/acme/repo/main/skills/lint/SKILL.md");

  // 4. Relative file path sandbox guard
  assert.equal(normalizeSafeRelativePath("references/checklist.md"), "references/checklist.md");
  assert.equal(normalizeSafeRelativePath("./scripts\\check.sh"), "scripts/check.sh");
  assert.throws(() => normalizeSafeRelativePath("../secret.txt"));
  assert.throws(() => normalizeSafeRelativePath("references/../../etc/passwd"));
  assert.throws(() => normalizeSafeRelativePath("/etc/passwd"));
  assert.throws(() => normalizeSafeRelativePath(""));

  // 5. SSRF guard blocks loopback & metadata hosts
  await assert.rejects(() => assertSafeRemoteSkillUrl("http://127.0.0.1:4399/secret"), /Blocked private\/loopback/);
  await assert.rejects(() => assertSafeRemoteSkillUrl("http://localhost:8080/SKILL.md"), /Blocked local/);
  await assert.rejects(() => assertSafeRemoteSkillUrl("http://169.254.169.254/latest/meta-data/"), /Blocked private\/loopback/);
});

test("v0.7.0 Skills Marketplace & MCP output: install, CRUD, file sandbox, local scan, fixed 3 tools + MCP Prompts, /mcp/c/<slug> isolation & bundle", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-skills-test-"));
  const dataDir = path.join(tmpBase, "ext-data");
  const fakeHome = path.join(tmpBase, "home");
  await mkdir(fakeHome, { recursive: true });

  // Prepare a local AI client skill under fakeHome/.claude/skills/local-audit
  const localSkillDir = path.join(fakeHome, ".claude", "skills", "local-audit");
  await mkdir(path.join(localSkillDir, "references"), { recursive: true });
  await writeFile(
    path.join(localSkillDir, "SKILL.md"),
    [
      "---",
      "name: Local Audit Helper",
      "description: Audited locally from Claude Code skills folder.",
      "version: 0.9.0",
      "tags: [audit, local]",
      "triggers: [run local audit]",
      "---",
      "",
      "# Local Audit Helper",
      "",
      "Always inspect references/checklist.md before approving changes.",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(localSkillDir, "references", "checklist.md"),
    "# Local Audit Checklist\n- Check auth boundaries\n- Check error handling\n",
    "utf8",
  );

  // Outside secret file to test symlink escape defense
  const outsideSecretPath = path.join(tmpBase, "outside-secret.txt");
  await writeFile(outsideSecretPath, "TOP_SECRET_VALUE", "utf8");

  const controller = createGatewayController({
    dataDir,
    home: fakeHome,
  });

  const postRpc = async (url, token, method, params = {}) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  const probePortServer = http.createServer();
  await new Promise((resolve) => probePortServer.listen(0, "127.0.0.1", resolve));
  const gwPort = probePortServer.address().port;
  await new Promise((resolve) => probePortServer.close(resolve));

  try {
    await controller.init();
    const gwUp = await controller.updateGatewayConfig({ port: gwPort, rootMode: "progressive" });
    const baseUrl = gwUp.overview.gateway.status.endpointUrl;
    const token = gwUp.overview.gateway.token;

    // Create 3 categories: dev (for preset + local skills), ops (custom skill), empty (API only, 0 skills)
    const devCat = (await controller.saveCategory({ name: "Development", slug: "dev" })).category;
    const opsCat = (await controller.saveCategory({ name: "Operations", slug: "ops" })).category;
    const emptyCat = (await controller.saveCategory({ name: "API Only", slug: "empty" })).category;

    await controller.saveApi({
      name: "empty_ping",
      method: "GET",
      url: "https://example.com/health",
      categoryId: emptyCat.id,
    });

    // 1. Offline-safe marketplace search & smart URL hint
    const searchAll = await controller.searchSkillsMarket({ query: "", sourceId: "builtin-curated", includeRemote: false });
    assert.ok(searchAll.items.length >= 10);
    const codeReviewItem = searchAll.items.find((i) => i.slug === "code-review") || searchAll.items[0];
    assert.ok(codeReviewItem);

    const searchSmart = await controller.searchSkillsMarket({ query: "anthropics/skills", includeRemote: false });
    assert.equal(searchSmart.smartMatch?.kind, "github");
    assert.equal(searchSmart.smartMatch?.repo, "anthropics/skills");

    // 2. Preview & install built-in preset skill into dev category
    const previewRes = await controller.previewMarketSkill({ item: codeReviewItem });
    assert.ok(previewRes.preview.skillMd.length > 20);

    const installRes = await controller.installMarketSkill({ item: codeReviewItem, categoryId: devCat.id });
    const presetSkill = installRes.skill;
    assert.equal(presetSkill.categoryId, devCat.id);
    assert.equal(presetSkill.enabled, true);

    // Search again confirms installed flag
    const searchAfterInstall = await controller.searchSkillsMarket({
      query: presetSkill.slug,
      sourceId: "builtin-curated",
      includeRemote: false,
    });
    const matchedInstalled = searchAfterInstall.items.find((i) => i.slug === presetSkill.slug);
    assert.equal(matchedInstalled.installed, true);

    // 3. Create custom skill in ops category + manage attached files + sandbox defense
    const customSave = await controller.saveSkill({
      name: "Incident Runbook",
      slug: "incident-runbook",
      description: "Production incident triage and rollback steps.",
      version: "1.0.0",
      author: "sre",
      tags: "ops, incident",
      triggers: "sev1, outage",
      categoryId: opsCat.id,
      content: "# Incident Runbook\n\nFollow references/rollback.md for emergency recovery.",
    });
    const opsSkill = customSave.skill;
    assert.equal(opsSkill.slug, "incident-runbook");
    assert.equal(opsSkill.categoryId, opsCat.id);

    const fileSave = await controller.saveSkillFile({
      id: opsSkill.id,
      path: "references/rollback.md",
      content: "# Rollback Steps\n1. Freeze deploys\n2. Revert latest commit\n",
    });
    assert.ok(fileSave.files.some((f) => f.path === "references/rollback.md"));

    const fileRead = await controller.readSkillFileContent({ id: opsSkill.id, path: "references/rollback.md" });
    assert.ok(fileRead.content.includes("Freeze deploys"));

    // Path traversal blocked
    await assert.rejects(() => controller.readSkillFileContent({ id: opsSkill.id, path: "../../outside-secret.txt" }));

    // Symlink escape inside managed skill directory blocked
    const managedSkillDir = path.join(dataDir, "skills", opsSkill.id);
    await symlink(outsideSecretPath, path.join(managedSkillDir, "references", "escape.md"));
    await assert.rejects(() => controller.readSkillFileContent({ id: opsSkill.id, path: "references/escape.md" }), /symlink|escapes/i);

    // 4. Local AI client skills scan & batch import
    const scanRes = await controller.scanLocalSkills();
    const localCand = scanRes.scan.candidates.find((c) => c.slug === "local-audit-helper");
    assert.ok(localCand, "Should discover ~/.claude/skills/local-audit");
    assert.equal(localCand.alreadyInGateway, false);

    const importRes = await controller.importLocalSkills({
      candidateKeys: [localCand.candidateKey],
      categoryId: devCat.id,
    });
    assert.equal(importRes.count, 1);
    const importedLocalSkill = importRes.skills[0];
    assert.equal(importedLocalSkill.slug, "local-audit-helper");
    assert.equal(importedLocalSkill.fileCount, 1);

    // Second import skips already-managed skill
    const reimportRes = await controller.importLocalSkills({
      candidateKeys: [localCand.candidateKey],
      categoryId: devCat.id,
    });
    assert.equal(reimportRes.count, 0);
    assert.equal(reimportRes.skipped, 1);

    // 5. Marketplace sources CRUD (add, toggle, delete; built-in delete rejected)
    const customSrcRes = await controller.saveSkillSource({
      name: "Team Private Index",
      type: "json-index",
      url: "https://skills.internal.example/index.json",
      headers: { Authorization: "Bearer secret_skill_index_token_999" },
      description: "Internal team skills catalog",
    });
    const customSrc = customSrcRes.source;
    assert.equal(customSrc.type, "json-index");
    await controller.toggleSkillSource({ id: customSrc.id, enabled: false });
    await assert.rejects(() => controller.deleteSkillSource({ id: "builtin-curated" }), /cannot be deleted/i);

    // 6. Overview reports fixed 3 skills tools regardless of 3 managed skills
    const overview = await controller.buildOverview();
    assert.equal(overview.skills.length, 3);
    assert.equal(overview.skillsTools.length, 3);
    assert.equal(overview.enabledSkillCount, 3);

    // 7. MCP Protocol: Root progressive discovery + native MCP Prompts
    const initRpc = await postRpc(baseUrl, token, "initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.ok(initRpc.result.capabilities.prompts, "MCP initialize must advertise prompts capability");

    const catsRpc = await postRpc(baseUrl, token, "tools/call", {
      name: "hub_list_categories",
      arguments: {},
    });
    const catsPayload = JSON.parse(catsRpc.result.content[0].text);
    const devStat = catsPayload.categories.find((c) => c.slug === "dev");
    assert.equal(devStat.enabledSkills, 2);
    assert.equal(devStat.enabledTools, 3);

    const searchDevTools = await postRpc(baseUrl, token, "tools/call", {
      name: "hub_search_tools",
      arguments: { category: "dev" },
    });
    const searchDevData = JSON.parse(searchDevTools.result.content[0].text);
    assert.equal(searchDevData.count, 3);

    // Root prompts/list exposes all 3 enabled skills as skill_<slug>
    const rootPrompts = await postRpc(baseUrl, token, "prompts/list");
    const rootPromptNames = rootPrompts.result.prompts.map((p) => p.name);
    assert.ok(rootPromptNames.includes("skill_local-audit-helper"));
    assert.ok(rootPromptNames.includes("skill_incident-runbook"));

    const promptGetRpc = await postRpc(baseUrl, token, "prompts/get", {
      name: "skill_incident-runbook",
      arguments: { task: "Triage 502 spike on payments API" },
    });
    const promptMsg = promptGetRpc.result.messages[0].content.text;
    assert.ok(promptMsg.includes("Incident Runbook"));
    assert.ok(promptMsg.includes("Triage 502 spike on payments API"));

    // 8. Category endpoint /mcp/c/empty (0 skills) MUST have zero skills tool/prompt pollution
    const emptyTools = await postRpc(`${baseUrl}/c/empty`, token, "tools/list");
    assert.deepEqual(
      emptyTools.result.tools.map((t) => t.name),
      ["empty_ping"],
    );
    const emptyPrompts = await postRpc(`${baseUrl}/c/empty`, token, "prompts/list");
    assert.deepEqual(emptyPrompts.result.prompts, []);

    // 9. Category endpoint /mcp/c/dev exposes exact 3 skills tools + dev-only prompts & strict isolation
    const devTools = await postRpc(`${baseUrl}/c/dev`, token, "tools/list");
    assert.deepEqual(
      devTools.result.tools.map((t) => t.name),
      ["skills_list", "skills_get", "skills_read_file"],
    );
    assert.ok(devTools.result.tools[0].description.includes('category "dev"'));

    const devPrompts = await postRpc(`${baseUrl}/c/dev`, token, "prompts/list");
    const devPromptNames = devPrompts.result.prompts.map((p) => p.name);
    assert.ok(devPromptNames.includes("skill_local-audit-helper"));
    assert.equal(devPromptNames.includes("skill_incident-runbook"), false);

    // skills_list scoped to dev
    const devListCall = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_list",
      arguments: {},
    });
    const devListData = JSON.parse(devListCall.result.content[0].text);
    assert.equal(devListData.count, 2);
    assert.ok(devListData.skills.every((s) => s.category === "dev"));

    // skills_get returns SKILL.md + file list
    const devGetCall = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_get",
      arguments: { skill: "local-audit-helper" },
    });
    assert.equal(devGetCall.result.isError, undefined);
    const devGetData = JSON.parse(devGetCall.result.content[0].text);
    assert.equal(devGetData.slug, "local-audit-helper");
    assert.ok(devGetData.instructions.includes("Local Audit Helper"));
    assert.ok(devGetData.files.some((f) => f.path === "references/checklist.md"));

    // skills_read_file reads attached file cleanly
    const devReadCall = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_read_file",
      arguments: { skill: "local-audit-helper", path: "references/checklist.md" },
    });
    assert.equal(devReadCall.result.isError, undefined);
    const devReadData = JSON.parse(devReadCall.result.content[0].text);
    assert.ok(devReadData.content.includes("Check auth boundaries"));

    // Strict cross-category rejection on /mcp/c/dev
    const crossList = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_list",
      arguments: { category: "ops" },
    });
    assert.equal(crossList.result.isError, true);
    assert.match(JSON.parse(crossList.result.content[0].text).error, /isolated to category "dev"/);

    const crossGet = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_get",
      arguments: { skill: "incident-runbook" },
    });
    assert.equal(crossGet.result.isError, true);

    const crossRead = await postRpc(`${baseUrl}/c/dev`, token, "tools/call", {
      name: "skills_read_file",
      arguments: { skill: "incident-runbook", path: "references/rollback.md" },
    });
    assert.equal(crossRead.result.isError, true);

    const crossPrompt = await postRpc(`${baseUrl}/c/dev`, token, "prompts/get", {
      name: "skill_incident-runbook",
      arguments: {},
    });
    assert.ok(crossPrompt.error, "Cross-category prompts/get must be rejected");

    // 10. Per-tool switch disables skills:builtin:read_file immediately
    await controller.saveToolOverride({ toolId: "skills:builtin:read_file", enabled: false });
    const devToolsAfterDisable = await postRpc(`${baseUrl}/c/dev`, token, "tools/list");
    assert.deepEqual(
      devToolsAfterDisable.result.tools.map((t) => t.name),
      ["skills_list", "skills_get"],
    );

    // 11. Toggle skill off removes it from prompts/list; delete file works
    await controller.toggleSkill({ id: opsSkill.id, enabled: false });
    const promptsAfterDisable = await postRpc(baseUrl, token, "prompts/list");
    assert.equal(
      promptsAfterDisable.result.prompts.some((p) => p.name === "skill_incident-runbook"),
      false,
    );
    await controller.toggleSkill({ id: opsSkill.id, enabled: true });

    // 12. Bundle export redacts custom skillSource headers & replace import restores skills + files + overrides
    const bundle = controller.exportBundle({ redactSecrets: true });
    assert.equal(bundle.skills.length, 3);
    const exportedLocal = bundle.skills.find((s) => s.slug === "local-audit-helper");
    assert.ok(exportedLocal.content.includes("Local Audit Helper"));
    assert.ok(exportedLocal.files["references/checklist.md"].includes("Check auth boundaries"));
    const exportedSrc = bundle.skillSources.find((s) => s.id === customSrc.id);
    assert.equal(exportedSrc.headers.Authorization, "Bearer <REDACTED>");

    const replaceImp = await controller.importBundle({ jsonText: JSON.stringify(bundle), replace: true });
    assert.equal(replaceImp.redactedCount, 1);
    assert.equal(replaceImp.overview.skills.length, 3);
    const restoredReadFileTool = replaceImp.overview.tools.find((t) => t.toolId === "skills:builtin:read_file");
    assert.equal(restoredReadFileTool.overrideEnabled, false);
    const restoredLocal = replaceImp.overview.skills.find((s) => s.slug === "local-audit-helper");
    const restoredFile = await controller.readSkillFileContent({ id: restoredLocal.id, path: "references/checklist.md" });
    assert.ok(restoredFile.content.includes("Check auth boundaries"));

    // Clean up custom file & delete custom source
    await controller.deleteSkillSource({ id: customSrc.id });
    const afterDelSrc = await controller.buildOverview();
    assert.equal(afterDelSrc.skillSources.some((s) => s.id === customSrc.id), false);
  } finally {
    await controller.dispose();
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.7.2 gateway port conflict diagnostics: EADDRINUSE errorCode, suggestedPort & recovery", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-port-conflict-"));
  const blocker = net.createServer();
  let controller = null;
  try {
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const occupiedPort = blocker.address().port;

    const fakeHome = path.join(tmpBase, "home");
    await mkdir(fakeHome, { recursive: true });
    controller = createGatewayController({
      dataDir: path.join(tmpBase, "data"),
      home: fakeHome,
      logger: { info() {}, warn() {}, error() {} },
    });
    await controller.init();

    // Switch gateway to the occupied port to trigger EADDRINUSE
    const conflictRes = await controller.updateGatewayConfig({ port: occupiedPort, enabled: true, restart: true });
    const st1 = conflictRes.overview.gateway.status;
    assert.equal(st1.running, false);
    assert.equal(st1.errorCode, "EADDRINUSE");
    assert.match(String(st1.error || ""), /EADDRINUSE/i);
    assert.ok(Number.isInteger(st1.suggestedPort) && st1.suggestedPort > 0 && st1.suggestedPort !== occupiedPort);

    // One-click switch to suggested free port recovers immediately
    const switchRes = await controller.updateGatewayConfig({
      port: st1.suggestedPort,
      enabled: true,
      restart: true,
    });
    const st2 = switchRes.overview.gateway.status;
    assert.equal(st2.running, true);
    assert.equal(st2.port, st1.suggestedPort);
    assert.equal(st2.error, null);
    assert.equal(st2.errorCode, null);
    assert.equal(st2.suggestedPort, null);

    // Release blocker and retry original port
    await new Promise((resolve) => blocker.close(resolve));
    const retryRes = await controller.updateGatewayConfig({ port: occupiedPort, enabled: true, restart: true });
    const st3 = retryRes.overview.gateway.status;
    assert.equal(st3.running, true);
    assert.equal(st3.port, occupiedPort);
    assert.equal(st3.error, null);
    assert.equal(st3.errorCode, null);
  } finally {
    if (controller) await controller.dispose();
    await new Promise((resolve) => {
      try {
        blocker.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.8.2 CodexHost 0.48+ adaptation: strict IPC JSON & 2 MiB ceiling, bounded harness concurrency, WorkBuddy/WorkBuddy CN, CODEX_HOME & 0.48 skill roots", async () => {
  // 1. Strict JSON serialization guard matching CodexHost 0.45+ backend IPC serializer
  const assertCodexHostStrictJson = (value) => {
    JSON.stringify(value, (_k, v) => {
      if (v === undefined || typeof v === "function" || typeof v === "symbol" || (typeof v === "number" && !Number.isFinite(v))) {
        throw new TypeError("Not a JSON value");
      }
      return v;
    });
  };

  const dirty = {
    a: 1,
    b: undefined,
    c: NaN,
    d: Infinity,
    fn: () => {},
    arr: [1, undefined, NaN, { nested: undefined, ok: "yes" }],
    date: new Date("2026-12-16T00:00:00.000Z"),
  };
  const cleaned = sanitizeIpcPayload(dirty);
  assertCodexHostStrictJson(cleaned);
  assert.equal("b" in cleaned, false);
  assert.equal("fn" in cleaned, false);
  assert.equal(cleaned.c, null);
  assert.equal(cleaned.d, null);
  assert.deepEqual(cleaned.arr, [1, null, null, { ok: "yes" }]);
  assert.equal(cleaned.date, "2026-12-16T00:00:00.000Z");

  // 2. 2 MiB IPC payload trimming for huge overview & graceful error for oversized non-overview payloads
  const bigOverview = {
    ok: true,
    gateway: { host: "127.0.0.1", port: 4399 },
    upstreams: [
      {
        id: "u1",
        name: "huge",
        discoveredTools: Array.from({ length: 60 }, (_, idx) => ({
          name: `tool_${idx}`,
          description: "x".repeat(600),
          inputSchema: { type: "object", properties: { blob: { type: "string", description: "y".repeat(600) } } },
        })),
      },
    ],
    tools: Array.from({ length: 60 }, (_, idx) => ({
      toolId: `mcp:u1:tool_${idx}`,
      description: "z".repeat(600),
      inputSchema: { type: "object", properties: { blob: { type: "string", description: "w".repeat(600) } } },
    })),
    logs: Array.from({ length: 200 }, (_, idx) => ({ id: idx, argsPreview: "L".repeat(200) })),
  };
  const fittedOverview = fitIpcResponsePayload(bigOverview, { maxBytes: 40_000 });
  assertCodexHostStrictJson(fittedOverview);
  assert.equal(fittedOverview.ok, true);
  assert.equal(fittedOverview.ipcTrimmed, true);
  assert.ok(Buffer.byteLength(JSON.stringify(fittedOverview), "utf8") <= 40_000);

  const oversizedNonOverview = fitIpcResponsePayload(
    { ok: true, bundle: { raw: "A".repeat(80_000) } },
    { maxBytes: 20_000 },
  );
  assert.equal(oversizedNonOverview.ok, false);
  assert.equal(oversizedNonOverview.code, "IPC_PAYLOAD_TOO_LARGE");

  // 3. Built-in targets updated for CodexHost 0.45+ & v0.9.0 (25 targets including WorkBuddy, WorkBuddy CN, DeepSeek Desktop/Web)
  const fakeHome = "/tmp/fake-home-045";
  const targets = getBuiltinAiTargets(fakeHome, "darwin", {});
  assert.equal(targets.length, 25);
  const wbGlobal = targets.find((t) => t.id === "workbuddy");
  const wbCn = targets.find((t) => t.id === "workbuddy-cn");
  const kimi = targets.find((t) => t.id === "kimi");
  const cursor = targets.find((t) => t.id === "cursor");
  assert.ok(wbGlobal && wbGlobal.defaultPath === path.join(fakeHome, ".workbuddy-ai", "mcp.json"));
  assert.ok(wbCn && wbCn.defaultPath === path.join(fakeHome, ".workbuddy", "mcp.json"));
  assert.ok(kimi && kimi.detectFiles.includes(path.join(fakeHome, ".kimi-code", "config.toml")));
  assert.ok(cursor && cursor.detectFiles.includes(path.join(fakeHome, ".cursor", "cli-config.json")));

  const envTargets = getBuiltinAiTargets(fakeHome, "darwin", {
    WORKBUDDY_CONFIG_DIR: "~/custom-wb",
    WORKBUDDYCN_CONFIG_DIR: "/opt/wb-cn",
    HERMES_HOME: "/opt/hermes",
    CODEX_HOME: "/opt/codex-home",
    CLAUDE_CONFIG_DIR: "/opt/claude-cfg",
  });
  assert.equal(envTargets.find((t) => t.id === "codex").defaultPath, path.join("/opt/codex-home", "config.toml"));
  assert.ok(envTargets.find((t) => t.id === "claude-code").detectFiles.includes(path.join("/opt/claude-cfg", "settings.json")));
  assert.equal(envTargets.find((t) => t.id === "workbuddy").defaultPath, path.join(fakeHome, "custom-wb", "mcp.json"));
  assert.equal(envTargets.find((t) => t.id === "workbuddy-cn").defaultPath, path.join("/opt/wb-cn", "mcp.json"));
  assert.equal(envTargets.find((t) => t.id === "hermes").defaultPath, path.join("/opt/hermes", "config.yaml"));

  // 4. Local skill scan dirs include CodexHost 0.45+ clients (antigravity-cli, minimax-code, hermes, copilot, workbuddy, workbuddy-cn, kimi-code)
  const skillDirs = getLocalSkillScanDirs(fakeHome, "darwin", {});
  const skillDirPaths = new Set(skillDirs.map((d) => d.dir));
  for (const expected of [
    path.join(fakeHome, ".agent", "skills"),
    path.join(fakeHome, ".gemini", "antigravity-cli", "skills"),
    path.join(fakeHome, ".copilot", "skills"),
    path.join(fakeHome, ".hermes", "skills"),
    path.join(fakeHome, ".minimax", "skills"),
    path.join(fakeHome, ".workbuddy-ai", "skills"),
    path.join(fakeHome, ".workbuddy", "skills"),
    path.join(fakeHome, ".kimi-code", "skills"),
    path.join(fakeHome, ".pi", "agent", "skills"),
    path.join(fakeHome, ".pi", "skills"),
    path.join(fakeHome, ".config", "opencode", "skill"),
    path.join(fakeHome, ".dsh", "skills"),
  ]) {
    assert.ok(skillDirPaths.has(expected), `Expected skill scan dir: ${expected}`);
  }
  const envSkillDirs = new Set(
    getLocalSkillScanDirs(fakeHome, "darwin", {
      CODEX_HOME: "/opt/codex-custom",
      DSH_HOME: "/opt/dsh-custom",
      PI_CODING_AGENT_DIR: "/opt/pi-custom",
    }).map((d) => d.dir),
  );
  assert.ok(envSkillDirs.has(path.join("/opt/codex-custom", "skills")));
  assert.ok(envSkillDirs.has(path.join("/opt/dsh-custom", "skills")));
  assert.ok(envSkillDirs.has(path.join("/opt/pi-custom", "skills")));

  // 5. Bounded describeHarness concurrency (never exceeds CodexHost's 16-request limit even with 24 harnesses)
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-ch045-"));
  const all24Harnesses = [
    "codex",
    "claude-code",
    "antigravity",
    "cursor-cli",
    "opencode",
    "copilot",
    "grok",
    "pi",
    "omp",
    "codebuddy",
    "qwen-code",
    "kiro-cli",
    "kimi-code",
    "workbuddy",
    "workbuddy-cn",
    "qoder",
    "qoder-cn",
    "zcode",
    "devin",
    "hermes",
    "minimax-code",
    "doubao",
    "deepseek-harness",
    "custom-extra",
  ];
  let inFlightDescribe = 0;
  let peakDescribe = 0;
  let codexHostServer = null;
  let disposeActivated = null;
  try {
    codexHostServer = http.createServer((req, res) => {
      if (req.url === "/v1/harness/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ harnesses: all24Harnesses }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => codexHostServer.listen(0, "127.0.0.1", resolve));
    const chPort = codexHostServer.address().port;
    const chDataDir = path.join(tmpBase, "codexhost-data");
    const extDataDir = path.join(chDataDir, "host-extension-data", "mcp-gateway");
    await mkdir(extDataDir, { recursive: true });
    const credPath = path.join(chDataDir, "cli-credentials.json");
    await writeFile(
      credPath,
      JSON.stringify({
        schemaVersion: 1,
        endpoint: `http://127.0.0.1:${chPort}`,
        token: "chc_testtoken123456789012345678901234567890123",
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    await chmod(credPath, 0o600);

    const handlers = new Map();
    disposeActivated = await activate({
      dataDir: extDataDir,
      harnesses: {
        describe: async (id) => {
          inFlightDescribe += 1;
          if (inFlightDescribe > peakDescribe) peakDescribe = inFlightDescribe;
          if (inFlightDescribe > 16) {
            inFlightDescribe -= 1;
            throw new Error("Too many pending backend harness requests (limit: 16)");
          }
          await new Promise((r) => setTimeout(r, 8));
          inFlightDescribe -= 1;
          return { name: `Host:${id}` };
        },
      },
      handle: (method, fn) => {
        handlers.set(method, fn);
      },
    });

    const sessionRes = await handlers.get("smart-import/session-info")({ forceRefresh: true });
    assertCodexHostStrictJson(sessionRes);
    assert.equal(sessionRes.ok, true);
    assert.equal(sessionRes.available, true);
    assert.equal(sessionRes.harnesses.length, 24);
    assert.ok(peakDescribe <= 6, `Expected peak describeHarness concurrency <= 6, got ${peakDescribe}`);
    assert.equal(sessionRes.harnesses.find((h) => h.id === "minimax-code")?.name, "Host:minimax-code");
    assert.equal(sessionRes.harnesses.find((h) => h.id === "workbuddy-cn")?.name, "Host:workbuddy-cn");

    // Verify overview handler output passes CodexHost 0.45+ strict JSON serialization
    const overviewRes = await handlers.get("overview")({});
    assertCodexHostStrictJson(overviewRes);
    assert.equal(overviewRes.ok, true);
  } finally {
    if (disposeActivated) await disposeActivated();
    if (codexHostServer) await new Promise((resolve) => codexHostServer.close(resolve));
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("v0.9.0 Tool Annotations, read-only mode (global & header), smart output compression, stdio idle sleep, /mcp/u/<slug>, Cordis YAML & project-level sync", async () => {
  // 1. sanitizeToolAnnotations & isToolAllowedInReadOnlyMode unit tests
  assert.equal(sanitizeToolAnnotations(null), null);
  assert.equal(sanitizeToolAnnotations({ bogus: true }), null);
  const ann = sanitizeToolAnnotations({
    title: "Read File",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    ignored: 123,
  });
  assert.deepEqual(ann, {
    title: "Read File",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.equal(isToolAllowedInReadOnlyMode({ sourceType: "mcp", annotations: { readOnlyHint: true } }), true);
  assert.equal(
    isToolAllowedInReadOnlyMode({ sourceType: "mcp", annotations: { readOnlyHint: true, destructiveHint: true } }),
    false,
  );
  assert.equal(isToolAllowedInReadOnlyMode({ sourceType: "mcp", annotations: { readOnlyHint: false } }), false);
  assert.equal(isToolAllowedInReadOnlyMode({ sourceType: "cli", annotations: { readOnlyHint: true } }), false);

  // 2. compressToolResult: structured JSON compaction preserves valid JSON & plain text head+tail truncation
  const hugeJson = JSON.stringify({
    status: "ok",
    records: Array.from({ length: 120 }, (_, i) => ({
      id: i,
      title: `Item #${i}`,
      payload: "A".repeat(400),
    })),
  });
  const jsonComp = compressToolResult({ content: [{ type: "text", text: hugeJson }] }, 3000);
  assert.equal(jsonComp.compressed, true);
  assert.ok(jsonComp.savedChars > 10_000, `Expected substantial JSON savings, got ${jsonComp.savedChars}`);
  assert.ok(jsonComp.result.content[0].text.length <= 3200);
  const parsedComp = JSON.parse(jsonComp.result.content[0].text);
  assert.equal(parsedComp.status, "ok");
  assert.ok(Array.isArray(parsedComp.records));

  const hugePlain = `START_MARKER\n${"line content 0123456789\n".repeat(400)}END_MARKER`;
  const plainComp = compressToolResult({ content: [{ type: "text", text: hugePlain }] }, 2400);
  assert.equal(plainComp.compressed, true);
  assert.ok(plainComp.savedChars > 5000);
  const plainTextOut = plainComp.result.content[0].text;
  assert.ok(plainTextOut.includes("START_MARKER"));
  assert.ok(plainTextOut.includes("END_MARKER"));
  assert.ok(plainTextOut.includes("MCP Gateway truncated"));

  // No-op when maxChars === 0
  const unchanged = compressToolResult({ content: [{ type: "text", text: hugePlain }] }, 0);
  assert.equal(unchanged.compressed, false);
  assert.equal(unchanged.savedChars, 0);

  // 3. DeepSeek Desktop / Web Cordis YAML parser & comment-preserving patcher
  const fakeHome = "/tmp/fake-home-090";
  const dshTargets = getBuiltinAiTargets(fakeHome, "darwin", { DSH_HOME: "/opt/my-dsh" });
  const dshDesktop = dshTargets.find((t) => t.id === "deepseek-desktop");
  const dshWeb = dshTargets.find((t) => t.id === "deepseek-web");
  assert.ok(dshDesktop && dshDesktop.format === "dsh-cordis-yaml");
  assert.equal(dshDesktop.defaultPath, path.join("/opt/my-dsh", "profiles", "desktop", "cordis.patch.yml"));
  assert.ok(dshWeb && dshWeb.format === "dsh-cordis-yaml");
  assert.equal(dshWeb.defaultPath, path.join("/opt/my-dsh", "profiles", "web", "cordis.patch.yml"));

  const origCordis = `# Cordis patch config\ngroup-chat:\n  enabled: true\nmcp-manager:\n  existing_stdio:\n    command: npx\n    args:\n      - -y\n      - demo-mcp\nother-plugin:\n  flag: true\n`;
  const patchedCordis = patchDshCordisYaml(origCordis, "mcp-gateway", {
    url: "http://127.0.0.1:4399/mcp",
    authHeader: "Bearer mgw_cordis_tok",
  });
  assert.match(patchedCordis, /# Cordis patch config/);
  assert.match(patchedCordis, /other-plugin:/);
  const parsedCordis = parseDshCordisYamlServers(patchedCordis);
  assert.equal(parsedCordis.existing_stdio.transport, "stdio");
  assert.equal(parsedCordis["mcp-gateway"].url, "http://127.0.0.1:4399/mcp");
  assert.equal(parsedCordis["mcp-gateway"].headers.Authorization, "Bearer mgw_cordis_tok");
  const removedCordis = patchDshCordisYaml(patchedCordis, "mcp-gateway", null);
  const parsedAfterRemove = parseDshCordisYamlServers(removedCordis);
  assert.equal(Boolean(parsedAfterRemove["mcp-gateway"]), false);
  assert.equal(parsedAfterRemove.existing_stdio.transport, "stdio");

  // 4. End-to-end Gateway tests: annotations, readOnlyMode + X-MCP-Read-Only, compression, stdio idle sleep, /mcp/u/<slug>, project sync & /health
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "mgw-v090-"));
  const dataDir = path.join(tmpBase, "data");
  const projectDir = path.join(tmpBase, "my-repo");
  await mkdir(projectDir, { recursive: true });

  // Custom mock HTTP MCP server with annotated read-only, destructive, and big-output tools
  const mockHttpMcp = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "annot-mcp", version: "1.0.0" } },
        }),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "read_metrics",
                description: "Read-only metrics query",
                inputSchema: { type: "object", properties: { big: { type: "boolean" } } },
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
              },
              {
                name: "drop_table",
                description: "Destructive write operation",
                inputSchema: { type: "object", properties: { table: { type: "string" } } },
                annotations: { readOnlyHint: false, destructiveHint: true },
              },
            ],
          },
        }),
      );
      return;
    }
    if (body.method === "tools/call") {
      const name = body.params?.name;
      if (name === "read_metrics") {
        const text = body.params?.arguments?.big
          ? JSON.stringify({ items: Array.from({ length: 150 }, (_, idx) => ({ idx, blob: "Z".repeat(250) })) })
          : JSON.stringify({ ok: true, value: 42 });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `DROPPED:${body.params?.arguments?.table || ""}` }] },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockHttpMcp.listen(0, "127.0.0.1", r));
  const httpMcpUrl = `http://127.0.0.1:${mockHttpMcp.address().port}/mcp`;

  const controller = createGatewayController({
    dataDir,
    home: path.join(tmpBase, "home"),
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const port = s.address().port;
        s.close(() => resolve(port));
      });
    });
    await controller.init();
    const initOv = await controller.updateGatewayConfig({ port: freePort, rootMode: "direct", enabled: true });
    const baseUrl = initOv.overview.gateway.status.endpointUrl;
    const token = initOv.overview.gateway.token;

    // Add HTTP upstream + stdio upstream + GET/DELETE custom APIs
    const httpUpRes = await controller.saveUpstream({
      name: "Metrics Hub",
      transport: "http",
      url: httpMcpUrl,
    });
    const httpUpId = httpUpRes.upstream.id;
    await controller.probeUpstream({ id: httpUpId });

    const stdioUpRes = await controller.saveUpstream({
      name: "Echo Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [mockStdioPath],
    });
    const stdioUpId = stdioUpRes.upstream.id;
    await controller.probeUpstream({ id: stdioUpId });

    await controller.saveApi({
      name: "get_status",
      method: "GET",
      url: "http://127.0.0.1:9/status",
    });
    await controller.saveApi({
      name: "delete_record",
      method: "DELETE",
      url: "http://127.0.0.1:9/record",
    });

    const ov = await controller.buildOverview();
    const readTool = ov.tools.find((t) => t.sourceId === httpUpId && t.originalName === "read_metrics");
    const dropTool = ov.tools.find((t) => t.sourceId === httpUpId && t.originalName === "drop_table");
    const getApiTool = ov.tools.find((t) => t.originalName === "get_status");
    const delApiTool = ov.tools.find((t) => t.originalName === "delete_record");
    assert.equal(readTool.annotations?.readOnlyHint, true);
    assert.equal(dropTool.annotations?.destructiveHint, true);
    assert.equal(getApiTool.annotations?.readOnlyHint, true);
    assert.equal(delApiTool.annotations?.destructiveHint, true);

    // tools/list returns annotations
    const listRes = await rpcPost(baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    const listedRead = listRes.body.result.tools.find((t) => t.name === readTool.exposedName);
    const listedDrop = listRes.body.result.tools.find((t) => t.name === dropTool.exposedName);
    assert.equal(listedRead.annotations?.readOnlyHint, true);
    assert.equal(listedDrop.annotations?.destructiveHint, true);

    // Per-request X-MCP-Read-Only: 1 blocks destructive tool while allowing readOnly tool
    const blockedHeaderRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-MCP-Read-Only": "1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: dropTool.exposedName, arguments: { table: "users" } },
      }),
    });
    const blockedHeaderJson = await blockedHeaderRes.json();
    assert.equal(blockedHeaderJson.result.isError, true);
    assert.match(blockedHeaderJson.result.content[0].text, /read-only safety mode/i);

    const allowedHeaderRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-MCP-Read-Only": "1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: readTool.exposedName, arguments: { big: false } },
      }),
    });
    const allowedHeaderJson = await allowedHeaderRes.json();
    assert.equal(allowedHeaderJson.result.isError, undefined);
    assert.equal(JSON.parse(allowedHeaderJson.result.content[0].text).value, 42);

    // Enable global readOnlyMode + maxToolOutputChars=3000 + stdioIdleTimeoutSec=60
    await controller.updateGatewayConfig({
      readOnlyMode: true,
      maxToolOutputChars: 3000,
      stdioIdleTimeoutSec: 60,
    });

    // Global readOnlyMode blocks drop_table even without header
    const globalBlocked = await rpcPost(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: dropTool.exposedName, arguments: { table: "orders" } },
      },
      token,
    );
    assert.equal(globalBlocked.body.result.isError, true);
    assert.match(globalBlocked.body.result.content[0].text, /read-only safety mode/i);

    // Large output is compressed structurally and savedChars is recorded in audit logs & /health
    const bigCall = await rpcPost(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: readTool.exposedName, arguments: { big: true } },
      },
      token,
    );
    assert.equal(bigCall.body.result.isError, undefined);
    const bigText = bigCall.body.result.content[0].text;
    assert.ok(bigText.length <= 3200);
    assert.ok(JSON.parse(bigText).items);

    // Turn off global readOnlyMode to test /mcp/u/<slug> and stdio execution + idle sleep
    await controller.updateGatewayConfig({ readOnlyMode: false });

    // Single-upstream direct endpoint /mcp/u/metrics-hub strictly isolates tools
    const upListRes = await rpcPost(`${baseUrl}/u/metrics-hub`, { jsonrpc: "2.0", id: 6, method: "tools/list" }, token);
    assert.equal(upListRes.status, 200);
    const upToolNames = upListRes.body.result.tools.map((t) => t.name).sort();
    assert.deepEqual(upToolNames, [dropTool.exposedName, readTool.exposedName].sort());

    // Calling a stdio tool via /mcp/u/metrics-hub must be rejected
    const crossUpCall = await rpcPost(
      `${baseUrl}/u/metrics-hub`,
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "echo", arguments: { text: "nope" } } },
      token,
    );
    assert.equal(crossUpCall.body.result.isError, true);

    // Unknown upstream exposes 0 tools and rejects tool calls
    const missingUp = await rpcPost(`${baseUrl}/u/does-not-exist`, { jsonrpc: "2.0", id: 8, method: "tools/list" }, token);
    assert.equal(missingUp.status, 200);
    assert.deepEqual(missingUp.body.result.tools, []);

    // Single-upstream stdio endpoint /mcp/u/echo-stdio works and spawns stdio connection
    const stdioListRes = await rpcPost(`${baseUrl}/u/echo-stdio`, { jsonrpc: "2.0", id: 9, method: "tools/list" }, token);
    assert.equal(stdioListRes.status, 200);
    assert.ok(stdioListRes.body.result.tools.length >= 1);
    const stdioToolName = stdioListRes.body.result.tools[0].name;
    const stdioCall = await rpcPost(
      `${baseUrl}/u/echo-stdio`,
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: stdioToolName, arguments: { text: "hello" } } },
      token,
    );
    assert.equal(stdioCall.body.result.isError, undefined);
    assert.equal(controller.mcpManager.getRuntimeStats().activeStdioConnections, 1);

    // Idle sleep reaps the stdio child after timeout and respawns transparently on next call
    const reapedTooSoon = controller.mcpManager.reapIdleStdioConnections(Date.now() + 10_000);
    assert.equal(reapedTooSoon, 0);
    assert.equal(controller.mcpManager.getRuntimeStats().activeStdioConnections, 1);

    const reapedAfterIdle = controller.mcpManager.reapIdleStdioConnections(Date.now() + 120_000);
    assert.equal(reapedAfterIdle, 1);
    assert.equal(controller.mcpManager.getRuntimeStats().activeStdioConnections, 0);

    // Respawn on next call succeeds
    const stdioCallAfterSleep = await rpcPost(
      `${baseUrl}/u/echo-stdio`,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: stdioToolName, arguments: { text: "awake" } } },
      token,
    );
    assert.equal(stdioCallAfterSleep.body.result.isError, undefined);
    assert.equal(controller.mcpManager.getRuntimeStats().activeStdioConnections, 1);

    // Project-level MCP config sync writes all 5 formats & supports remove
    assert.equal(PROJECT_MCP_FORMATS.length, 5);
    const projRes = await controller.syncProjectDir({
      projectDir,
      formats: PROJECT_MCP_FORMATS.map((f) => f.id),
      upstreamId: httpUpId,
      serverName: "metrics-gw",
      remove: false,
    });
    assert.equal(projRes.result.results.length, 5);
    const mcpJson = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
    assert.ok(mcpJson.mcpServers["metrics-gw"].url.endsWith("/mcp/u/metrics-hub"));
    const cursorJson = JSON.parse(await readFile(path.join(projectDir, ".cursor", "mcp.json"), "utf8"));
    assert.ok(cursorJson.mcpServers["metrics-gw"].url.endsWith("/mcp/u/metrics-hub"));
    const vscodeJson = JSON.parse(await readFile(path.join(projectDir, ".vscode", "mcp.json"), "utf8"));
    assert.ok(vscodeJson.servers["metrics-gw"].url.endsWith("/mcp/u/metrics-hub"));
    const codexToml = await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.metrics-gw\]/);
    const opencodeJson = JSON.parse(await readFile(path.join(projectDir, "opencode.json"), "utf8"));
    assert.ok(opencodeJson.mcp["metrics-gw"].url.endsWith("/mcp/u/metrics-hub"));

    // Remove from project dir cleans up entry & creates backup
    const projRemoveRes = await controller.syncProjectDir({
      projectDir,
      formats: ["claude-code", "codex"],
      serverName: "metrics-gw",
      remove: true,
    });
    assert.equal(projRemoveRes.result.results.length, 2);
    const mcpJsonAfter = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
    assert.equal(Boolean(mcpJsonAfter.mcpServers["metrics-gw"]), false);

    // Enhanced /health endpoint & overview.observability telemetry
    const healthUrl = baseUrl.replace(/\/mcp$/, "/health");
    const healthRes = await fetch(healthUrl);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.maxToolOutputChars, 3000);
    assert.equal(health.stdioIdleTimeoutSec, 60);
    assert.equal(health.activeStdioConnections, 1);
    assert.ok(health.totalCalls >= 5);
    assert.ok(health.errorCalls >= 2);
    assert.ok(health.savedChars > 10_000);

    const finalOv = await controller.buildOverview();
    assert.ok(finalOv.observability.savedChars > 10_000);
    assert.ok(finalOv.observability.estimatedSavedTokens > 2_500);
    assert.equal(finalOv.observability.activeStdioConnections, 1);
    assert.equal(finalOv.projectFormats.length, 5);
  } finally {
    await controller.dispose();
    await new Promise((r) => mockHttpMcp.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});
