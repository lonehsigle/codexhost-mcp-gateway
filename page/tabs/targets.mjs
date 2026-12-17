/**
 * Tab 2: One-Click Share & Local AI Client Sync.
 * Features a master-detail AI client view across 22+ built-in + custom clients,
 * inline path editing with default reset, read-only native config viewer,
 * per-client native MCP preview with one-click gateway consolidation, and automatic backups.
 */

import { buildClientSnippets, buildGatewayBaseUrl, slugify } from "../../shared/models.mjs";
import { copyToClipboard, el, formatShortTime, pathText, svgIcon } from "../dom.mjs";

function formatBadgeLabel(format) {
  if (format === "codex-toml") return "TOML";
  if (format === "hermes-yaml" || format === "dsh-cordis-yaml") return "YAML";
  if (format === "json-servers") return "JSONC";
  return "JSON";
}

export function renderTargetsTab({ state, t, actions }) {
  const overview = state.overview;
  const gw = overview.gateway || {};
  const categories = overview.categories || [];
  const upstreams = overview.upstreams || [];
  const targets = overview.targets || [];
  const backups = overview.backups || [];
  const projectFormats = Array.isArray(overview.projectFormats) ? overview.projectFormats : [];

  const rawCopyScope = String(state.copyScopeSlug || "");
  const activeUpstream = rawCopyScope.startsWith("u:")
    ? upstreams.find((u) => u.id === rawCopyScope.slice(2)) ?? null
    : null;
  const activeCategory = !activeUpstream && rawCopyScope
    ? categories.find((c) => c.slug === rawCopyScope) ?? null
    : null;
  const baseUrl = gw.status?.endpointUrl || buildGatewayBaseUrl(gw.host, gw.port);
  const endpointUrl = activeUpstream
    ? `${baseUrl}/u/${encodeURIComponent(slugify(activeUpstream.name, activeUpstream.id))}`
    : activeCategory
      ? `${baseUrl}/c/${encodeURIComponent(activeCategory.slug)}`
      : baseUrl;

  const snippets = buildClientSnippets({
    endpointUrl,
    token: gw.token,
    authEnabled: gw.authEnabled,
    serverName: gw.serverName,
    category: activeCategory,
    upstream: activeUpstream,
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

  // ---------- Section 1: One-Click Copy Panel ----------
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
    ...upstreams.map((up) => {
      const uVal = `u:${up.id}`;
      return el(
        "option",
        { value: uVal, selected: state.copyScopeSlug === uVal },
        t("targets.scopeUpstream", { name: up.name, slug: slugify(up.name, up.id) }),
      );
    }),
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

  // ---------- Section 2: Master-Detail AI Targets Sync Workbench ----------
  const detectedTargets = targets.filter((tg) => tg.detected || tg.exists || tg.synced || !tg.builtin || tg.overridden);
  const undetectedTargets = targets.filter((tg) => !detectedTargets.includes(tg));
  const selected =
    targets.find((tg) => tg.id === state.selectedTargetId) || detectedTargets[0] || undetectedTargets[0] || null;
  if (selected) {
    state.selectedTargetId = selected.id;
  }

  const renderClientItem = (tg) => {
    const isSelected = selected?.id === tg.id;
    return el(
      "button",
      {
        type: "button",
        className: `mg-client-row ${isSelected ? "is-selected" : ""}`,
        "aria-pressed": String(isSelected),
        onClick: () => {
          state.selectedTargetId = tg.id;
          state.editingTargetPathId = null;
          actions.rerender();
        },
      },
      el("span", { className: `mg-avatar ${tg.synced ? "is-synced" : ""}` }, (tg.shortName || tg.name).charAt(0).toUpperCase()),
      el(
        "span",
        { className: "mg-client-copy" },
        el(
          "span",
          { className: "mg-client-name-line" },
          el("strong", {}, tg.name),
          !tg.builtin ? el("span", { className: "mg-badge" }, t("targets.customTag")) : null,
        ),
        el(
          "small",
          {},
          `${formatBadgeLabel(tg.format)} · ${tg.synced ? t("targets.synced") : tg.detected ? t("targets.detected") : t("targets.notSynced")}`,
        ),
      ),
      el(
        "span",
        { className: "mg-client-meta" },
        tg.synced ? el("span", { className: "mg-client-dot is-ok", title: t("targets.synced") }) : null,
        el("span", { className: "mg-client-count" }, t("targets.nativeCount", { count: tg.nativeCount || 0 })),
      ),
    );
  };

  const clientListPanel = el(
    "div",
    { className: "mg-panel mg-clients-list" },
    el(
      "div",
      { className: "mg-panel-header", style: { marginBottom: "8px" } },
      el(
        "h3",
        { className: "mg-panel-title" },
        t("targets.listTitle", { detected: detectedTargets.length, total: targets.length }),
      ),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-sm",
          onClick: () => actions.openTargetModal(null),
        },
        svgIcon("plus", 12),
        t("action.addTarget"),
      ),
    ),
    el(
      "div",
      { className: "mg-clients-body" },
      ...detectedTargets.map(renderClientItem),
      undetectedTargets.length > 0
        ? el(
            "button",
            {
              type: "button",
              className: "mg-clients-toggle",
              onClick: () => {
                state.showUninstalledTargets = !state.showUninstalledTargets;
                actions.rerender();
              },
            },
            svgIcon(state.showUninstalledTargets ? "chevronDown" : "chevronRight", 12),
            state.showUninstalledTargets
              ? t("targets.hideUninstalled", { count: undetectedTargets.length })
              : t("targets.showUninstalled", { count: undetectedTargets.length }),
          )
        : null,
      ...(state.showUninstalledTargets ? undetectedTargets.map(renderClientItem) : []),
    ),
  );

  let detailPanel = null;
  if (selected) {
    const tg = selected;
    const busy = state.syncingTargetIds.has(tg.id);
    const editingPath = state.editingTargetPathId === tg.id;
    const activeScopeSlug =
      state.targetScopeDrafts[tg.id] !== undefined ? state.targetScopeDrafts[tg.id] : tg.categorySlug || "";
    const activeServerName =
      state.targetServerNameDrafts[tg.id] !== undefined ? state.targetServerNameDrafts[tg.id] : tg.serverName || gw.serverName || "mcp-gateway";

    const nativeServers = Array.isArray(tg.nativeServers) ? tg.nativeServers : [];
    const importableNativeCount = nativeServers.filter((ns) => !ns.isBuiltin && !ns.isLoopback && ns.name !== tg.serverName).length;

    const targetScopeSelect = el(
      "select",
      {
        className: "mg-select mg-select-full",
        value: activeScopeSlug || "",
        onChange: (e) => {
          state.targetScopeDrafts[tg.id] = e.target.value || "";
          actions.rerender();
        },
      },
      el("option", { value: "", selected: !activeScopeSlug }, t("targets.scopeAll")),
      ...categories.map((cat) =>
        el(
          "option",
          { value: cat.slug, selected: activeScopeSlug === cat.slug },
          t("targets.scopeCategory", { name: cat.name, slug: cat.slug }),
        ),
      ),
    );

    const serverNameInput = el("input", {
      className: "mg-input mg-mono",
      value: activeServerName,
      dataset: { preserveFocus: `target-srv-${tg.id}` },
      placeholder: gw.serverName || "mcp-gateway",
      onInput: (e) => {
        state.targetServerNameDrafts[tg.id] = e.target.value;
      },
    });

    const pathInput = editingPath
      ? el("input", {
          className: "mg-input mg-mono",
          value: state.editingTargetPathDraft ?? tg.customPath ?? tg.path,
          dataset: { preserveFocus: `target-path-${tg.id}` },
          onInput: (e) => {
            state.editingTargetPathDraft = e.target.value;
          },
        })
      : null;

    detailPanel = el(
      "div",
      { className: "mg-panel mg-client-detail" },
      // Heading
      el(
        "div",
        { className: "mg-detail-heading" },
        el(
          "div",
          { className: "mg-detail-identity" },
          el("span", { className: `mg-avatar mg-avatar-lg ${tg.synced ? "is-synced" : ""}` }, (tg.shortName || tg.name).charAt(0).toUpperCase()),
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h3", { className: "mg-detail-title" }, tg.name),
              !tg.builtin ? el("span", { className: "mg-badge" }, t("targets.customTag")) : null,
              el("span", { className: "mg-badge mg-mono" }, `${formatBadgeLabel(tg.format)} · ${tg.format}`),
            ),
            el(
              "div",
              { className: "mg-card-title-row", style: { marginTop: "4px" } },
              el(
                "span",
                { className: `mg-badge ${tg.synced ? "mg-badge-ok" : ""}` },
                tg.synced ? t("targets.synced") : t("targets.notSynced"),
              ),
              el(
                "span",
                { className: `mg-badge ${tg.detected ? "mg-badge-ok" : "mg-badge-warn"}` },
                tg.detected ? t("targets.detected") : t("targets.notDetected"),
              ),
            ),
          ),
        ),
        el(
          "div",
          { className: "mg-card-actions" },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm",
              onClick: () => actions.openTargetRawConfig(tg),
            },
            svgIcon("fileCode", 12),
            t("action.viewRawConfig"),
          ),
          !tg.builtin
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-icon-btn",
                  title: t("action.edit"),
                  "aria-label": t("action.edit"),
                  onClick: () => actions.openTargetModal(tg),
                },
                svgIcon("edit", 13),
              )
            : null,
          !tg.builtin
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-icon-btn is-danger",
                  title: t("action.delete"),
                  "aria-label": t("action.delete"),
                  onClick: () => actions.deleteTarget(tg.id),
                },
                svgIcon("trash", 13),
              )
            : null,
        ),
      ),

      tg.parseError ? el("div", { className: "mg-error-box" }, tg.parseError) : null,

      // Config Path (inline edit + reset default)
      el(
        "div",
        { className: "mg-detail-section" },
        el(
          "div",
          { className: "mg-detail-section-head" },
          el("span", { className: "mg-detail-label" }, t("targets.configFile")),
          !editingPath
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm mg-btn-ghost",
                  onClick: () => {
                    state.editingTargetPathId = tg.id;
                    state.editingTargetPathDraft = tg.customPath || tg.path;
                    actions.rerender();
                  },
                },
                svgIcon("edit", 11),
                t("action.editPath"),
              )
            : null,
        ),
        editingPath
          ? el(
              "div",
              { className: "mg-stack", style: { gap: "8px" } },
              pathInput,
              el(
                "div",
                { className: "mg-card-actions", style: { justifyContent: "flex-end" } },
                tg.builtin && tg.overridden
                  ? el(
                      "button",
                      {
                        type: "button",
                        className: "mg-btn mg-btn-sm mg-btn-ghost",
                        onClick: () => actions.saveTargetPathInline(tg.id, ""),
                      },
                      t("action.resetPath"),
                    )
                  : null,
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => {
                      state.editingTargetPathId = null;
                      actions.rerender();
                    },
                  },
                  t("action.cancel"),
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-primary mg-btn-sm",
                    onClick: () => actions.saveTargetPathInline(tg.id, pathInput.value),
                  },
                  t("action.save"),
                ),
              ),
            )
          : el("div", { className: "mg-detail-path mg-mono", title: tg.path }, ...pathText(tg.path)),
      ),

      // Sync Controls (Scope + Server Name + Sync/Remove)
      el(
        "div",
        { className: "mg-detail-section" },
        el(
          "div",
          { className: "mg-grid-2" },
          el("div", { className: "mg-field" }, el("label", {}, t("field.targetScope")), targetScopeSelect),
          el("div", { className: "mg-field" }, el("label", {}, t("field.targetServerName")), serverNameInput),
        ),
        tg.syncedUrl
          ? el("div", { className: "mg-hint mg-mono", style: { marginTop: "6px" } }, `${tg.serverName} → ${tg.syncedUrl}`)
          : null,
        el(
          "div",
          { className: "mg-card-actions", style: { marginTop: "10px" } },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-primary",
              disabled: busy,
              onClick: () =>
                actions.syncTarget({
                  targetId: tg.id,
                  serverName: serverNameInput.value,
                  categorySlug: targetScopeSelect.value || null,
                  remove: false,
                }),
            },
            svgIcon("share", 13),
            t("action.syncNow"),
          ),
          tg.synced
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-danger",
                  disabled: busy,
                  onClick: () =>
                    actions.syncTarget({
                      targetId: tg.id,
                      serverName: tg.serverName,
                      remove: true,
                    }),
                },
                t("action.removeFromTarget"),
              )
            : null,
        ),
      ),

      // Native MCPs currently inside this client's config
      el(
        "div",
        { className: "mg-detail-section" },
        el(
          "div",
          { className: "mg-detail-section-head" },
          el("span", { className: "mg-detail-label" }, t("targets.nativeMcpsTitle", { count: nativeServers.length })),
          importableNativeCount > 0
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm mg-btn-accent-soft",
                  onClick: () => actions.openLocalScanModal(),
                },
                svgIcon("radar", 12),
                t("targets.nativeImportHint"),
              )
            : null,
        ),
        nativeServers.length === 0
          ? el("div", { className: "mg-hint" }, t("targets.nativeMcpsEmpty"))
          : el(
              "div",
              { className: "mg-native-chips" },
              nativeServers.map((ns) => {
                const isSelfGw = ns.name === tg.serverName || ns.loopbackReason === "self-gateway";
                return el(
                  "div",
                  { className: `mg-native-chip ${isSelfGw ? "is-gateway" : ""}`, title: ns.preview || ns.name },
                  el("span", { className: "mg-native-chip-name mg-mono" }, ns.name),
                  el("span", { className: "mg-badge" }, String(ns.transport || "stdio").toUpperCase()),
                  isSelfGw
                    ? el("span", { className: "mg-badge mg-badge-ok" }, t("targets.gatewayEntryBadge"))
                    : ns.isBuiltin
                      ? el("span", { className: "mg-badge mg-badge-warn" }, t("targets.builtinBadge", { vendor: ns.builtinVendor || "Vendor" }))
                      : ns.isLoopback
                        ? el("span", { className: "mg-badge mg-badge-warn" }, t("targets.loopbackBadge"))
                        : null,
                );
              }),
            ),
      ),

      // Safety notice footer
      el(
        "div",
        { className: "mg-safety-banner" },
        svgIcon("shield", 14),
        el("span", {}, t("targets.backupSafetyNote")),
      ),
    );
  }

  const targetsSection = el(
    "section",
    { className: "mg-stack", style: { gap: "10px" } },
    el(
      "div",
      {},
      el("h3", { className: "mg-panel-title", style: { fontSize: "13.5px" } }, t("targets.aiSyncTitle")),
      el("div", { className: "mg-hint", style: { marginTop: "2px" } }, t("targets.aiSyncDesc")),
    ),
    el("div", { className: "mg-targets-split" }, clientListPanel, detailPanel),
  );

  // ---------- Section 2.5: Project-Level MCP Config One-Click Sync ----------
  const selectedProjFormats = new Set(Array.isArray(state.projectSyncFormats) ? state.projectSyncFormats : []);
  const projectScopeSelect = el(
    "select",
    {
      className: "mg-select mg-select-full",
      value: state.projectSyncScope || "",
      onChange: (e) => {
        state.projectSyncScope = e.target.value || "";
        actions.rerender();
      },
    },
    el("option", { value: "", selected: !state.projectSyncScope }, t("targets.scopeAll")),
    ...categories.map((cat) =>
      el(
        "option",
        { value: cat.slug, selected: state.projectSyncScope === cat.slug },
        t("targets.scopeCategory", { name: cat.name, slug: cat.slug }),
      ),
    ),
    ...upstreams.map((up) => {
      const uVal = `u:${up.id}`;
      return el(
        "option",
        { value: uVal, selected: state.projectSyncScope === uVal },
        t("targets.scopeUpstream", { name: up.name, slug: slugify(up.name, up.id) }),
      );
    }),
  );

  const projectSyncPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      {},
      el("h3", { className: "mg-panel-title" }, t("targets.projectSyncTitle")),
      el("div", { className: "mg-hint", style: { marginTop: "3px" } }, t("targets.projectSyncDesc")),
    ),
    el(
      "div",
      { className: "mg-field" },
      el("label", {}, t("targets.projectDirLabel")),
      el("input", {
        className: "mg-input mg-mono",
        value: state.projectSyncDir || "",
        placeholder: t("targets.projectDirPlaceholder"),
        dataset: { preserveFocus: "project-sync-dir" },
        onInput: (e) => {
          state.projectSyncDir = e.target.value;
        },
      }),
    ),
    el(
      "div",
      { className: "mg-grid-2" },
      el("div", { className: "mg-field" }, el("label", {}, t("field.targetScope")), projectScopeSelect),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.targetServerName")),
        el("input", {
          className: "mg-input mg-mono",
          value: state.projectSyncServerName || "",
          placeholder: gw.serverName || "mcp-gateway",
          dataset: { preserveFocus: "project-sync-srv" },
          onInput: (e) => {
            state.projectSyncServerName = e.target.value;
          },
        }),
      ),
    ),
    el(
      "div",
      { className: "mg-field" },
      el("label", {}, t("targets.projectFormatsLabel")),
      el(
        "div",
        { className: "mg-project-formats" },
        projectFormats.map((fmt) => {
          const checked = selectedProjFormats.has(fmt.id);
          return el(
            "label",
            { className: `mg-project-format-chip ${checked ? "is-checked" : ""}` },
            el("input", {
              type: "checkbox",
              checked,
              onChange: (e) => {
                if (e.target.checked) selectedProjFormats.add(fmt.id);
                else selectedProjFormats.delete(fmt.id);
                state.projectSyncFormats = [...selectedProjFormats];
                actions.rerender();
              },
            }),
            el("span", {}, fmt.label),
            el("span", { className: "mg-badge mg-mono" }, fmt.relPath),
          );
        }),
      ),
    ),
    el(
      "div",
      { className: "mg-card-actions" },
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary",
          disabled: Boolean(state.projectSyncBusy),
          onClick: () => actions.syncProjectDir({ remove: false }),
        },
        svgIcon("folder", 13),
        t("targets.projectSyncBtn"),
      ),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-danger",
          disabled: Boolean(state.projectSyncBusy),
          onClick: () => actions.syncProjectDir({ remove: true }),
        },
        t("targets.projectRemoveBtn"),
      ),
    ),
  );

  // ---------- Section 3: Backups ----------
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
                { style: { minWidth: 0, flex: "1" } },
                el("strong", {}, b.targetName || b.targetId),
                el("div", { className: "mg-hint mg-mono" }, `${b.targetPath} · ${formatShortTime(b.createdAt)}`),
              ),
              el(
                "div",
                { className: "mg-card-actions" },
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => actions.openBackupPreview(b.id),
                  },
                  svgIcon("fileCode", 12),
                  t("action.previewBackup"),
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => actions.confirmRestoreBackup(b),
                  },
                  t("action.restoreBackup"),
                ),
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

  return el("div", { className: "mg-stack" }, quickCopyPanel, targetsSection, projectSyncPanel, backupsPanel);
}
