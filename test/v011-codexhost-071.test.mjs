import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { inspectAiTargets } from "../backend/ai-targets.mjs";
import { readBoundedText } from "../backend/http-utils.mjs";
import { createGatewayController } from "../backend/index.mjs";
import {
  buildChildProxyEnv,
  clearProxyCache,
  createProxyAwareFetch,
  readCodexHostNetworkProxy,
  shouldBypassProxy,
} from "../backend/network-proxy.mjs";
import { createDefaultState } from "../backend/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("manifest.json v0.11.0 satisfies CodexHost v0.71+ summary & schema constraints", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "0.11.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160);
});

test("network-proxy.mjs reads CodexHost v0.71.0 network-proxy-v1.json, applies bypass/CIDR rules, and builds child env", async () => {
  clearProxyCache();
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "mgw-proxy-"));
  try {
    await writeFile(
      path.join(hostDataDir, "network-proxy-v1.json"),
      JSON.stringify({
        proxyUrl: "http://127.0.0.1:7890",
        bypassList: ["*.corp.internal", ".local.test", "10.0.0.0/8", "api.direct.example:8443"],
      }),
      "utf8",
    );

    const info = readCodexHostNetworkProxy({ hostDataDir, env: {}, enabled: true });
    assert.equal(info.active, true);
    assert.equal(info.source, "app");
    assert.equal(info.proxyUrl, "http://127.0.0.1:7890");
    assert.equal(info.redactedProxyUrl, "http://127.0.0.1:7890");
    assert.equal(info.bypassCount, 4);

    // Loopback always bypasses
    assert.equal(shouldBypassProxy("http://127.0.0.1:4399/mcp", info.bypassList), true);
    assert.equal(shouldBypassProxy("http://localhost:14598/v1/group/post", info.bypassList), true);
    assert.equal(shouldBypassProxy("http://[::1]:8080/health", info.bypassList), true);
    // Bypass rules (wildcard, dot-suffix, CIDR, host:port)
    assert.equal(shouldBypassProxy("https://git.corp.internal/api", info.bypassList), true);
    assert.equal(shouldBypassProxy("https://svc.local.test/v1", info.bypassList), true);
    assert.equal(shouldBypassProxy("http://10.24.1.9/metrics", info.bypassList), true);
    assert.equal(shouldBypassProxy("https://api.direct.example:8443/v1", info.bypassList), true);
    assert.equal(shouldBypassProxy("https://api.direct.example:443/v1", info.bypassList), false);
    // External target uses proxy
    assert.equal(shouldBypassProxy("https://api.github.com/repos", info.bypassList), false);

    // Child process proxy env injection respects existing explicit vars
    const injected = buildChildProxyEnv({}, info);
    assert.equal(injected.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(injected.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.ok(injected.NO_PROXY.includes("127.0.0.1"));
    assert.ok(injected.NO_PROXY.includes("*.corp.internal"));

    const untouched = buildChildProxyEnv({ HTTPS_PROXY: "http://10.1.1.1:8080" }, info);
    assert.deepEqual(untouched, {});
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
    clearProxyCache();
  }
});

test("createProxyAwareFetch routes external HTTP requests through local proxy while bypassing loopback & bypassList", async () => {
  const proxiedUrls = [];
  const proxyServer = http.createServer((req, res) => {
    proxiedUrls.push(req.url);
    res.writeHead(200, { "content-type": "application/json", "x-via": "codexhost-app-proxy" });
    res.end(JSON.stringify({ proxied: true, target: req.url }));
  });
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  let directFallbackCount = 0;
  const mockDirectFetch = async (url) => {
    directFallbackCount += 1;
    return new Response(JSON.stringify({ direct: true, target: String(url) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const proxyFetch = createProxyAwareFetch({
      getProxyInfo: () => ({
        enabled: true,
        active: true,
        source: "app",
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        bypassList: ["*.bypassed.example"],
      }),
      baseFetch: mockDirectFetch,
    });

    // External URL goes through proxy server and works with readBoundedText
    const res1 = await proxyFetch("http://upstream.remote.example/v1/tools", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.headers.get("x-via"), "codexhost-app-proxy");
    const bounded = await readBoundedText(res1);
    assert.deepEqual(JSON.parse(bounded.text), {
      proxied: true,
      target: "http://upstream.remote.example/v1/tools",
    });
    assert.equal(proxiedUrls.length, 1);

    // Bypassed domain falls through directly to baseFetch
    const res2 = await proxyFetch("http://internal.bypassed.example/health");
    assert.deepEqual(await res2.json(), {
      direct: true,
      target: "http://internal.bypassed.example/health",
    });
    // Loopback always falls through directly to baseFetch
    const res3 = await proxyFetch("http://127.0.0.1:4399/health");
    assert.equal(res3.ok, true);
    assert.equal(directFallbackCount, 2);
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test("ai-targets.mjs detects CodexHost PR #3720 migrated WorkBuddy international & CN auth files", async () => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "mgw-wb-"));
  try {
    await mkdir(path.join(fakeHome, ".workbuddy-ai", "auth"), { recursive: true });
    await mkdir(path.join(fakeHome, ".workbuddy", "auth"), { recursive: true });
    await writeFile(path.join(fakeHome, ".workbuddy-ai", "auth", "workbuddy-desktop-ai.info"), "{}", "utf8");
    await writeFile(path.join(fakeHome, ".workbuddy", "auth", "workbuddy-desktop.info"), "{}", "utf8");

    const state = createDefaultState();
    const targets = await inspectAiTargets(state, { home: fakeHome, platform: "darwin", env: {} });
    const wbIntl = targets.find((t) => t.id === "workbuddy");
    const wbCn = targets.find((t) => t.id === "workbuddy-cn");
    assert.equal(wbIntl?.detected, true);
    assert.equal(wbCn?.detected, true);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("createGatewayController exposes CodexHost v0.71.0 networkProxy status in overview and persists followHostProxy toggle", async () => {
  clearProxyCache();
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "mgw-ctrl-proxy-"));
  const dataDir = path.join(hostDataDir, "host-extension-data", "mcp-gateway");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(hostDataDir, "network-proxy-v1.json"),
    JSON.stringify({ proxyUrl: "http://127.0.0.1:7897", bypassList: ["internal.local"] }),
    "utf8",
  );

  const controller = createGatewayController({
    dataDir,
    home: hostDataDir,
    codexHostDataDir: hostDataDir,
    codexHostEnv: {},
  });

  try {
    await controller.init({ startServer: false });
    const ov1 = await controller.buildOverview();
    assert.equal(ov1.gateway.followHostProxy, true);
    assert.equal(ov1.networkProxy.active, true);
    assert.equal(ov1.networkProxy.source, "app");
    assert.equal(ov1.networkProxy.proxyUrl, "http://127.0.0.1:7897");
    assert.equal(ov1.networkProxy.bypassCount, 1);

    const updated = await controller.updateGatewayConfig({ followHostProxy: false });
    assert.equal(updated.overview.gateway.followHostProxy, false);
    assert.equal(updated.overview.networkProxy.active, false);
  } finally {
    await controller.dispose();
    await rm(hostDataDir, { recursive: true, force: true });
    clearProxyCache();
  }
});
