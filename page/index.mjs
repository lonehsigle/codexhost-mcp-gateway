/**
 * Cross-platform MCP Unified Gateway page entry (`manifestVersion: 2` `page`).
 * Runs identically in CodexHost Desktop (Shadow DOM) and Web.
 */

import { createTranslator } from "../shared/i18n.mjs";
import { buildGatewayBaseUrl, CATEGORY_COLORS, formatKeyValueLines, isSafeOAuthUrl } from "../shared/models.mjs";
import { buildSampleArgsFromSchema, copyToClipboard, el, svgIcon } from "./dom.mjs";
import { renderModal } from "./modals.mjs";
import { renderCatalogTab } from "./tabs/catalog.mjs";
import { renderPlaygroundTab } from "./tabs/playground.mjs";
import { renderSettingsTab } from "./tabs/settings.mjs";
import { renderSkillsTab } from "./tabs/skills.mjs";
import { renderTargetsTab } from "./tabs/targets.mjs";

export async function mount(root, api) {
  const state = {
    locale: api.locale || "zh-CN",
    colorScheme: api.colorScheme || "light",
    tab: "catalog",
    loading: true,
    loadError: null,
    overview: null,
    selectedCategory: "all",
    search: "",
    searchComposing: false,
    typeFilter: "all",
    statusFilter: "all",
    expandedUpstreams: new Set(),
    probingIds: new Set(),
    probingFeedIds: new Set(),
    feedProbeSamples: {},
    rssHubExpanded: false,
    skillsHubExpanded: false,
    skillsMarketQuery: "",
    skillsMarketComposing: false,
    skillsMarketSourceId: "all",
    skillsMarketInstallCategoryId: "",
    skillsMarketResult: null,
    skillsMarketLoading: false,
    skillsMarketTimer: null,
    skillsMarketSeq: 0,
    installingMarketIds: new Set(),
    syncingSkillIds: new Set(),
    batchProbing: false,
    syncingTargetIds: new Set(),
    selectedTargetId: null,
    showUninstalledTargets: false,
    editingTargetPathId: null,
    editingTargetPathDraft: "",
    targetScopeDrafts: {},
    targetServerNameDrafts: {},
    copyScopeSlug: null,
    copyFormat: "claudeCode",
    playgroundToolId: "",
    playgroundArgsText: "{}",
    playgroundRunning: false,
    playgroundResult: null,
    logStatusFilter: "all",
    logSearchQuery: "",
    projectSyncDir: "",
    projectSyncFormats: ["claude-code", "cursor"],
    projectSyncScope: "",
    projectSyncServerName: "",
    projectSyncBusy: false,
    gwDraft: null,
    revealToken: false,
    storagePathDraft: null,
    storageMigrate: true,
    exportRedactSecrets: true,
    importBundleText: "",
    modal: null,
    oauthPollTimer: null,
    smartSessionPollTimer: null,
    registrySearchTimer: null,
    registrySearchSeq: 0,
    toasts: [],
  };

  let translate = createTranslator(state.locale);
  const t = (key, vars) => translate(key, vars);

  const rootEl = el("div", {
    className: `mg-root ${state.colorScheme === "dark" ? "is-dark" : ""}`,
    lang: state.locale,
  });
  root.replaceChildren(rootEl);

  const toast = (message, isError = false) => {
    const id = `${Date.now()}_${Math.random()}`;
    state.toasts.push({ id, message, isError });
    render();
    setTimeout(() => {
      state.toasts = state.toasts.filter((item) => item.id !== id);
      render();
    }, 2800);
  };

  const stopOAuthPolling = () => {
    if (state.oauthPollTimer) {
      clearTimeout(state.oauthPollTimer);
      state.oauthPollTimer = null;
    }
  };

  const stopSmartSessionPolling = () => {
    if (state.smartSessionPollTimer) {
      clearTimeout(state.smartSessionPollTimer);
      state.smartSessionPollTimer = null;
    }
  };

  const stopRegistrySearchTimer = () => {
    if (state.registrySearchTimer) {
      clearTimeout(state.registrySearchTimer);
      state.registrySearchTimer = null;
    }
  };

  const stopSkillsMarketTimer = () => {
    if (state.skillsMarketTimer) {
      clearTimeout(state.skillsMarketTimer);
      state.skillsMarketTimer = null;
    }
  };

  const invoke = async (method, params) => {
    const res = await api.backend.invoke(method, params);
    if (!res || res.ok === false) {
      const err = new Error(res?.error || `RPC ${method} failed`);
      if (res?.code) err.code = res.code;
      if (res?.meta) err.meta = res.meta;
      throw err;
    }
    return res;
  };

  const applyOverview = (next) => {
    state.overview = next;
    state.loading = false;
    state.loadError = null;
    if (
      state.selectedCategory !== "all" &&
      state.selectedCategory !== "uncategorized" &&
      !(next.categories || []).some((c) => c.id === state.selectedCategory)
    ) {
      state.selectedCategory = "all";
    }
  };

  const refresh = async () => {
    try {
      const res = await invoke("overview");
      applyOverview(res);
    } catch (err) {
      state.loading = false;
      state.loadError = err instanceof Error ? err.message : String(err);
    }
    render();
  };

  const actions = {
    rerender: () => render(),
    toast,
    closeModal: () => {
      if (state.modal?.type === "oauth" && state.modal.sessionId && state.modal.step === "waiting") {
        void invoke("oauth/cancel", { sessionId: state.modal.sessionId }).catch(() => {});
      }
      if (state.modal?.type === "smart-import" && state.modal.sessionJob?.state === "running") {
        void invoke("smart-import/session-cancel", { jobId: state.modal.sessionJob.jobId }).catch(() => {});
      }
      stopOAuthPolling();
      stopSmartSessionPolling();
      stopRegistrySearchTimer();
      state.modal = null;
      render();
    },

    openCategoryModal: (cat) => {
      const count = state.overview?.categories?.length || 0;
      state.modal = {
        type: "category",
        error: null,
        busy: false,
        draft: {
          id: cat?.id || "",
          name: cat?.name || "",
          slug: cat?.slug || "",
          slugTouched: Boolean(cat?.slug),
          description: cat?.description || "",
          color: cat?.color || CATEGORY_COLORS[count % CATEGORY_COLORS.length],
          enabled: cat?.enabled !== false,
        },
      };
      render();
    },

    submitCategoryModal: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "category") return;
      if (!modal.draft.name.trim()) {
        modal.error = t("error.requiredFields");
        render();
        return;
      }
      modal.busy = true;
      render();
      try {
        const res = await invoke("categories/save", modal.draft);
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    confirmDeleteCategory: (cat) => {
      state.modal = {
        type: "confirm",
        title: t("action.delete"),
        message: t("catalog.confirmDeleteCategory", { name: cat.name }),
        onConfirm: async () => {
          try {
            const res = await invoke("categories/delete", { id: cat.id });
            applyOverview(res.overview);
            toast(t("toast.deleted"));
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
          }
          render();
        },
      };
      render();
    },

    resetFilters: () => {
      state.search = "";
      state.typeFilter = "all";
      state.statusFilter = "all";
      state.selectedCategory = "all";
      render();
    },

    initLocalScanSelection: (modal) => {
      const candidates = state.overview?.localScan?.candidates || [];
      modal.scanSelected = new Set(candidates.filter((c) => !c.alreadyInGateway).map((c) => c.candidateKey));
    },

    openMcpModal: (upstream, initialMode = "search") => {
      stopRegistrySearchTimer();
      const defaultCat =
        state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : null;
      const modal = {
        type: "mcp",
        mode: upstream ? "form" : initialMode,
        jsonText: "",
        searchQuery: "",
        searchComposing: false,
        registryItems: [],
        registrySmartMatch: null,
        registrySearching: false,
        registryOffline: false,
        scanSelected: new Set(),
        error: null,
        busy: false,
        draft: {
          id: upstream?.id || "",
          name: upstream?.name || "",
          description: upstream?.description || "",
          categoryId: upstream ? upstream.categoryId || null : defaultCat,
          transport: upstream?.transport || "http",
          command: upstream?.command || "",
          argsText: Array.isArray(upstream?.args) ? upstream.args.join("\n") : "",
          cwd: upstream?.cwd || "",
          envText: formatKeyValueLines(upstream?.env, "="),
          url: upstream?.url || "",
          headersText: formatKeyValueLines(upstream?.headers, ":"),
          timeoutMs: upstream?.timeoutMs || 20_000,
          enabled: upstream?.enabled !== false,
        },
      };
      if (modal.mode === "scan") {
        actions.initLocalScanSelection(modal);
      }
      state.modal = modal;
      render();
    },

    scheduleRegistrySearch: (modal, immediate = false, onLocalUpdate = null) => {
      stopRegistrySearchTimer();
      const q = String(modal?.searchQuery ?? "").trim();
      const notify = () => {
        if (typeof onLocalUpdate === "function") onLocalUpdate();
        else render();
      };
      if (!q) {
        modal.registryItems = [];
        modal.registrySmartMatch = null;
        modal.registrySearching = false;
        modal.registryOffline = false;
        notify();
        return;
      }
      const seq = ++state.registrySearchSeq;
      modal.registrySearching = true;
      notify();
      const run = async () => {
        try {
          const res = await invoke("registry/search", { query: q, limit: 18, includeRemote: true });
          if (state.modal !== modal || seq !== state.registrySearchSeq) return;
          modal.registryItems = Array.isArray(res.items) ? res.items : [];
          modal.registrySmartMatch = res.smartMatch || null;
          modal.registryOffline = Boolean(res.offline);
        } catch {
          if (state.modal !== modal || seq !== state.registrySearchSeq) return;
          modal.registryOffline = true;
        } finally {
          if (state.modal === modal && seq === state.registrySearchSeq) {
            modal.registrySearching = false;
            notify();
          }
        }
      };
      if (immediate) {
        void run();
      } else {
        state.registrySearchTimer = setTimeout(() => {
          state.registrySearchTimer = null;
          void run();
        }, 320);
      }
    },

    applyPresetToForm: (modal, item) => {
      if (!modal || !item) return;
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const desc =
        typeof item.description === "string"
          ? item.description
          : isZh
            ? item.description?.["zh-CN"] || item.description?.en || ""
            : item.description?.en || item.description?.["zh-CN"] || "";
      const draft = modal.draft;
      draft.name = item.id || item.name || "mcp";
      draft.description = desc;
      draft.transport = item.transport === "stdio" ? "stdio" : item.transport === "sse" ? "sse" : "http";
      draft.command = item.transport === "stdio" ? item.command || "" : "";
      draft.argsText = item.transport === "stdio" && Array.isArray(item.args) ? item.args.join("\n") : "";
      draft.cwd = "";
      draft.envText = item.transport === "stdio" ? formatKeyValueLines(item.env, "=") : "";
      draft.url = item.transport !== "stdio" ? item.url || "" : "";
      draft.headersText = item.transport !== "stdio" ? formatKeyValueLines(item.headers, ":") : "";
      modal.mode = "form";
      modal.error = null;
      toast(t("toast.presetPrefilled", { name: item.name || item.id }));
      render();
    },

    quickAddPreset: async (modal, item) => {
      if (!modal || !item || modal.busy) return;
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const desc =
        typeof item.description === "string"
          ? item.description
          : isZh
            ? item.description?.["zh-CN"] || item.description?.en || ""
            : item.description?.en || item.description?.["zh-CN"] || "";
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("upstreams/save", {
          name: item.id || item.name || "mcp",
          description: desc,
          categoryId: modal.draft?.categoryId || null,
          transport: item.transport === "stdio" ? "stdio" : item.transport === "sse" ? "sse" : "http",
          command: item.transport === "stdio" ? item.command || "" : "",
          args: item.transport === "stdio" && Array.isArray(item.args) ? item.args : [],
          env: item.transport === "stdio" ? item.env || {} : {},
          url: item.transport !== "stdio" ? item.url || "" : "",
          headers: item.transport !== "stdio" ? item.headers || {} : {},
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    openLocalScanModal: () => {
      actions.openMcpModal(null, "scan");
    },

    refreshLocalScan: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "mcp") return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("upstreams/scan-local");
        if (state.overview && res.localScan) {
          state.overview.localScan = res.localScan;
        }
        if (state.modal === modal) {
          actions.initLocalScanSelection(modal);
        }
      } catch (err) {
        if (state.modal === modal) {
          modal.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (state.modal === modal) {
          modal.busy = false;
          render();
        }
      }
    },

    submitLocalMcpImport: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "mcp") return;
      const keys = [...(modal.scanSelected || [])];
      if (keys.length === 0) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("upstreams/import-local", {
          candidateKeys: keys,
          categoryId: modal.draft.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(
          res.skipped > 0
            ? t("toast.localImportSkipped", { count: res.count, skipped: res.skipped })
            : t("toast.localImportDone", { count: res.count }),
        );
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    openToolsDrawer: (upstream, query = "") => {
      if (!upstream) return;
      state.modal = {
        type: "tools-drawer",
        upstreamId: upstream.id,
        toolQuery: query,
        toolPage: 0,
      };
      render();
    },

    probeBatchUpstreams: async () => {
      if (state.batchProbing) return;
      state.batchProbing = true;
      render();
      try {
        const res = await invoke("upstreams/probe-batch", {});
        applyOverview(res.overview);
        const authSuffix = res.authRequired > 0 ? t("toast.probeBatchAuthSuffix", { count: res.authRequired }) : "";
        const skippedSuffix = res.skipped > 0 ? t("toast.probeBatchSkipped", { count: res.skipped }) : "";
        toast(
          t("toast.probeBatchDone", {
            passed: res.passed || 0,
            failed: res.failed || 0,
            authSuffix,
            skippedSuffix,
          }),
          (res.failed || 0) > 0 && (res.passed || 0) === 0,
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.batchProbing = false;
        render();
      }
    },

    submitMcpModal: async (payload) => {
      const modal = state.modal;
      if (!modal) return;
      modal.busy = true;
      render();
      try {
        const res = await invoke("upstreams/save", payload);
        applyOverview(res.overview);
        state.modal = null;
        toast(t(res.connectionChanged ? "toast.probeAfterEdit" : "toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    submitMcpJsonImport: async () => {
      const modal = state.modal;
      if (!modal) return;
      modal.busy = true;
      render();
      try {
        const res = await invoke("upstreams/import-json", {
          jsonText: modal.jsonText || "",
          categoryId: modal.draft.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.importedCount", { count: res.count }));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    toggleUpstream: async (id) => {
      try {
        const res = await invoke("upstreams/toggle", { id });
        applyOverview(res.overview);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    confirmDeleteUpstream: (upstream) => {
      state.modal = {
        type: "confirm",
        title: t("action.delete"),
        message: t("catalog.confirmDeleteUpstream", { name: upstream.name }),
        onConfirm: async () => {
          try {
            const res = await invoke("upstreams/delete", { id: upstream.id });
            applyOverview(res.overview);
            toast(t("toast.deleted"));
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
          }
          render();
        },
      };
      render();
    },

    probeUpstream: async (id) => {
      state.probingIds.add(id);
      render();
      try {
        const res = await invoke("upstreams/probe", { id });
        applyOverview(res.overview);
        if (res.skipped) {
          toast(t("toast.probeSkipped"));
          return;
        }
        state.expandedUpstreams.add(id);
        toast(t("toast.probedCount", { count: (res.tools || []).length }));
      } catch (err) {
        await refresh();
        if (err?.code === "AUTH_REQUIRED") {
          const found = (state.overview?.upstreams || []).find((u) => u.id === id);
          if (found) {
            actions.openOAuthModal(found);
          }
          toast(err.message, true);
        } else {
          toast(err instanceof Error ? err.message : String(err), true);
        }
      } finally {
        state.probingIds.delete(id);
        render();
      }
    },

    // ---------- Smart Quick Import (Local Extractor + Zero-Config CodexHost Session) ----------
    openSmartImportModal: () => {
      stopSmartSessionPolling();
      const defaultCat =
        state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : null;
      const cachedSession = state.overview?.codexHostSession || {
        available: false,
        harnesses: [],
        defaultHarnessId: "",
        message: "",
      };
      state.modal = {
        type: "smart-import",
        categoryId: defaultCat,
        inputText: "",
        busy: false,
        busyMode: null,
        error: null,
        sessionInfo: cachedSession,
        sessionInfoLoading: true,
        selectedHarnessId: cachedSession.defaultHarnessId || cachedSession.harnesses?.[0]?.id || "",
        sessionJob: null,
        result: null,
        selectedKeys: new Set(),
        placeholderValues: {},
      };
      render();
      void actions.refreshSmartSessionInfo();
    },

    refreshSmartSessionInfo: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "smart-import") return;
      modal.sessionInfoLoading = true;
      render();
      try {
        const res = await invoke("smart-import/session-info", { forceRefresh: true });
        if (state.modal !== modal) return;
        const info = {
          available: Boolean(res.available),
          reason: res.reason || null,
          message: res.message || "",
          harnesses: Array.isArray(res.harnesses) ? res.harnesses : [],
          defaultHarnessId: res.defaultHarnessId || "",
          preferredHarnessId: res.preferredHarnessId || "",
        };
        modal.sessionInfo = info;
        if (state.overview) {
          state.overview.codexHostSession = info;
        }
        if (
          !modal.selectedHarnessId ||
          !info.harnesses.some((h) => h.id === modal.selectedHarnessId)
        ) {
          modal.selectedHarnessId = info.defaultHarnessId || info.harnesses[0]?.id || "";
        }
      } catch (err) {
        if (state.modal === modal) {
          modal.sessionInfo = {
            available: false,
            reason: err?.code || "HOST_UNREACHABLE",
            message: err instanceof Error ? err.message : String(err),
            harnesses: [],
            defaultHarnessId: "",
          };
        }
      } finally {
        if (state.modal === modal) {
          modal.sessionInfoLoading = false;
          render();
        }
      }
    },

    applySmartImportResult: (modal, res) => {
      modal.result = res;
      modal.selectedKeys = new Set();
      (res.upstreams || []).forEach((_, idx) => modal.selectedKeys.add(`mcp:${idx}`));
      (res.apis || []).forEach((_, idx) => modal.selectedKeys.add(`api:${idx}`));
      (res.feeds || []).forEach((_, idx) => modal.selectedKeys.add(`rss:${idx}`));
      modal.placeholderValues = {};
      for (const ph of res.placeholders || []) {
        modal.placeholderValues[ph.id] = "";
      }
    },

    runSmartImportLocal: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "smart-import") return;
      modal.busy = true;
      modal.busyMode = "local";
      modal.error = null;
      render();
      try {
        const res = await invoke("smart-import/analyze", {
          inputText: modal.inputText || "",
          useSession: false,
        });
        if (state.modal !== modal) return;
        actions.applySmartImportResult(modal, res);
      } catch (err) {
        if (state.modal === modal) {
          modal.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (state.modal === modal) {
          modal.busy = false;
          modal.busyMode = null;
          render();
        }
      }
    },

    startSmartImportSession: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "smart-import") return;
      if (!(modal.inputText || "").trim()) {
        modal.error = t("error.requiredFields");
        render();
        return;
      }

      stopSmartSessionPolling();
      modal.busy = true;
      modal.busyMode = "session";
      modal.error = null;
      modal.sessionJob = null;
      render();

      try {
        const started = await invoke("smart-import/session-start", {
          inputText: modal.inputText || "",
          harnessId: modal.selectedHarnessId || "",
        });
        if (state.modal !== modal) {
          void invoke("smart-import/session-cancel", { jobId: started.jobId }).catch(() => {});
          return;
        }
        modal.sessionJob = started;
        modal.selectedHarnessId = started.harnessId || modal.selectedHarnessId;
        render();

        const TERMINAL_POLL_CODES = new Set([
          "JOB_NOT_FOUND",
          "THREAD_NOT_FOUND",
          "UNAUTHORIZED",
          "FORBIDDEN",
          "CODEXHOST_UNAVAILABLE",
        ]);
        let consecutiveErrors = 0;

        const scheduleNextPoll = () => {
          stopSmartSessionPolling();
          state.smartSessionPollTimer = setTimeout(() => {
            void pollOnce();
          }, 1200);
        };

        const pollOnce = async () => {
          if (state.modal !== modal || !modal.sessionJob || modal.sessionJob.jobId !== started.jobId) {
            stopSmartSessionPolling();
            return;
          }
          try {
            const st = await invoke("smart-import/session-status", { jobId: started.jobId });
            consecutiveErrors = 0;
            if (state.modal !== modal || modal.sessionJob?.jobId !== started.jobId) {
              stopSmartSessionPolling();
              return;
            }
            modal.sessionJob = st;
            if (st.state === "completed") {
              stopSmartSessionPolling();
              modal.busy = false;
              modal.busyMode = null;
              if (st.result) {
                actions.applySmartImportResult(modal, st.result);
              }
              render();
            } else if (st.state === "error") {
              stopSmartSessionPolling();
              modal.busy = false;
              modal.busyMode = null;
              modal.error = st.error || "CodexHost session analysis failed";
              render();
            } else if (st.state === "cancelled") {
              stopSmartSessionPolling();
              modal.busy = false;
              modal.busyMode = null;
              render();
            } else {
              render();
              scheduleNextPoll();
            }
          } catch (err) {
            if (state.modal !== modal || modal.sessionJob?.jobId !== started.jobId) {
              stopSmartSessionPolling();
              return;
            }
            consecutiveErrors += 1;
            const errMsg = err instanceof Error ? err.message : String(err);
            if (TERMINAL_POLL_CODES.has(err?.code) || consecutiveErrors >= 3) {
              stopSmartSessionPolling();
              modal.busy = false;
              modal.busyMode = null;
              modal.error = t("smart.pollFailed", { error: errMsg });
              if (err?.code === "UNAUTHORIZED" || err?.code === "CODEXHOST_UNAVAILABLE") {
                void actions.refreshSmartSessionInfo();
              }
              render();
              return;
            }
            scheduleNextPoll();
          }
        };

        scheduleNextPoll();
      } catch (err) {
        if (state.modal === modal) {
          modal.busy = false;
          modal.busyMode = null;
          modal.error = err instanceof Error ? err.message : String(err);
          if (err?.code === "CODEXHOST_UNAVAILABLE" || err?.code === "NO_HARNESS_AVAILABLE") {
            void actions.refreshSmartSessionInfo();
          }
          render();
        }
      }
    },

    canOpenSessionThread: () =>
      typeof api.navigate?.openThread === "function" ||
      Boolean(state.overview?.hostCapabilities?.canOpenThreadInHost),

    openSessionThread: async (threadId, deepLink = "") => {
      const id = String(threadId ?? "").trim();
      if (id && typeof api.navigate?.openThread === "function") {
        try {
          await api.navigate.openThread(id);
          return true;
        } catch {
          // Fall back to host window routing or copying deepLink below
        }
      }
      if (id && state.overview?.hostCapabilities?.canOpenThreadInHost) {
        try {
          const res = await invoke("host/open-session", { threadId: id });
          if (res?.opened) return true;
        } catch {
          // Fall back to copying deepLink below
        }
      }
      if (deepLink) {
        await copyToClipboard(deepLink);
        toast(t("smart.sessionOpenFailed"));
      }
      return false;
    },

    cancelSmartImportSession: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "smart-import") return;
      stopSmartSessionPolling();
      const jobId = modal.sessionJob?.jobId;
      modal.busy = false;
      modal.busyMode = null;
      if (modal.sessionJob) {
        modal.sessionJob = { ...modal.sessionJob, state: "cancelled" };
      }
      render();
      if (jobId) {
        try {
          await invoke("smart-import/session-cancel", { jobId });
        } catch {
          // Ignore cancel errors
        }
      }
      toast(t("smart.sessionCancelled"));
    },

    commitSmartImport: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "smart-import" || !modal.result) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const upstreams = (modal.result.upstreams || []).map((u) => JSON.parse(JSON.stringify(u)));
        const apis = (modal.result.apis || []).map((a) => JSON.parse(JSON.stringify(a)));
        const feeds = (modal.result.feeds || []).map((f) => JSON.parse(JSON.stringify(f)));
        // Apply user-filled placeholder secrets into cloned drafts
        for (const ph of modal.result.placeholders || []) {
          const val = String(modal.placeholderValues[ph.id] ?? "").trim();
          if (!val) continue;
          if (ph.targetType === "mcp" && upstreams[ph.targetIndex]) {
            const target = upstreams[ph.targetIndex];
            if (ph.fieldGroup === "env") {
              target.env = { ...(target.env || {}), [ph.fieldKey]: val };
            } else if (ph.fieldGroup === "headers") {
              target.headers = { ...(target.headers || {}), [ph.fieldKey]: val };
            } else if (ph.fieldGroup === "arg" && Array.isArray(target.args) && Number.isInteger(ph.argIndex)) {
              if (ph.argIndex >= 0 && ph.argIndex < target.args.length) {
                target.args[ph.argIndex] = `${ph.argPrefix || ""}${val}`;
              }
            }
          } else if (ph.targetType === "api" && apis[ph.targetIndex]) {
            const target = apis[ph.targetIndex];
            if (ph.fieldGroup === "authToken") {
              target.auth = { ...(target.auth || {}), token: val };
            } else if (ph.fieldGroup === "headers") {
              target.headers = { ...(target.headers || {}), [ph.fieldKey]: val };
            }
          } else if (ph.targetType === "rss" && feeds[ph.targetIndex]) {
            const target = feeds[ph.targetIndex];
            if (ph.fieldGroup === "headers") {
              target.headers = { ...(target.headers || {}), [ph.fieldKey]: val };
            }
          }
        }
        const chosenUpstreams = upstreams.filter((_, idx) => modal.selectedKeys.has(`mcp:${idx}`));
        const chosenApis = apis.filter((_, idx) => modal.selectedKeys.has(`api:${idx}`));
        const chosenFeeds = feeds.filter((_, idx) => modal.selectedKeys.has(`rss:${idx}`));
        const res = await invoke("smart-import/commit", {
          upstreams: chosenUpstreams,
          apis: chosenApis,
          feeds: chosenFeeds,
          categoryId: modal.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.importedCount", { count: res.count }));
      } catch (err) {
        modal.error = err instanceof Error ? err.message : String(err);
      } finally {
        if (state.modal === modal) modal.busy = false;
        render();
      }
    },

    // ---------- OAuth 2.1 Real-Time Browser Authorization ----------
    openOAuthModal: (upstream) => {
      stopOAuthPolling();
      state.modal = {
        type: "oauth",
        upstream,
        step: "starting",
        busy: true,
        error: null,
        sessionId: null,
        authorizeUrl: "",
        redirectUri: "",
        clientId: "",
        clientSecret: "",
        scope: "",
        callbackPort: 0,
      };
      render();
      void actions.startOAuthFlow();
    },

    startOAuthFlow: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "oauth") return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("oauth/start", {
          upstreamId: modal.upstream.id,
          clientId: modal.clientId || "",
          clientSecret: modal.clientSecret || "",
          scope: modal.scope || "",
          callbackPort: modal.callbackPort || 0,
        });
        if (!isSafeOAuthUrl(res.authorizeUrl)) {
          modal.error = "Blocked unsafe OAuth authorizeUrl protocol";
          modal.step = "manual-client";
          modal.busy = false;
          render();
          return;
        }
        modal.sessionId = res.sessionId;
        modal.authorizeUrl = res.authorizeUrl;
        modal.redirectUri = res.redirectUri;
        modal.step = "waiting";
        modal.busy = false;
        render();

        // Try opening browser window immediately (users also have a direct anchor button fallback)
        try {
          if (isSafeOAuthUrl(res.authorizeUrl)) {
            window.open(res.authorizeUrl, "_blank", "noopener,noreferrer");
          }
        } catch {
          // Handled via clickable button in modal
        }

        stopOAuthPolling();
        let oauthConsecutiveErrors = 0;
        const scheduleOAuthPoll = () => {
          stopOAuthPolling();
          state.oauthPollTimer = setTimeout(() => {
            void pollOAuthOnce();
          }, 1200);
        };
        const pollOAuthOnce = async () => {
          if (!state.modal || state.modal.type !== "oauth" || state.modal.sessionId !== res.sessionId) {
            stopOAuthPolling();
            return;
          }
          try {
            const st = await invoke("oauth/status", { sessionId: res.sessionId });
            oauthConsecutiveErrors = 0;
            if (!state.modal || state.modal.type !== "oauth" || state.modal.sessionId !== res.sessionId) {
              stopOAuthPolling();
              return;
            }
            if (st.state === "authorized") {
              stopOAuthPolling();
              const uid = modal.upstream.id;
              state.modal = null;
              toast(t("toast.oauthAuthorized"));
              await refresh();
              void actions.probeUpstream(uid);
            } else if (st.state === "error" || st.state === "expired" || st.found === false) {
              stopOAuthPolling();
              modal.error = st.error || "Authorization failed";
              modal.step = "manual-client";
              render();
            } else {
              scheduleOAuthPoll();
            }
          } catch (err) {
            oauthConsecutiveErrors += 1;
            if (oauthConsecutiveErrors >= 3) {
              stopOAuthPolling();
              modal.error = err instanceof Error ? err.message : String(err);
              modal.step = "manual-client";
              render();
              return;
            }
            scheduleOAuthPoll();
          }
        };
        scheduleOAuthPoll();
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
        if (err?.code === "DCR_UNSUPPORTED") {
          modal.step = "manual-client";
          modal.callbackPort = err?.meta?.suggestedCallbackPort || 43980;
        } else {
          modal.step = "manual-client";
        }
        render();
      }
    },

    refreshOAuth: async (upstreamId) => {
      try {
        const res = await invoke("oauth/refresh", { upstreamId });
        applyOverview(res.overview);
        toast(t("toast.oauthRefreshed"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    logoutOAuth: async (upstreamId) => {
      try {
        const res = await invoke("oauth/logout", { upstreamId });
        applyOverview(res.overview);
        toast(t("toast.oauthLoggedOut"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    openApiModal: (apiDef) => {
      const defaultCat =
        state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : null;
      state.modal = {
        type: "api",
        mode: "form",
        curlText: "",
        openApiText: "",
        openApiBaseUrl: "",
        error: null,
        busy: false,
        draft: {
          id: apiDef?.id || "",
          name: apiDef?.name || "",
          description: apiDef?.description || "",
          categoryId: apiDef ? apiDef.categoryId || null : defaultCat,
          method: apiDef?.method || "GET",
          url: apiDef?.url || "",
          auth: { type: "none", ...(apiDef?.auth || {}) },
          headersText: formatKeyValueLines(apiDef?.headers, ":"),
          queryParamsText: Array.isArray(apiDef?.queryParams) ? apiDef.queryParams.join(", ") : "",
          bodyTemplate: apiDef?.bodyTemplate || "",
          inputSchemaText: JSON.stringify(
            apiDef?.inputSchema || { type: "object", properties: {} },
            null,
            2,
          ),
          timeoutMs: apiDef?.timeoutMs || 25_000,
          enabled: apiDef?.enabled !== false,
        },
      };
      render();
    },

    openCliModal: (cli, enable = false) => {
      const selected = ["all", "uncategorized"].includes(state.selectedCategory) ? null : state.selectedCategory;
      state.modal = {
        type: "cli",
        draft: {
          id: cli?.id || "",
          name: cli?.name || "",
          categoryId: cli ? cli.categoryId : selected,
          description: cli?.description || "",
          command: cli?.command || "",
          argsText: cli?.args?.length ? JSON.stringify(cli.args, null, 2) : "",
          cwd: cli?.cwd || "",
          envText: formatKeyValueLines(cli?.env),
          timeoutMs: cli?.timeoutMs || 20_000,
          enabled: enable || cli?.enabled === true,
        },
      };
      render();
    },

    submitCustomTool: async (payload) => {
      const modal = state.modal;
      if (!modal || modal.busy) return;
      modal.busy = true;
      render();
      try {
        const res = await invoke(modal.type === "cli" ? "clis/save" : "apis/save", payload);
        applyOverview(res.overview);
        if (state.modal === modal) state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    submitOpenApiImport: async () => {
      const modal = state.modal;
      if (!modal) return;
      modal.busy = true;
      render();
      try {
        const res = await invoke("apis/import-openapi", {
          jsonText: modal.openApiText || "",
          baseUrl: modal.openApiBaseUrl || "",
          categoryId: modal.draft.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.importedCount", { count: res.count }));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    toggleCustomTool: async (kind, resource) => {
      if (kind === "cli" && !resource.enabled) return actions.openCliModal(resource, true);
      try {
        const res = await invoke(`${kind}s/toggle`, { id: resource.id, enabled: resource.enabled === false });
        applyOverview(res.overview);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    confirmDeleteCustomTool: (kind, resource) => {
      state.modal = {
        type: "confirm",
        title: t("action.delete"),
        message: t(kind === "cli" ? "catalog.confirmDeleteCli" : "catalog.confirmDeleteApi", { name: resource.name }),
        onConfirm: async () => {
          try {
            const res = await invoke(`${kind}s/delete`, { id: resource.id });
            applyOverview(res.overview);
            toast(t("toast.deleted"));
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
          }
          render();
        },
      };
      render();
    },

    // ---------- RSS / Atom / JSON Feed Sources CRUD ----------
    openFeedModal: (feed, initialMode = "presets") => {
      const defaultCat =
        state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : null;
      state.modal = {
        type: "feed",
        mode: feed ? "form" : initialMode,
        presetQuery: "",
        presetComposing: false,
        opmlText: "",
        error: null,
        busy: false,
        draft: {
          id: feed?.id || "",
          name: feed?.name || "",
          description: feed?.description || "",
          url: feed?.url || "",
          categoryId: feed ? feed.categoryId || null : defaultCat,
          tagsText: Array.isArray(feed?.tags) ? feed.tags.join(", ") : "",
          headersText: formatKeyValueLines(feed?.headers, ":"),
          userAgent: feed?.userAgent || "",
          cacheTtlSec: feed?.cacheTtlSec ?? 600,
          timeoutMs: feed?.timeoutMs || 15_000,
          redditJsonMode: feed ? Boolean(feed.redditJsonMode) : true,
          enabled: feed?.enabled !== false,
        },
      };
      render();
    },

    applyRssPresetToForm: (modal, preset) => {
      if (!modal || !preset) return;
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const desc =
        typeof preset.description === "string"
          ? preset.description
          : isZh
            ? preset.description?.["zh-CN"] || preset.description?.en || ""
            : preset.description?.en || preset.description?.["zh-CN"] || "";
      modal.draft.name = preset.name || preset.id || "RSS Feed";
      modal.draft.url = preset.url || "";
      modal.draft.description = desc;
      modal.draft.tagsText = Array.isArray(preset.tags) ? preset.tags.join(", ") : "";
      modal.draft.redditJsonMode = Boolean(preset.redditJsonMode);
      modal.mode = "form";
      modal.error = null;
      toast(t("toast.presetPrefilled", { name: preset.name || preset.id }));
      render();
    },

    quickAddRssPreset: async (modal, preset) => {
      if (!modal || !preset || modal.busy) return;
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const desc =
        typeof preset.description === "string"
          ? preset.description
          : isZh
            ? preset.description?.["zh-CN"] || preset.description?.en || ""
            : preset.description?.en || preset.description?.["zh-CN"] || "";
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("feeds/save", {
          name: preset.name || preset.id || "RSS Feed",
          description: desc,
          url: preset.url || "",
          categoryId: modal.draft?.categoryId || null,
          tags: Array.isArray(preset.tags) ? preset.tags : [],
          redditJsonMode: Boolean(preset.redditJsonMode),
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    submitFeedModal: async (payload) => {
      const modal = state.modal;
      if (!modal) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("feeds/save", payload);
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    submitOpmlImport: async () => {
      const modal = state.modal;
      if (!modal) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("feeds/import-opml", {
          opmlText: modal.opmlText || "",
          categoryId: modal.draft?.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(
          res.skipped > 0
            ? t("toast.opmlImportSkipped", { count: res.count, skipped: res.skipped })
            : t("toast.importedCount", { count: res.count }),
        );
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    exportFeedsOpml: async () => {
      try {
        const res = await invoke("feeds/export-opml");
        await copyToClipboard(res.opmlText || "");
        if (state.modal?.type === "feed" && state.modal.mode === "opml") {
          state.modal.opmlText = res.opmlText || "";
        }
        toast(t("toast.opmlExported", { count: res.count || 0 }));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    toggleFeed: async (id) => {
      try {
        const res = await invoke("feeds/toggle", { id });
        applyOverview(res.overview);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    confirmDeleteFeed: (feed) => {
      state.modal = {
        type: "confirm",
        title: t("action.delete"),
        message: t("catalog.confirmDeleteFeed", { name: feed.name }),
        onConfirm: async () => {
          try {
            const res = await invoke("feeds/delete", { id: feed.id });
            delete state.feedProbeSamples[feed.id];
            applyOverview(res.overview);
            toast(t("toast.deleted"));
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
          }
          render();
        },
      };
      render();
    },

    probeFeed: async (id) => {
      state.probingFeedIds.add(id);
      render();
      try {
        const res = await invoke("feeds/probe", { id });
        applyOverview(res.overview);
        if (res.probe) {
          state.feedProbeSamples[id] = res.probe;
        }
        toast(
          t("toast.feedProbed", {
            format: String(res.probe?.format || "RSS").toUpperCase(),
            count: res.probe?.itemCount ?? 0,
          }),
        );
      } catch (err) {
        await refresh();
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.probingFeedIds.delete(id);
        render();
      }
    },

    openFeedDrawer: (feed) => {
      if (!feed) return;
      state.modal = {
        type: "feed-drawer",
        feedId: feed.id,
      };
      render();
    },

    openPlaygroundForRssFeed: (feed) => {
      const fetchTool = (state.overview?.tools || []).find((item) => item.toolId === "rss:builtin:fetch_feeds");
      state.tab = "playground";
      state.playgroundToolId = fetchTool ? fetchTool.toolId : "rss:builtin:fetch_feeds";
      state.playgroundArgsText = JSON.stringify(
        {
          feedIds: [feed.id],
          limitPerFeed: 5,
          maxItems: 10,
        },
        null,
        2,
      );
      state.playgroundResult = null;
      state.modal = null;
      render();
    },

    // ---------- Skills Aggregated Marketplace & Managed Skills ----------
    openSkillsTab: () => {
      state.tab = "skills";
      if (
        !state.skillsMarketInstallCategoryId &&
        state.selectedCategory !== "all" &&
        state.selectedCategory !== "uncategorized"
      ) {
        state.skillsMarketInstallCategoryId = state.selectedCategory;
      }
      render();
      if (!state.skillsMarketResult && !state.skillsMarketLoading) {
        void actions.searchSkillsMarket({ immediate: true });
      }
    },

    searchSkillsMarket: ({ immediate = false, force = false } = {}) => {
      stopSkillsMarketTimer();
      const seq = ++state.skillsMarketSeq;
      const run = async () => {
        state.skillsMarketLoading = true;
        render();
        try {
          const res = await invoke("skills/market-search", {
            query: state.skillsMarketQuery || "",
            sourceId: state.skillsMarketSourceId || "all",
            locale: state.locale,
            includeRemote: true,
            force: Boolean(force),
          });
          if (seq !== state.skillsMarketSeq) return;
          state.skillsMarketResult = {
            query: res.query || "",
            smartMatch: res.smartMatch || null,
            total: res.total || 0,
            items: Array.isArray(res.items) ? res.items : [],
            sources: Array.isArray(res.sources) ? res.sources : [],
          };
        } catch (err) {
          if (seq !== state.skillsMarketSeq) return;
          toast(err instanceof Error ? err.message : String(err), true);
        } finally {
          if (seq === state.skillsMarketSeq) {
            state.skillsMarketLoading = false;
            render();
          }
        }
      };
      if (immediate) {
        void run();
      } else {
        state.skillsMarketTimer = setTimeout(() => {
          state.skillsMarketTimer = null;
          void run();
        }, 300);
      }
    },

    openSkillPreviewModal: async ({ item = null, rawInput = "" } = {}) => {
      const defaultCat =
        state.skillsMarketInstallCategoryId ||
        (state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : "");
      const modal = {
        type: "skill-preview",
        item,
        rawInput,
        categoryId: defaultCat,
        loading: true,
        busy: false,
        error: null,
        preview: null,
      };
      state.modal = modal;
      render();
      try {
        const res = await invoke("skills/market-preview", { item, rawInput });
        if (state.modal !== modal) return;
        modal.preview = res.preview || null;
      } catch (err) {
        if (state.modal !== modal) return;
        modal.error = err instanceof Error ? err.message : String(err);
      } finally {
        if (state.modal === modal) {
          modal.loading = false;
          render();
        }
      }
    },

    confirmInstallFromPreview: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-preview" || modal.busy) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/market-install", {
          item: modal.item || undefined,
          rawInput: modal.rawInput || undefined,
          categoryId: modal.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(
          t("skills.toastInstalled", {
            name: res.skill?.name || modal.preview?.name || "",
            files: res.skill?.fileCount || 0,
          }),
        );
      } catch (err) {
        if (state.modal === modal) {
          modal.busy = false;
          modal.error = err instanceof Error ? err.message : String(err);
        }
      }
      render();
    },

    installMarketSkill: async ({ item = null, rawInput = "", categoryId, marketKey = "" } = {}) => {
      const key = marketKey || item?.marketId || rawInput || "skill";
      if (state.installingMarketIds.has(key)) return;
      state.installingMarketIds.add(key);
      render();
      try {
        const effectiveCat =
          categoryId !== undefined
            ? categoryId || null
            : state.skillsMarketInstallCategoryId ||
              (state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
                ? state.selectedCategory
                : null);
        const res = await invoke("skills/market-install", {
          item: item || undefined,
          rawInput: rawInput || undefined,
          categoryId: effectiveCat,
        });
        applyOverview(res.overview);
        toast(
          t("skills.toastInstalled", {
            name: res.skill?.name || item?.name || "",
            files: res.skill?.fileCount || 0,
          }),
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.installingMarketIds.delete(key);
        render();
      }
    },

    openSkillEditModal: async (skill = null) => {
      const defaultCat =
        state.skillsMarketInstallCategoryId ||
        (state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : null);
      const modal = {
        type: "skill-edit",
        loading: Boolean(skill?.id),
        busy: false,
        error: null,
        draft: {
          id: skill?.id || "",
          name: skill?.name || "",
          slug: skill?.slug || "",
          slugTouched: Boolean(skill?.slug),
          categoryId: skill ? skill.categoryId || null : defaultCat,
          description: skill?.description || "",
          tagsText: Array.isArray(skill?.tags) ? skill.tags.join(", ") : "",
          triggersText: Array.isArray(skill?.triggers) ? skill.triggers.join(", ") : "",
          version: skill?.version || "1.0.0",
          author: skill?.author || "",
          content: "",
          enabled: skill?.enabled !== false,
        },
      };
      state.modal = modal;
      render();
      if (skill?.id) {
        try {
          const res = await invoke("skills/detail", { id: skill.id });
          if (state.modal !== modal) return;
          modal.draft.content = res.content || "";
        } catch (err) {
          if (state.modal !== modal) return;
          modal.error = err instanceof Error ? err.message : String(err);
        } finally {
          if (state.modal === modal) {
            modal.loading = false;
            render();
          }
        }
      }
    },

    submitSkillEditModal: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-edit" || modal.busy) return;
      const d = modal.draft;
      if (!d.name.trim()) {
        modal.error = t("error.requiredFields");
        render();
        return;
      }
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/save", {
          id: d.id || undefined,
          name: d.name.trim(),
          slug: d.slug.trim(),
          categoryId: d.categoryId || null,
          description: d.description.trim(),
          tags: d.tagsText,
          triggers: d.triggersText,
          version: d.version.trim(),
          author: d.author.trim(),
          content: d.content,
          enabled: d.enabled !== false,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        if (state.modal === modal) {
          modal.busy = false;
          modal.error = err instanceof Error ? err.message : String(err);
        }
      }
      render();
    },

    openSkillDrawer: async (skill) => {
      if (!skill?.id) return;
      const modal = {
        type: "skill-drawer",
        skillId: skill.id,
        skill,
        promptName: "",
        activeTab: "doc",
        loading: true,
        savingDoc: false,
        loadingFile: false,
        savingFile: false,
        error: null,
        docDraft: "",
        files: [],
        selectedFilePath: "",
        filePathDraft: "",
        fileContentDraft: "",
      };
      state.modal = modal;
      render();
      try {
        const res = await invoke("skills/detail", { id: skill.id });
        if (state.modal !== modal) return;
        modal.skill = res.skill || skill;
        modal.promptName = res.promptName || "";
        modal.docDraft = res.content || "";
        modal.files = Array.isArray(res.files) ? res.files : [];
      } catch (err) {
        if (state.modal !== modal) return;
        modal.error = err instanceof Error ? err.message : String(err);
      } finally {
        if (state.modal === modal) {
          modal.loading = false;
          render();
        }
      }
    },

    saveSkillDrawerDoc: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-drawer" || modal.savingDoc) return;
      const skill = (state.overview?.skills || []).find((s) => s.id === modal.skillId) || modal.skill;
      if (!skill) return;
      modal.savingDoc = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/save", {
          id: skill.id,
          name: skill.name,
          slug: skill.slug,
          categoryId: skill.categoryId || null,
          description: skill.description || "",
          tags: skill.tags || [],
          triggers: skill.triggers || [],
          version: skill.version || "",
          author: skill.author || "",
          content: modal.docDraft || "",
          enabled: skill.enabled !== false,
        });
        applyOverview(res.overview);
        modal.skill = res.skill || skill;
        toast(t("toast.saved"));
      } catch (err) {
        modal.error = err instanceof Error ? err.message : String(err);
      } finally {
        if (state.modal === modal) {
          modal.savingDoc = false;
          render();
        }
      }
    },

    selectSkillDrawerFile: async (relPath) => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-drawer") return;
      modal.selectedFilePath = relPath;
      modal.filePathDraft = relPath;
      modal.loadingFile = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/read-file", { id: modal.skillId, path: relPath });
        if (state.modal !== modal) return;
        modal.fileContentDraft = res.content || "";
      } catch (err) {
        if (state.modal !== modal) return;
        modal.error = err instanceof Error ? err.message : String(err);
      } finally {
        if (state.modal === modal) {
          modal.loadingFile = false;
          render();
        }
      }
    },

    saveSkillDrawerFile: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-drawer" || modal.savingFile) return;
      const relPath = String(modal.filePathDraft || "").trim();
      if (!relPath) {
        modal.error = t("error.requiredFields");
        render();
        return;
      }
      modal.savingFile = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/save-file", {
          id: modal.skillId,
          path: relPath,
          content: modal.fileContentDraft || "",
        });
        applyOverview(res.overview);
        if (state.modal === modal) {
          modal.files = Array.isArray(res.files) ? res.files : [];
          modal.selectedFilePath = relPath;
        }
        toast(t("skills.toastFileSaved", { path: relPath }));
      } catch (err) {
        if (state.modal === modal) {
          modal.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (state.modal === modal) {
          modal.savingFile = false;
          render();
        }
      }
    },

    deleteSkillDrawerFile: async (relPath) => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-drawer" || !relPath) return;
      modal.error = null;
      try {
        const res = await invoke("skills/delete-file", { id: modal.skillId, path: relPath });
        applyOverview(res.overview);
        if (state.modal === modal) {
          modal.files = Array.isArray(res.files) ? res.files : [];
          if (modal.selectedFilePath === relPath) {
            modal.selectedFilePath = "";
            modal.filePathDraft = "";
            modal.fileContentDraft = "";
          }
        }
        toast(t("skills.toastFileDeleted", { path: relPath }));
      } catch (err) {
        if (state.modal === modal) {
          modal.error = err instanceof Error ? err.message : String(err);
        }
      }
      render();
    },

    toggleSkill: async (id) => {
      try {
        const res = await invoke("skills/toggle", { id });
        applyOverview(res.overview);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    confirmDeleteSkill: (skill) => {
      state.modal = {
        type: "confirm",
        title: t("action.delete"),
        message: t("catalog.confirmDeleteSkill", { name: skill.name }),
        onConfirm: async () => {
          try {
            const res = await invoke("skills/delete", { id: skill.id });
            applyOverview(res.overview);
            toast(t("toast.deleted"));
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), true);
          }
          render();
        },
      };
      render();
    },

    syncSkill: async (id) => {
      if (state.syncingSkillIds.has(id)) return;
      state.syncingSkillIds.add(id);
      render();
      try {
        const res = await invoke("skills/sync", { id });
        applyOverview(res.overview);
        toast(t("skills.toastSynced", { name: res.skill?.name || "" }));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.syncingSkillIds.delete(id);
        render();
      }
    },

    openSkillLocalScanModal: () => {
      const scan = state.overview?.localSkillScan || { candidates: [] };
      const candidates = Array.isArray(scan.candidates) ? scan.candidates : [];
      const defaultCat =
        state.skillsMarketInstallCategoryId ||
        (state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
          ? state.selectedCategory
          : "");
      state.modal = {
        type: "skill-local-scan",
        scan,
        selected: new Set(candidates.filter((c) => !c.alreadyInGateway).map((c) => c.candidateKey)),
        categoryId: defaultCat,
        busy: false,
        error: null,
      };
      render();
    },

    refreshLocalSkillsScan: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-local-scan" || modal.busy) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/scan-local");
        if (state.overview && res.scan) {
          state.overview.localSkillScan = res.scan;
        }
        if (state.modal === modal && res.scan) {
          modal.scan = res.scan;
          modal.selected = new Set(
            (res.scan.candidates || []).filter((c) => !c.alreadyInGateway).map((c) => c.candidateKey),
          );
        }
      } catch (err) {
        if (state.modal === modal) {
          modal.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (state.modal === modal) {
          modal.busy = false;
          render();
        }
      }
    },

    submitLocalSkillsImport: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-local-scan" || modal.busy) return;
      const keys = [...(modal.selected || [])];
      if (keys.length === 0) return;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/import-local", {
          candidateKeys: keys,
          categoryId: modal.categoryId || null,
        });
        applyOverview(res.overview);
        state.modal = null;
        toast(
          res.skipped > 0
            ? t("skills.toastLocalImportedSkipped", { count: res.count, skipped: res.skipped })
            : t("skills.toastLocalImported", { count: res.count }),
        );
      } catch (err) {
        if (state.modal === modal) {
          modal.busy = false;
          modal.error = err instanceof Error ? err.message : String(err);
        }
      }
      render();
    },

    openSkillSourcesModal: () => {
      state.modal = {
        type: "skill-sources",
        busy: false,
        error: null,
        draft: {
          name: "",
          type: "github",
          repo: "",
          branch: "main",
          subpath: "",
          url: "",
        },
      };
      render();
    },

    toggleSkillSource: async (id, enabled) => {
      try {
        const res = await invoke("skills/sources-toggle", { id, enabled });
        applyOverview(res.overview);
        if (state.tab === "skills" || state.skillsMarketResult) {
          void actions.searchSkillsMarket({ immediate: true, force: true });
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    deleteSkillSource: async (id) => {
      try {
        const res = await invoke("skills/sources-delete", { id });
        applyOverview(res.overview);
        if (state.skillsMarketSourceId === id) {
          state.skillsMarketSourceId = "all";
        }
        toast(t("toast.deleted"));
        if (state.tab === "skills" || state.skillsMarketResult) {
          void actions.searchSkillsMarket({ immediate: true, force: true });
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    submitSkillSourceModal: async () => {
      const modal = state.modal;
      if (!modal || modal.type !== "skill-sources" || modal.busy) return;
      const d = modal.draft;
      modal.busy = true;
      modal.error = null;
      render();
      try {
        const res = await invoke("skills/sources-save", {
          name: d.name.trim(),
          type: d.type,
          repo: d.repo.trim(),
          branch: d.branch.trim() || "main",
          subpath: d.subpath.trim(),
          url: d.url.trim(),
          enabled: true,
        });
        applyOverview(res.overview);
        modal.draft = { name: "", type: "github", repo: "", branch: "main", subpath: "", url: "" };
        modal.busy = false;
        toast(t("toast.saved"));
        if (state.tab === "skills" || state.skillsMarketResult) {
          void actions.searchSkillsMarket({ immediate: true, force: true });
        }
      } catch (err) {
        modal.busy = false;
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    openPlaygroundForSkill: (skill) => {
      const getTool = (state.overview?.tools || []).find((item) => item.toolId === "skills:builtin:get");
      state.tab = "playground";
      state.playgroundToolId = getTool ? getTool.toolId : "skills:builtin:get";
      state.playgroundArgsText = JSON.stringify({ skill: skill.slug || skill.id }, null, 2);
      state.playgroundResult = null;
      state.modal = null;
      render();
    },

    openToolOverrideModal: (tool) => {
      const ov = state.overview?.toolOverrides?.[tool.toolId] || {};
      state.modal = {
        type: "tool",
        error: null,
        defaultDescription: tool.description || "",
        draft: {
          toolId: tool.toolId,
          originalName: tool.originalName,
          exposedName: tool.exposedName,
          enabled: ov.enabled !== false,
          alias: ov.alias || "",
          description: ov.description || "",
          categoryId: ov.categoryId !== undefined ? ov.categoryId || "" : "__inherit__",
        },
      };
      render();
    },

    submitToolOverrideModal: async () => {
      const modal = state.modal;
      if (!modal) return;
      try {
        const draftDesc = String(modal.draft.description ?? "").trim();
        const defaultDesc = String(modal.defaultDescription ?? "").trim();
        const payload = {
          ...modal.draft,
          description: draftDesc && draftDesc === defaultDesc ? "" : draftDesc,
        };
        const res = await invoke("tools/override", payload);
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    toggleToolEnabled: async (tool) => {
      if (!tool) return;
      try {
        const nextEnabled = tool.overrideEnabled === false;
        const res = await invoke("tools/override", {
          toolId: tool.toolId,
          enabled: nextEnabled,
        });
        applyOverview(res.overview);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    enableAllUpstreamTools: async (upstreamId) => {
      try {
        const res = await invoke("tools/enable-all-for-upstream", { upstreamId });
        applyOverview(res.overview);
        toast(t("toast.saved"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    openCopyModal: (categorySlug = null) => {
      state.modal = {
        type: "copy",
        categorySlug,
        format: state.copyFormat || "claudeCode",
      };
      render();
    },

    openTargetModal: (target) => {
      state.modal = {
        type: "target",
        error: null,
        draft: {
          id: target?.id || "",
          builtin: Boolean(target?.builtin),
          name: target?.name || "",
          path: target?.customPath || target?.path || "",
          format: target?.format || "json-mcp-servers",
          serverName: target?.serverName || state.overview?.gateway?.serverName || "mcp-gateway",
          categorySlug: target?.categorySlug || null,
        },
      };
      render();
    },

    submitTargetModal: async () => {
      const modal = state.modal;
      if (!modal) return;
      try {
        const res = await invoke("targets/save", modal.draft);
        applyOverview(res.overview);
        state.modal = null;
        toast(t("toast.saved"));
      } catch (err) {
        modal.error = err instanceof Error ? err.message : String(err);
      }
      render();
    },

    deleteTarget: async (id) => {
      try {
        const res = await invoke("targets/delete", { id });
        applyOverview(res.overview);
        if (state.selectedTargetId === id) state.selectedTargetId = null;
        toast(t("toast.deleted"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    saveTargetPathInline: async (targetId, nextPath) => {
      try {
        const trimmed = String(nextPath ?? "").trim();
        const res = await invoke("targets/set-path", { targetId, path: trimmed });
        applyOverview(res.overview);
        state.editingTargetPathId = null;
        state.editingTargetPathDraft = "";
        toast(trimmed ? t("toast.saved") : t("toast.pathReset"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    openTargetRawConfig: async (target) => {
      if (!target) return;
      try {
        const res = await invoke("targets/read-raw", { targetId: target.id });
        state.modal = {
          type: "raw-config",
          targetId: res.targetId,
          targetName: res.targetName || target.name,
          path: res.path || target.path,
          format: res.format || target.format,
          exists: Boolean(res.exists),
          truncated: Boolean(res.truncated),
          rawText: res.rawText || "",
        };
        render();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
    },

    syncTarget: async (params) => {
      state.syncingTargetIds.add(params.targetId);
      render();
      try {
        const res = await invoke("targets/sync", params);
        applyOverview(res.overview);
        delete state.targetScopeDrafts[params.targetId];
        delete state.targetServerNameDrafts[params.targetId];
        const found = (res.overview?.targets || []).find((x) => x.id === params.targetId);
        toast(
          params.remove
            ? t("toast.removedFromTarget", { name: found?.name || params.targetId })
            : t("toast.synced", { name: found?.name || params.targetId }),
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.syncingTargetIds.delete(params.targetId);
        render();
      }
    },

    syncProjectDir: async ({ remove = false } = {}) => {
      const projectDir = String(state.projectSyncDir ?? "").trim();
      const formats = Array.isArray(state.projectSyncFormats) ? state.projectSyncFormats.filter(Boolean) : [];
      if (!projectDir || formats.length === 0) {
        toast(t("error.requiredFields"), true);
        return;
      }
      const rawScope = String(state.projectSyncScope ?? "").trim();
      const upstreamId = rawScope.startsWith("u:") ? rawScope.slice(2) : null;
      const categorySlug = rawScope && !rawScope.startsWith("u:") ? rawScope : null;
      state.projectSyncBusy = true;
      render();
      try {
        const res = await invoke("targets/sync-project", {
          projectDir,
          formats,
          serverName: String(state.projectSyncServerName ?? "").trim(),
          categorySlug,
          upstreamId,
          remove: Boolean(remove),
        });
        applyOverview(res.overview);
        const writtenCount = Array.isArray(res.result?.results) ? res.result.results.length : formats.length;
        toast(t(remove ? "toast.projectRemoved" : "toast.projectSynced", { count: writtenCount }));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.projectSyncBusy = false;
        render();
      }
    },

    openBackupPreview: async (backupId) => {
      try {
        const res = await invoke("backups/preview", { backupId });
        state.modal = {
          type: "backup-preview",
          backupId: res.backupId || backupId,
          targetName: res.targetName || "",
          targetPath: res.targetPath || "",
          createdAt: res.createdAt || "",
          bytes: res.bytes || 0,
          truncated: Boolean(res.truncated),
          rawText: res.rawText || "",
        };
        render();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
    },

    confirmRestoreBackup: (backup) => {
      if (!backup?.id) return;
      state.modal = {
        type: "confirm",
        title: t("action.restoreBackup"),
        confirmLabel: t("modal.backupRestoreNow"),
        confirmClass: "mg-btn-primary",
        message: t("modal.confirmRestoreBackup", {
          name: backup.targetName || backup.targetId || "",
          path: backup.targetPath || "",
        }),
        onConfirm: async () => {
          await actions.restoreBackup(backup.id);
        },
      };
      render();
    },

    restoreBackup: async (backupId) => {
      try {
        const res = await invoke("backups/restore", { backupId });
        applyOverview(res.overview);
        toast(t("toast.backupRestored"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    openPlaygroundForTool: (tool) => {
      state.tab = "playground";
      state.playgroundToolId = tool.toolId;
      state.playgroundArgsText = buildSampleArgsFromSchema(tool.inputSchema);
      state.playgroundResult = null;
      render();
    },

    runPlaygroundTool: async () => {
      let args;
      try {
        args = state.playgroundArgsText.trim() ? JSON.parse(state.playgroundArgsText) : {};
      } catch {
        toast(t("error.invalidJson"), true);
        return;
      }
      state.playgroundRunning = true;
      render();
      try {
        const res = await invoke("tools/test", {
          toolId: state.playgroundToolId,
          arguments: args,
        });
        const contentText = Array.isArray(res.result?.content)
          ? res.result.content.map((c) => c.text ?? JSON.stringify(c)).join("\n")
          : JSON.stringify(res.result, null, 2);
        state.playgroundResult = {
          durationMs: res.durationMs,
          output: contentText,
          savedChars: Number(res.savedChars) || 0,
        };
        if (state.overview) {
          if (Array.isArray(res.logs)) state.overview.logs = res.logs;
          if (res.observability) state.overview.observability = res.observability;
        }
      } catch (err) {
        state.playgroundResult = {
          durationMs: 0,
          output: `Error: ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        state.playgroundRunning = false;
        render();
      }
    },

    clearLogs: async () => {
      try {
        const res = await invoke("logs/clear");
        applyOverview(res.overview);
        toast(t("toast.deleted"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    saveGatewaySettings: async () => {
      const d = state.gwDraft;
      if (!d) return;
      try {
        const res = await invoke("gateway/update", {
          host: d.host,
          port: Number(d.port),
          serverName: d.serverName,
          rootMode: d.rootMode,
          authEnabled: d.authEnabled,
          readOnlyMode: Boolean(d.readOnlyMode),
          maxToolOutputChars: Number(d.maxToolOutputChars) || 0,
          stdioIdleTimeoutSec: Number(d.stdioIdleTimeoutSec) || 0,
          followHostProxy: d.followHostProxy !== false,
        });
        applyOverview(res.overview);
        state.gwDraft = null;
        const bindErr = res.overview?.gateway?.status?.error;
        if (bindErr) {
          toast(bindErr, true);
        } else {
          toast(t("toast.saved"));
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    toggleGatewayEnabled: async (enabled) => {
      try {
        const res = await invoke("gateway/update", { enabled });
        applyOverview(res.overview);
        toast(t("toast.saved"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    restartGateway: async () => {
      try {
        const res = await invoke("gateway/update", { restart: true });
        applyOverview(res.overview);
        const bindErr = res.overview?.gateway?.status?.error;
        if (bindErr) {
          toast(bindErr, true);
        } else {
          toast(t("toast.restarted"));
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    switchGatewayPort: async (nextPort) => {
      const port = Number(nextPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return;
      try {
        const res = await invoke("gateway/update", { port, enabled: true, restart: true });
        applyOverview(res.overview);
        state.gwDraft = null;
        const bindErr = res.overview?.gateway?.status?.error;
        if (bindErr) {
          toast(bindErr, true);
        } else {
          toast(t("toast.switchedPort", { port }));
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    openGatewaySettingsTab: () => {
      state.tab = "settings";
      state.gwDraft = null;
      state.storagePathDraft = state.overview?.storage?.customStorageDir || "";
      render();
    },

    rotateToken: async () => {
      try {
        const res = await invoke("gateway/update", { rotateToken: true });
        applyOverview(res.overview);
        toast(t("toast.tokenRotated"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    applyStorageLocation: async (customStorageDir, migrate) => {
      try {
        const res = await invoke("storage/set", { customStorageDir, migrate });
        applyOverview(res.overview);
        state.storagePathDraft = res.storage?.customStorageDir || "";
        state.gwDraft = null;
        toast(t("toast.storageUpdated", { dir: res.storage?.activeStorageDir || "" }));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    exportBundle: async () => {
      try {
        const redactSecrets = state.exportRedactSecrets !== false;
        const res = await invoke("bundle/export", { redactSecrets });
        const json = JSON.stringify(res.bundle, null, 2);
        await copyToClipboard(json);
        state.importBundleText = json;
        toast(redactSecrets ? t("toast.exportedRedacted") : t("toast.exportedRaw"));
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },

    importBundle: async () => {
      try {
        const res = await invoke("bundle/import", { jsonText: state.importBundleText });
        applyOverview(res.overview);
        state.importBundleText = "";
        if (Number(res.redactedCount) > 0) {
          toast(t("toast.importedWithRedacted", { count: res.redactedCount }));
        } else {
          toast(t("toast.saved"));
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), true);
      }
      render();
    },
  };

  function render() {
    // Preserve input/textarea focus, caret, and modal scroll across re-renders (Shadow DOM safe)
    const rootNode = typeof root.getRootNode === "function" ? root.getRootNode() : null;
    const active =
      (rootNode && "activeElement" in rootNode ? rootNode.activeElement : null) ||
      root.activeElement ||
      document.activeElement;
    const preserveKey = active?.dataset?.preserveFocus || null;
    const selStart = preserveKey ? active.selectionStart : null;
    const selEnd = preserveKey ? active.selectionEnd : null;
    const prevModalBody = rootEl.querySelector(".mg-modal-body");
    const prevModalScrollTop = prevModalBody ? prevModalBody.scrollTop : null;

    rootEl.className = `mg-root ${state.colorScheme === "dark" ? "is-dark" : ""}`;
    rootEl.dataset.colorScheme = state.colorScheme === "dark" ? "dark" : "light";
    rootEl.lang = state.locale;

    const children = [];
    const overview = state.overview;
    const gw = overview?.gateway || {};
    const status = gw.status || {};
    const endpointUrl = status.endpointUrl || buildGatewayBaseUrl(gw.host, gw.port);

    // Header
    const isPortConflict =
      Boolean(status.error) && (status.errorCode === "EADDRINUSE" || /\bEADDRINUSE\b/i.test(String(status.error)));
    const activePort = status.port || gw.port || 4399;
    const activeHost = status.host || gw.host || "127.0.0.1";
    const statusClass = status.error ? "is-error" : status.running ? "" : "is-stopped";
    const statusLabel = status.error
      ? isPortConflict
        ? t("status.portConflict", { port: activePort })
        : t("status.error")
      : status.running
        ? t("status.running")
        : t("status.stopped");

    children.push(
      el(
        "header",
        { className: "mg-header" },
        el(
          "div",
          { className: "mg-brand" },
          el("div", { className: "mg-brand-icon" }, svgIcon("hub", 20)),
          el(
            "div",
            { className: "mg-brand-text" },
            el("h1", {}, t("app.title")),
            el(
              "div",
              { className: "mg-brand-meta" },
              el(
                status.error ? "button" : "span",
                {
                  ...(status.error
                    ? {
                        type: "button",
                        title: status.error,
                        onClick: () => actions.openGatewaySettingsTab(),
                      }
                    : {}),
                  className: `mg-status-pill ${statusClass} ${status.error ? "is-clickable" : ""}`.trim(),
                },
                el("span", { className: "mg-status-dot" }),
                statusLabel,
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "mg-endpoint-chip",
                  title: t("action.copy"),
                  onClick: async () => {
                    await copyToClipboard(endpointUrl);
                    toast(t("action.copied"));
                  },
                },
                endpointUrl,
                svgIcon("copy", 12),
              ),
              overview
                ? el(
                    "span",
                    { className: "mg-meta-stat" },
                    t("status.toolsCount", {
                      enabled: overview.enabledToolCount || 0,
                      total: overview.totalToolCount || 0,
                    }),
                  )
                : null,
              overview?.tokenBudget?.totalSavedTokens > 0
                ? el(
                    "span",
                    { className: "mg-badge mg-badge-ok" },
                    t("status.tokenSavedBadge", { tokens: overview.tokenBudget.totalSavedTokens }),
                  )
                : null,
              gw.readOnlyMode
                ? el(
                    "span",
                    { className: "mg-badge mg-badge-warn" },
                    svgIcon("shield", 11),
                    t("status.readOnlyBadge"),
                  )
                : null,
            ),
          ),
        ),
        el(
          "div",
          { className: "mg-header-actions" },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-accent-soft",
              onClick: () => actions.openSmartImportModal(),
            },
            svgIcon("sparkles", 13),
            t("action.smartImport"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn",
              onClick: () => actions.openMcpModal(null),
            },
            svgIcon("plus", 13),
            t("action.addMcp"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn",
              onClick: () => actions.openApiModal(null),
            },
            svgIcon("globe", 13),
            t("action.addApi"),
          ),
          el(
            "button",
            { type: "button", className: "mg-btn", onClick: () => actions.openCliModal(null) },
            svgIcon("terminal", 13),
            t("action.addCli"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn",
              onClick: () => actions.openFeedModal(null, "presets"),
            },
            svgIcon("rss", 13),
            t("action.addRss"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-primary",
              onClick: () => actions.openCopyModal(null),
            },
            svgIcon("copy", 13),
            t("action.copyGateway"),
          ),
        ),
      ),
    );

    // Gateway Startup Error / Port Conflict Banner (visible across all tabs)
    if (status.error) {
      const suggestedPort =
        isPortConflict && Number.isInteger(status.suggestedPort) && status.suggestedPort > 0
          ? status.suggestedPort
          : null;
      children.push(
        el(
          "section",
          { className: "mg-gateway-alert", role: "alert" },
          el(
            "div",
            { className: "mg-gateway-alert-main" },
            el("div", { className: "mg-gateway-alert-icon" }, svgIcon("alertTriangle", 16)),
            el(
              "div",
              { className: "mg-gateway-alert-body" },
              el(
                "strong",
                { className: "mg-gateway-alert-title" },
                isPortConflict
                  ? t("banner.portConflictTitle", { port: activePort })
                  : t("banner.gatewayErrorTitle"),
              ),
              el(
                "p",
                { className: "mg-gateway-alert-desc" },
                isPortConflict
                  ? t("banner.portConflictDesc", { host: activeHost, port: activePort })
                  : t("banner.gatewayErrorDesc"),
              ),
              el("code", { className: "mg-gateway-alert-code mg-mono" }, status.error),
            ),
          ),
          el(
            "div",
            { className: "mg-gateway-alert-actions" },
            suggestedPort
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-primary",
                    onClick: () => actions.switchGatewayPort(suggestedPort),
                  },
                  t("action.switchToPort", { port: suggestedPort }),
                )
              : null,
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                onClick: () => actions.restartGateway(),
              },
              svgIcon("refresh", 12),
              t("action.retryStart"),
            ),
            state.tab !== "settings"
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => actions.openGatewaySettingsTab(),
                  },
                  svgIcon("sliders", 12),
                  t("action.openGatewaySettings"),
                )
              : null,
          ),
        ),
      );
    }

    // Segmented Navigation
    const resourceCount = overview
      ? (overview.upstreams?.length || 0) +
        (overview.apis?.length || 0) +
        (overview.clis?.length || 0) +
        (overview.feeds?.length || 0) +
        (overview.skills?.length || 0)
      : 0;
    const skillsCount = overview?.skills?.length || 0;
    const syncedTargetsCount = (overview?.targets || []).filter((tg) => tg.synced).length;
    const logsCount = overview?.logs?.length || 0;
    const navItems = [
      { key: "catalog", label: t("nav.catalog"), icon: "folder", badge: resourceCount },
      { key: "skills", label: t("nav.skills"), icon: "book", badge: skillsCount },
      { key: "targets", label: t("nav.targets"), icon: "share", badge: syncedTargetsCount },
      { key: "playground", label: t("nav.playground"), icon: "terminal", badge: logsCount },
      { key: "settings", label: t("nav.settings"), icon: "sliders", badge: 0 },
    ];
    children.push(
      el(
        "div",
        { className: "mg-nav-row" },
        el(
          "nav",
          { className: "mg-nav", "aria-label": t("app.title") },
          navItems.map((item) =>
            el(
              "button",
              {
                type: "button",
                className: `mg-nav-btn ${state.tab === item.key ? "is-active" : ""}`,
                onClick: () => {
                  if (item.key === "skills") {
                    actions.openSkillsTab();
                    return;
                  }
                  state.tab = item.key;
                  if (item.key === "settings") {
                    state.gwDraft = null;
                    state.storagePathDraft = state.overview?.storage?.customStorageDir || "";
                  }
                  render();
                },
              },
              svgIcon(item.icon, 13),
              item.label,
              item.badge > 0 ? el("span", { className: "mg-nav-count" }, String(item.badge)) : null,
            ),
          ),
        ),
      ),
    );

    if (state.loading) {
      children.push(el("div", { className: "mg-panel" }, t("status.loading")));
    } else if (state.loadError) {
      children.push(el("div", { className: "mg-error-box" }, state.loadError));
    } else if (overview) {
      if (state.tab === "catalog") {
        children.push(renderCatalogTab({ state, t, actions }));
      } else if (state.tab === "skills") {
        children.push(renderSkillsTab({ state, t, actions }));
      } else if (state.tab === "targets") {
        children.push(renderTargetsTab({ state, t, actions }));
      } else if (state.tab === "playground") {
        children.push(renderPlaygroundTab({ state, t, actions }));
      } else if (state.tab === "settings") {
        children.push(renderSettingsTab({ state, t, actions }));
      }
    }

    const shellNode = el("div", { className: "mg-shell" }, ...children);
    const topNodes = [shellNode];

    const modalNode = renderModal({ state, t, actions });
    if (modalNode) topNodes.push(modalNode);

    if (state.toasts.length > 0) {
      topNodes.push(
        el(
          "div",
          { className: "mg-toast-stack" },
          state.toasts.map((item) =>
            el("div", { className: `mg-toast ${item.isError ? "is-error" : ""}` }, item.message),
          ),
        ),
      );
    }

    rootEl.replaceChildren(...topNodes);

    if (prevModalScrollTop !== null) {
      const nextModalBody = rootEl.querySelector(".mg-modal-body");
      if (nextModalBody) nextModalBody.scrollTop = prevModalScrollTop;
    }

    if (preserveKey) {
      const target = [...rootEl.querySelectorAll("[data-preserve-focus]")].find(
        (node) => node.dataset.preserveFocus === preserveKey,
      );
      if (target && typeof target.focus === "function") {
        target.focus();
        if (selStart !== null && selEnd !== null && typeof target.setSelectionRange === "function") {
          target.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }

  // Keyboard shortcuts: Escape closes modal; `/` focuses search, `N` adds MCP, `R` refreshes
  const isPanelVisible = () => {
    if (!rootEl.isConnected) return false;
    if (typeof rootEl.getClientRects === "function" && rootEl.getClientRects().length === 0) return false;
    const win = rootEl.ownerDocument?.defaultView || window;
    if (win?.getComputedStyle && win.getComputedStyle(rootEl).visibility === "hidden") return false;
    return true;
  };

  const onKeyDown = (e) => {
    if (e.isComposing || !isPanelVisible()) return;
    if (e.key === "Escape" && state.modal) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      actions.closeModal();
      return;
    }
    if (state.modal || e.metaKey || e.ctrlKey || e.altKey) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    const topTarget = path[0] || e.target;
    const tag = String(topTarget?.tagName || "").toUpperCase();
    const role = typeof topTarget?.getAttribute === "function" ? topTarget.getAttribute("role") : "";
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      topTarget?.isContentEditable ||
      role === "textbox" ||
      role === "combobox"
    ) {
      return;
    }
    // When mounted inside CodexHost Web sidebar, never hijack shortcuts from external host controls
    if (api.hostTarget === "web") {
      const insidePlugin = path.includes(rootEl);
      const isNeutralBody = topTarget === document.body || topTarget === document.documentElement || !topTarget;
      if (!insidePlugin && !isNeutralBody) return;
    }
    if (e.key === "/") {
      e.preventDefault();
      if (state.tab === "skills") {
        const marketSearchEl = rootEl.querySelector('[data-preserve-focus="skills-market-search"]');
        if (marketSearchEl && typeof marketSearchEl.focus === "function") marketSearchEl.focus();
        return;
      }
      if (state.tab !== "catalog") {
        state.tab = "catalog";
        render();
      }
      const searchEl = rootEl.querySelector('[data-preserve-focus="catalog-search"]');
      if (searchEl && typeof searchEl.focus === "function") searchEl.focus();
    } else if (e.key === "n" || e.key === "N") {
      e.preventDefault();
      actions.openMcpModal(null, "search");
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      void refresh();
    }
  };
  window.addEventListener("keydown", onKeyDown, { capture: true, signal: api.signal });

  const offLocale = api.onLocaleChange?.((next) => {
    state.locale = next || "zh-CN";
    translate = createTranslator(state.locale);
    render();
  });
  const offTheme = api.onColorSchemeChange?.((next) => {
    state.colorScheme = next || "light";
    render();
  });

  render();
  await refresh();

  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    stopOAuthPolling();
    stopSmartSessionPolling();
    stopRegistrySearchTimer();
    stopSkillsMarketTimer();
    offLocale?.();
    offTheme?.();
    root.replaceChildren();
  };
}
