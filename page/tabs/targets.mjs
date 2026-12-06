/**
 * Tab 2: One-Click Share & Local AI Client Sync (with custom AI target CRUD and automatic backups).
 */

import { buildClientSnippets } from "../../shared/models.mjs";
import { copyToClipboard, el, formatShortTime, svgIcon } from "../dom.mjs";

export function renderTargetsTab({ state, t, actions }) {
  const overview = state.overview;
  const gw = overview.gateway || {};
  const categories = overview.categories || [];
  const targets = overview.targets || [];
  const backups = overview.backups || [];

  const activeCategory = state.copyScopeSlug
    ? categories.find((c) => c.slug === state.copyScopeSlug) ?? null
    : null;
  const baseUrl = gw.status?.endpointUrl || `http://${gw.host || "127.0.0.1"}:${gw.port || 4399}/mcp`;
  const endpointUrl = activeCategory ? `${baseUrl}/c/${encodeURIComponent(activeCategory.slug)}` : baseUrl;

  const snippets = buildClientSnippets({
    endpointUrl,
    token: gw.token,
    authEnabled: gw.authEnabled,
    serverName: gw.serverName,
    category: activeCategory,
    rootMode: gw.rootMode,
    categories,
    enabledToolCount: overview.enabledToolCount || 0,
  });

  const formats = [
    { key: "claudeCode", label: t("targets.formatClaudeCode") },
    { key: "codexToml", label: t("targets.formatCodexToml") },
    { key: "httpJson", label: t("targets.formatHttpJson") },
    { key: "claudeDesktop", label: t("targets.formatClaudeDesktop") },
    { key: "groupPrompt", label: t("targets.formatGroupPrompt") },
  ];
  const currentSnippet = snippets[state.copyFormat] || snippets.claudeCode;

  // Section 1: One-click Copy Panel
  const scopeSelect = el(
    "select",
    {
      className: "mg-select",
      value: state.copyScopeSlug || "",
      onChange: (e) => {
        state.copyScopeSlug = e.target.value || null;
        actions.rerender();
      },
    },
    el("option", { value: "", selected: !state.copyScopeSlug }, t("targets.scopeAll")),
    ...categories.map((cat) =>
      el(
        "option",
        { value: cat.slug, selected: state.copyScopeSlug === cat.slug },
        t("targets.scopeCategory", { name: cat.name, slug: cat.slug }),
      ),
    ),
  );

  const quickCopyPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      { className: "mg-card-top" },
      el(
        "div",
        {},
        el("h3", { className: "mg-panel-title" }, t("targets.quickCopyTitle")),
        el("div", { className: "mg-hint", style: { marginTop: "3px" } }, t("targets.quickCopyDesc")),
      ),
      scopeSelect,
    ),
    el(
      "div",
      { className: "mg-tabs-bar", style: { marginBottom: "0" } },
      formats.map((fmt) =>
        el(
          "button",
          {
            type: "button",
            className: `mg-tab-pill ${state.copyFormat === fmt.key ? "is-active" : ""}`,
            onClick: () => {
              state.copyFormat = fmt.key;
              actions.rerender();
            },
          },
          fmt.label,
        ),
      ),
    ),
    el(
      "div",
      { className: "mg-code-wrap" },
      el("pre", { className: "mg-code-pre" }, currentSnippet),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary mg-btn-sm mg-code-copy",
          onClick: async () => {
            await copyToClipboard(currentSnippet);
            actions.toast(t("action.copied"));
          },
        },
        svgIcon("copy", 13),
        t("action.copy"),
      ),
    ),
  );

  // Section 2: Local AI Targets Sync + CRUD
  const targetRows = el("div", { className: "mg-stack", style: { gap: "8px" } });
  for (const target of targets) {
    const busy = state.syncingTargetIds.has(target.id);
    targetRows.append(
      el(
        "div",
        { className: "mg-target-row" },
        el(
          "div",
          { style: { minWidth: 0, flex: "1" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("strong", {}, target.name),
            !target.builtin ? el("span", { className: "mg-badge" }, t("targets.customTag")) : null,
            el("span", { className: "mg-badge mg-mono" }, target.format),
            el(
              "span",
              { className: `mg-badge ${target.synced ? "mg-badge-ok" : ""}` },
              target.synced ? t("targets.synced") : t("targets.notSynced"),
            ),
            el(
              "span",
              { className: `mg-badge ${target.exists ? "" : "mg-badge-warn"}` },
              target.exists ? t("targets.detected") : t("targets.notDetected"),
            ),
          ),
          el("div", { className: "mg-card-sub mg-mono" }, target.path),
          target.syncedUrl
            ? el("div", { className: "mg-card-sub mg-mono" }, `${target.serverName} → ${target.syncedUrl}`)
            : null,
          target.parseError
            ? el("div", { className: "mg-card-sub", style: { color: "var(--mg-danger)" } }, target.parseError)
            : null,
        ),
        el(
          "div",
          { className: "mg-card-actions" },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-primary mg-btn-sm",
              disabled: busy,
              onClick: () =>
                actions.syncTarget({
                  targetId: target.id,
                  serverName: target.serverName,
                  categorySlug: state.copyScopeSlug || target.categorySlug || null,
                  remove: false,
                }),
            },
            svgIcon("share", 12),
            t("action.syncNow"),
          ),
          target.synced
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm mg-btn-ghost",
                  disabled: busy,
                  onClick: () =>
                    actions.syncTarget({
                      targetId: target.id,
                      serverName: target.serverName,
                      remove: true,
                    }),
                },
                t("action.removeFromTarget"),
              )
            : null,
          el(
            "button",
            {
              type: "button",
              className: "mg-icon-btn",
              title: t("action.edit"),
              "aria-label": t("action.edit"),
              onClick: () => actions.openTargetModal(target),
            },
            svgIcon("edit", 13),
          ),
          !target.builtin
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-icon-btn is-danger",
                  title: t("action.delete"),
                  "aria-label": t("action.delete"),
                  onClick: () => actions.deleteTarget(target.id),
                },
                svgIcon("trash", 13),
              )
            : null,
        ),
      ),
    );
  }

  const targetsPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      { className: "mg-card-top" },
      el(
        "div",
        {},
        el("h3", { className: "mg-panel-title" }, t("targets.aiSyncTitle")),
        el("div", { className: "mg-hint", style: { marginTop: "3px" } }, t("targets.aiSyncDesc")),
      ),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-sm",
          onClick: () => actions.openTargetModal(null),
        },
        svgIcon("plus", 13),
        t("action.addTarget"),
      ),
    ),
    targetRows,
  );

  // Section 3: Backups
  const backupsBody =
    backups.length === 0
      ? el("div", { className: "mg-hint" }, t("targets.noBackups"))
      : el(
          "div",
          { className: "mg-stack", style: { gap: "6px" } },
          backups.slice(0, 12).map((b) =>
            el(
              "div",
              { className: "mg-target-row" },
              el(
                "div",
                {},
                el("strong", {}, b.targetName || b.targetId),
                el("div", { className: "mg-hint mg-mono" }, `${b.targetPath} · ${formatShortTime(b.createdAt)}`),
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm",
                  onClick: () => actions.restoreBackup(b.id),
                },
                t("action.restoreBackup"),
              ),
            ),
          ),
        );

  const backupsPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el("h3", { className: "mg-panel-title" }, t("targets.backupsTitle", { count: backups.length })),
    backupsBody,
  );

  return el("div", { className: "mg-stack" }, quickCopyPanel, targetsPanel, backupsPanel);
}
