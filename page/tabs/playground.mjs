/**
 * Tab 3: Tool Playground & Gateway Call Audit Logs.
 */

import { buildSampleArgsFromSchema, el, formatShortTime, svgIcon } from "../dom.mjs";

export function renderPlaygroundTab({ state, t, actions }) {
  const overview = state.overview;
  const tools = (overview.tools || []).filter((tool) => tool.sourceType !== "cli" || tool.enabled);
  const logs = overview.logs || [];
  const obs = overview.observability || {
    totalCalls: logs.length,
    okCalls: logs.filter((l) => l.ok).length,
    errorCalls: logs.filter((l) => !l.ok).length,
    successRate: logs.length > 0 ? Math.round((logs.filter((l) => l.ok).length / logs.length) * 1000) / 10 : 100,
    avgDurationMs: logs.length > 0 ? Math.round(logs.reduce((s, l) => s + (Number(l.durationMs) || 0), 0) / logs.length) : 0,
    savedChars: logs.reduce((s, l) => s + (Number(l.savedChars) || 0), 0),
    estimatedSavedTokens: Math.round(logs.reduce((s, l) => s + (Number(l.savedChars) || 0), 0) / 4),
    activeStdioConnections: 0,
  };

  const metricsGrid = el(
    "section",
    { className: "mg-metrics-grid" },
    el(
      "div",
      { className: "mg-metric-card" },
      el("span", { className: "mg-metric-label" }, t("playground.metricTotalCalls")),
      el("strong", { className: "mg-metric-value mg-mono" }, String(obs.totalCalls || 0)),
      el(
        "span",
        { className: "mg-metric-sub" },
        t("playground.metricCallsSub", { ok: obs.okCalls || 0, err: obs.errorCalls || 0 }),
      ),
    ),
    el(
      "div",
      { className: "mg-metric-card" },
      el("span", { className: "mg-metric-label" }, t("playground.metricSuccessRate")),
      el("strong", { className: "mg-metric-value mg-mono" }, `${obs.successRate ?? 100}%`),
      el("span", { className: "mg-metric-sub" }, obs.errorCalls > 0 ? `${obs.errorCalls} ERR` : "OK"),
    ),
    el(
      "div",
      { className: "mg-metric-card" },
      el("span", { className: "mg-metric-label" }, t("playground.metricAvgLatency")),
      el("strong", { className: "mg-metric-value mg-mono" }, `${obs.avgDurationMs ?? 0}ms`),
      el("span", { className: "mg-metric-sub" }, overview.gateway?.rootMode || "progressive"),
    ),
    el(
      "div",
      { className: "mg-metric-card" },
      el("span", { className: "mg-metric-label" }, t("playground.metricSavedOutput")),
      el("strong", { className: "mg-metric-value mg-mono" }, `${obs.savedChars || 0}`),
      el(
        "span",
        { className: "mg-metric-sub" },
        t("playground.metricSavedSub", {
          tokens: obs.estimatedSavedTokens || 0,
          stdio: obs.activeStdioConnections || 0,
        }),
      ),
    ),
  );

  if (tools.length === 0) {
    state.playgroundToolId = "";
  } else if (!state.playgroundToolId || !tools.some((item) => item.toolId === state.playgroundToolId)) {
    state.playgroundToolId = tools[0].toolId;
    state.playgroundArgsText = buildSampleArgsFromSchema(tools[0].inputSchema);
    state.playgroundResult = null;
  }
  const selectedTool = tools.find((item) => item.toolId === state.playgroundToolId) || null;

  const toolSelect = el(
    "select",
    {
      className: "mg-select mg-select-full",
      value: state.playgroundToolId || "",
      onChange: (e) => {
        state.playgroundToolId = e.target.value;
        const found = tools.find((item) => item.toolId === e.target.value);
        state.playgroundArgsText = found ? buildSampleArgsFromSchema(found.inputSchema) : "{}";
        state.playgroundResult = null;
        actions.rerender();
      },
    },
    tools.length === 0
      ? [el("option", { value: "" }, t("catalog.emptyTitle"))]
      : tools.map((item) =>
          el(
            "option",
            { value: item.toolId, selected: item.toolId === state.playgroundToolId },
            `[${item.sourceType.toUpperCase()} · ${item.categorySlug}] ${item.exposedName} (${item.sourceName})`,
          ),
        ),
  );

  const playgroundPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el("h3", { className: "mg-panel-title" }, t("playground.title")),
    el("div", { className: "mg-field" }, el("label", {}, t("playground.selectTool")), toolSelect),
    selectedTool
      ? el("div", { className: "mg-hint" }, selectedTool.description)
      : null,
    el(
      "div",
      { className: "mg-field" },
      el("label", {}, t("playground.argsLabel")),
      el("textarea", {
        className: "mg-textarea",
        style: { minHeight: "110px" },
        value: state.playgroundArgsText,
        onInput: (e) => {
          state.playgroundArgsText = e.target.value;
        },
      }),
    ),
    el(
      "div",
      { style: { display: "flex", gap: "8px", alignItems: "center" } },
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary",
          disabled: !selectedTool || state.playgroundRunning,
          onClick: () => actions.runPlaygroundTool(),
        },
        svgIcon("play", 13),
        state.playgroundRunning ? t("playground.running") : t("playground.run"),
      ),
    ),
    state.playgroundResult
      ? el(
          "div",
          { className: "mg-field" },
          el(
            "label",
            { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
            el("span", {}, `${t("playground.result")} (${state.playgroundResult.durationMs ?? 0}ms)`),
            state.playgroundResult.savedChars > 0
              ? el(
                  "span",
                  { className: "mg-badge mg-badge-ok" },
                  t("playground.savedBadge", { chars: state.playgroundResult.savedChars }),
                )
              : null,
          ),
          el(
            "div",
            { className: "mg-code-wrap" },
            el("pre", { className: "mg-code-pre" }, state.playgroundResult.output),
          ),
        )
      : null,
  );

  // Audit Logs Panel (with status + keyword filter)
  const statusFilter = state.logStatusFilter || "all";
  const searchQuery = String(state.logSearchQuery || "").trim().toLowerCase();
  const filteredLogs = logs.filter((entry) => {
    if (statusFilter === "ok" && !entry.ok) return false;
    if (statusFilter === "err" && entry.ok) return false;
    if (!searchQuery) return true;
    const hay = [entry.toolName, entry.toolId, entry.scope, entry.argsPreview, entry.error]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(searchQuery);
  });

  const logsFilterBar =
    logs.length > 0
      ? el(
          "div",
          { className: "mg-toolbar", style: { marginBottom: "2px" } },
          el(
            "div",
            { className: "mg-seg-filter", role: "group" },
            ...[
              { key: "all", label: t("playground.logFilterAll"), count: logs.length },
              { key: "ok", label: t("playground.logFilterOk"), count: logs.filter((l) => l.ok).length },
              { key: "err", label: t("playground.logFilterErr"), count: logs.filter((l) => !l.ok).length },
            ].map((item) =>
              el(
                "button",
                {
                  type: "button",
                  className: `mg-seg-btn ${statusFilter === item.key ? "is-active" : ""}`,
                  "aria-pressed": String(statusFilter === item.key),
                  onClick: () => {
                    state.logStatusFilter = item.key;
                    actions.rerender();
                  },
                },
                el("span", {}, item.label),
                el("span", { className: `mg-seg-count ${item.key === "err" && item.count > 0 ? "is-warn" : ""}` }, String(item.count)),
              ),
            ),
          ),
          el(
            "div",
            { className: "mg-search-wrap" },
            svgIcon("search", 14),
            el("input", {
              type: "text",
              className: "mg-input mg-search-input",
              value: state.logSearchQuery || "",
              placeholder: t("playground.logSearchPlaceholder"),
              dataset: { preserveFocus: "playground-log-search" },
              onInput: (e) => {
                state.logSearchQuery = e.target.value;
                actions.rerender();
              },
            }),
          ),
        )
      : null;

  const logsList =
    logs.length === 0
      ? el("div", { className: "mg-hint" }, t("playground.noLogs"))
      : filteredLogs.length === 0
        ? el("div", { className: "mg-hint" }, t("playground.noMatchingLogs"))
        : el(
            "div",
            { className: "mg-stack", style: { gap: "7px" } },
            filteredLogs.map((entry) =>
              el(
                "div",
                { className: "mg-log-row" },
                el(
                  "div",
                  { className: "mg-log-head" },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el(
                      "span",
                      { className: `mg-badge ${entry.ok ? "mg-badge-ok" : "mg-badge-err"}` },
                      entry.ok ? "OK" : "ERR",
                    ),
                    el("span", { className: "mg-mono", style: { fontWeight: "650" } }, entry.toolName || entry.toolId),
                    el("span", { className: "mg-badge mg-mono" }, entry.scope || "/mcp"),
                    el("span", { className: "mg-badge" }, `${entry.durationMs ?? 0}ms`),
                    Number(entry.savedChars) > 0
                      ? el(
                          "span",
                          { className: "mg-badge mg-badge-ok" },
                          t("playground.savedBadge", { chars: entry.savedChars }),
                        )
                      : null,
                  ),
                  el("span", { className: "mg-hint mg-mono" }, formatShortTime(entry.timestamp)),
                ),
                entry.argsPreview
                  ? el("div", { className: "mg-hint mg-mono", style: { marginTop: "4px" } }, `args: ${entry.argsPreview}`)
                  : null,
                entry.error
                  ? el("div", { className: "mg-hint", style: { marginTop: "4px", color: "var(--mg-danger)" } }, entry.error)
                  : null,
              ),
            ),
          );

  const logsPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      { className: "mg-panel-header", style: { marginBottom: "0" } },
      el("h3", { className: "mg-panel-title" }, t("playground.logsTitle", { count: filteredLogs.length })),
      logs.length > 0
        ? el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm",
              onClick: () => actions.clearLogs(),
            },
            t("action.clearLogs"),
          )
        : null,
    ),
    logsFilterBar,
    logsList,
  );

  return el("div", { className: "mg-stack" }, metricsGrid, playgroundPanel, logsPanel);
}
