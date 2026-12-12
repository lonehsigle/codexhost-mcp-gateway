/**
 * Tab 3: Tool Playground & Gateway Call Audit Logs.
 */

import { buildSampleArgsFromSchema, el, formatShortTime, svgIcon } from "../dom.mjs";

export function renderPlaygroundTab({ state, t, actions }) {
  const overview = state.overview;
  const tools = (overview.tools || []).filter((tool) => tool.sourceType !== "cli" || tool.enabled);
  const logs = overview.logs || [];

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
            {},
            `${t("playground.result")} (${state.playgroundResult.durationMs ?? 0}ms)`,
          ),
          el(
            "div",
            { className: "mg-code-wrap" },
            el("pre", { className: "mg-code-pre" }, state.playgroundResult.output),
          ),
        )
      : null,
  );

  // Audit Logs Panel
  const logsList =
    logs.length === 0
      ? el("div", { className: "mg-hint" }, t("playground.noLogs"))
      : el(
          "div",
          { className: "mg-stack", style: { gap: "7px" } },
          logs.map((entry) =>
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
      el("h3", { className: "mg-panel-title" }, t("playground.logsTitle", { count: logs.length })),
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
    logsList,
  );

  return el("div", { className: "mg-stack" }, playgroundPanel, logsPanel);
}
