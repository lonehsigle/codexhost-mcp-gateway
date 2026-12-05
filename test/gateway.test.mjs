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
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { patchCodexToml } from "../backend/ai-targets.mjs";
import { createGatewayController } from "../backend/index.mjs";
import { extractFromDocumentLocal } from "../backend/smart-import.mjs";
import { parseCurlCommand, parseMcpServersJson, parseOpenApiSpec } from "../shared/models.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mockStdioPath = path.join(__dirname, "mock-stdio-mcp.mjs");

async function startMockServers() {
  // 1. Mock upstream Streamable HTTP MCP server
  const mcpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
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

test("packed extension ZIP exists and satisfies CodexHost manifestVersion 2 limits", async () => {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.id, "mcp-gateway");

  const zipPath = path.join(repoRoot, "dist", `${manifest.id}-${manifest.version}.zip`);
  const info = await stat(zipPath);
  assert.ok(info.size > 5000 && info.size < 64 * 1024 * 1024);

  const iconBytes = await readFile(path.join(repoRoot, manifest.icon));
  assert.ok(iconBytes.length <= 128 * 1024);
  // PNG magic header
  assert.deepEqual([...iconBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("smart import extracts CLI/JSON/cURL docs locally with placeholders and supports user-configured AI gateway fallback", async () => {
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

  // Spin up mock OpenAI-compatible AI gateway to verify user-configured AI parser end-to-end
  const mockAiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(req.headers.authorization, "Bearer user-ai-key");
    const isPing = body.messages?.[0]?.content === "Reply with OK";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (isPing) {
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "AI 识别出 1 个发货查询 API",
                upstreams: [],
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
              }),
            },
          },
        ],
      }),
    );
  });
  await new Promise((r) => mockAiServer.listen(0, "127.0.0.1", r));
  const aiBaseUrl = `http://127.0.0.1:${mockAiServer.address().port}/v1`;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-ai-test-"));
  const controller = createGatewayController({ dataDir: tmpDir, home: tmpDir });
  try {
    await controller.store.init();
    controller.store.state.gateway.enabled = false;
    await controller.store.saveState();

    // Unconfigured AI parser fails with AI_NOT_CONFIGURED
    await assert.rejects(
      () => controller.smartImportAnalyze({ inputText: "Prose API doc", useAi: true }),
      (err) => err?.code === "AI_NOT_CONFIGURED",
    );

    await controller.saveAiParserConfig({
      baseUrl: aiBaseUrl,
      apiKey: "user-ai-key",
      model: "gpt-4o-mini",
    });
    const testRes = await controller.testAiParser();
    assert.equal(testRes.ok, true);

    const aiRes = await controller.smartImportAnalyze({
      inputText: "Endpoint: GET https://logistics.example.com/v2/shipments/{trackingNo} with X-Ship-Key header.",
      useAi: true,
    });
    assert.equal(aiRes.mode, "ai");
    assert.equal(aiRes.apis.length, 1);
    assert.equal(aiRes.apis[0].name, "query_shipment");
    assert.equal(aiRes.placeholders.length, 1);

    const committed = await controller.smartImportCommit({ apis: aiRes.apis });
    assert.equal(committed.addedApis, 1);
    assert.equal(committed.overview.apis.length, 1);
  } finally {
    await controller.dispose();
    await new Promise((r) => mockAiServer.close(r));
    await rm(tmpDir, { recursive: true, force: true });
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
  const controller = createGatewayController({ dataDir: defaultDir, home: tmpBase });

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
