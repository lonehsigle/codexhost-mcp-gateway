import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SmartImportSessionManager } from "../backend/codexhost-session.mjs";
import { activate } from "../backend/index.mjs";
import { getLocalSkillScanDirs } from "../backend/skills-hub.mjs";
import { detectColorScheme } from "../web/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("manifest.json v0.10.0 satisfies CodexHost v0.70.0 summary & compatibility rules", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "0.10.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160, "zh-CN description fits 160-char extensions-summary.md budget");
  assert.ok(manifest.description.en.length <= 200);
});

test("web/index.mjs detectColorScheme respects data-cx-color-scheme and hostApi over dark system preference", () => {
  const makeEl = (attrs = {}, classes = []) => ({
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k) => k in attrs,
    classList: { contains: (c) => classes.includes(c) },
  });
  const darkMediaWin = {
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ colorScheme: "dark" }),
  };

  // Explicit host light overrides system dark (inverted theme)
  const docExplicitLight = {
    documentElement: makeEl({ "data-cx-color-scheme": "light" }),
    body: makeEl({ "data-ds-dark-theme": "" }),
    defaultView: darkMediaWin,
  };
  assert.equal(detectColorScheme(docExplicitLight), "light");

  // Explicit host API overrides DOM
  assert.equal(detectColorScheme(docExplicitLight, { colorScheme: "dark" }), "dark");
  assert.equal(
    detectColorScheme(
      {
        documentElement: makeEl({ "data-color-scheme": "dark" }),
        body: makeEl(),
        defaultView: { matchMedia: () => ({ matches: false }) },
      },
      null,
    ),
    "dark",
  );
});

test("backend/skills-hub.mjs includes CodexHost v0.70.0 OMP and env-aware scan directories", () => {
  const dirs = getLocalSkillScanDirs("/tmp/fake-home", "darwin", {
    OMP_AGENT_DIR: "/tmp/custom-omp",
    CLAUDE_CONFIG_DIR: "/tmp/custom-claude",
    CURSOR_CONFIG_DIR: "/tmp/custom-cursor",
    KIRO_HOME: "/tmp/custom-kiro",
    QWEN_HOME: "/tmp/custom-qwen",
  });
  const byId = new Map(dirs.map((d) => [d.clientId, d.dir]));
  assert.equal(byId.get("omp-agent"), path.resolve("/tmp/custom-omp/skills"));
  assert.equal(byId.get("omp-legacy"), path.join("/tmp/fake-home", ".omp", "skills"));
  assert.equal(byId.get("claude-code"), path.resolve("/tmp/custom-claude/skills"));
  assert.equal(byId.get("cursor"), path.resolve("/tmp/custom-cursor/skills"));
  assert.equal(byId.get("kiro"), path.resolve("/tmp/custom-kiro/skills"));
  assert.equal(byId.get("qwen"), path.resolve("/tmp/custom-qwen/skills"));
});

test("SmartImportSessionManager handles v0.70.0 harnesses, pendingQuestions grace window, and <1s dispose", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-v010-"));
  let hangCancel = false;
  let pollCount = 0;

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/v1/harness/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ harnesses: ["command-code", "grok-bot", "muse", "muse-app", "codex-usage"] }));
      return;
    }
    if (req.url === "/v1/delegate/start") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          threadId: "thr_v070_test",
          harnessId: body.harnessId || "muse",
          status: "running",
          deepLink: "codex://threads/thr_v070_test",
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/read") {
      pollCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "running",
          progress: [{ text: "Inspecting OpenAPI doc..." }],
          pendingQuestions:
            pollCount === 1
              ? [{ question: "Which authentication scheme should be used?" }]
              : [],
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/cancel") {
      if (hangCancel) {
        // Deliberately stall longer than CodexHost's 1s dispose budget
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }
        }, 3_000).unref();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  const credsPath = path.join(tmpDir, "cli-credentials.json");
  await writeFile(
    credsPath,
    JSON.stringify({
      schemaVersion: 1,
      endpoint: `http://127.0.0.1:${port}`,
      token: "test-token",
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
    "utf8",
  );
  if (process.platform !== "win32") await chmod(credsPath, 0o600);

  const mgr = new SmartImportSessionManager({
    dataDir: path.join(tmpDir, "host-extension-data", "mcp-gateway"),
    codexHostDataDir: tmpDir,
  });

  try {
    const info = await mgr.getInfo({ forceRefresh: true });
    assert.equal(info.available, true);
    const nameById = new Map(info.harnesses.map((h) => [h.id, h.name]));
    assert.equal(nameById.get("command-code"), "Command Code");
    assert.equal(nameById.get("grok-bot"), "Grok Bot");
    assert.equal(nameById.get("muse"), "Muse Code");
    assert.equal(nameById.get("muse-app"), "Meta Muse");
    assert.equal(nameById.get("codex-usage"), "Codex");

    const started = await mgr.start({ inputText: "Sample REST API docs", harnessId: "muse" });
    assert.equal(started.harnessId, "muse");
    assert.equal(started.harnessName, "Muse Code");

    // Simulate job approaching initial deadline while awaiting user answer
    const internalJob = mgr.jobs.get(started.jobId);
    internalJob.deadlineAt = Date.now() + 2_000;
    const polled = await mgr.poll({ jobId: started.jobId });
    assert.equal(polled.pendingQuestion, true);
    assert.deepEqual(polled.pendingQuestions, ["Which authentication scheme should be used?"]);
    assert.ok(internalJob.deadlineAt > Date.now() + 5 * 60_000, "pendingQuestions extends active deadline");

    // Verify dispose finishes well under 1s even if /v1/thread/cancel hangs
    hangCancel = true;
    const t0 = Date.now();
    await mgr.dispose();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 950, `dispose took ${elapsed}ms, expected <950ms`);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("backend activate() exposes host/open-session backed by ctx.windows.showHost", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-gw-host-open-"));
  const handlers = new Map();
  const openedRoutes = [];
  const dispose = await activate({
    dataDir: tmpDir,
    handle: (name, fn) => handlers.set(name, fn),
    windows: {
      showHost: async (route) => {
        openedRoutes.push(route);
      },
    },
  });

  try {
    const overview = await handlers.get("overview")({});
    assert.equal(overview.ok, true);
    assert.equal(overview.hostCapabilities?.canOpenThreadInHost, true);

    const openRes = await handlers.get("host/open-session")({ threadId: "thr_abc/123" });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.opened, true);
    assert.deepEqual(openedRoutes, ["/threads/thr_abc%2F123"]);
  } finally {
    await dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
