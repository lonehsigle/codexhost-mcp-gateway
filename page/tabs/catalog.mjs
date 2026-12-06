/**
 * Tab 1: Catalog & Categories — left custom category tree + right MCP & HTTP API cards with full CRUD.
 */

import { el, formatShortTime, svgIcon } from "../dom.mjs";

export function renderCatalogTab({ state, t, actions }) {
  const overview = state.overview;
  const categories = overview.categories || [];
  const upstreams = overview.upstreams || [];
  const apis = overview.apis || [];
  const allTools = overview.tools || [];
  const oauthMap = overview.oauthStatusByUpstream || {};
  const catById = new Map(categories.map((c) => [c.id, c]));

  const uncategorizedCount =
    upstreams.filter((u) => !u.categoryId).length + apis.filter((a) => !a.categoryId).length;
  const totalResources = upstreams.length + apis.length;

  // ---------- Left Categories Sidebar ----------
  const catList = el("div", { className: "mg-cat-list" });

  catList.append(
    el(
      "div",
      {
        className: `mg-cat-item ${state.selectedCategory === "all" ? "is-active" : ""}`,
        onClick: () => {
          state.selectedCategory = "all";
          actions.rerender();
        },
      },
      el(
        "div",
        { className: "mg-cat-main" },
        el("span", { className: "mg-cat-dot", style: { background: "var(--mg-accent)" } }),
        el("span", { className: "mg-cat-name" }, t("catalog.allCategories")),
      ),
      el("span", { className: "mg-cat-count" }, String(totalResources)),
    ),
    el(
      "div",
      {
        className: `mg-cat-item ${state.selectedCategory === "uncategorized" ? "is-active" : ""}`,
        onClick: () => {
          state.selectedCategory = "uncategorized";
          actions.rerender();
        },
      },
      el(
        "div",
        { className: "mg-cat-main" },
        el("span", { className: "mg-cat-dot", style: { background: "#94a3b8" } }),
        el("span", { className: "mg-cat-name" }, t("catalog.uncategorized")),
      ),
      el("span", { className: "mg-cat-count" }, String(uncategorizedCount)),
    ),
  );

  for (const cat of categories) {
    const resourceCount =
      upstreams.filter((u) => u.categoryId === cat.id).length +
      apis.filter((a) => a.categoryId === cat.id).length;
    catList.append(
      el(
        "div",
        {
          className: `mg-cat-item ${state.selectedCategory === cat.id ? "is-active" : ""}`,
          onClick: () => {
            state.selectedCategory = cat.id;
            actions.rerender();
          },
        },
        el(
          "div",
          { className: "mg-cat-main" },
          el("span", {
            className: "mg-cat-dot",
            style: { background: cat.color || "#2563eb", opacity: cat.enabled === false ? "0.35" : "1" },
          }),
          el("span", { className: "mg-cat-name", title: `${cat.name} (${cat.slug})` }, cat.name),
        ),
        el(
          "div",
          { className: "mg-cat-actions" },
          el("span", { className: "mg-cat-count is-hide-on-hover" }, String(resourceCount)),
          el(
            "div",
            { className: "mg-cat-hover-btns" },
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("catalog.copyCategory"),
                "aria-label": t("catalog.copyCategory"),
                onClick: (e) => {
                  e.stopPropagation();
                  actions.openCopyModal(cat.slug);
                },
              },
              svgIcon("copy", 12),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("action.edit"),
                "aria-label": t("action.edit"),
                onClick: (e) => {
                  e.stopPropagation();
                  actions.openCategoryModal(cat);
                },
              },
              svgIcon("edit", 12),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn is-danger",
                title: t("action.delete"),
                "aria-label": t("action.delete"),
                onClick: (e) => {
                  e.stopPropagation();
                  actions.confirmDeleteCategory(cat);
                },
              },
              svgIcon("trash", 12),
            ),
          ),
        ),
      ),
    );
  }

  const leftSidebar = el(
    "aside",
    { className: "mg-panel mg-sidebar-panel" },
    el(
      "div",
      { className: "mg-panel-header" },
      el("h3", { className: "mg-panel-title" }, t("catalog.categoriesTitle")),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-sm",
          onClick: () => actions.openCategoryModal(null),
        },
        svgIcon("plus", 13),
        t("action.addCategory"),
      ),
    ),
    catList,
  );

  // ---------- Right Workspace: Search + Filters + Cards ----------
  const searchInput = el("input", {
    type: "text",
    className: "mg-input mg-search-input",
    placeholder: t("catalog.searchPlaceholder"),
    value: state.search,
    dataset: { preserveFocus: "catalog-search" },
    onCompositionstart: () => {
      state.searchComposing = true;
    },
    onCompositionend: (e) => {
      state.searchComposing = false;
      state.search = e.target.value;
      actions.rerender();
    },
    onInput: (e) => {
      state.search = e.target.value;
      if (!state.searchComposing) actions.rerender();
    },
  });

  const toolbar = el(
    "div",
    { className: "mg-toolbar" },
    el("div", { className: "mg-search-wrap" }, svgIcon("search", 14), searchInput),
    el(
      "select",
      {
        className: "mg-select",
        value: state.typeFilter,
        onChange: (e) => {
          state.typeFilter = e.target.value;
          actions.rerender();
        },
      },
      el("option", { value: "all", selected: state.typeFilter === "all" }, t("catalog.filterAll")),
      el("option", { value: "mcp", selected: state.typeFilter === "mcp" }, t("catalog.filterMcp")),
      el("option", { value: "api", selected: state.typeFilter === "api" }, t("catalog.filterApi")),
    ),
    el(
      "select",
      {
        className: "mg-select",
        value: state.statusFilter,
        onChange: (e) => {
          state.statusFilter = e.target.value;
          actions.rerender();
        },
      },
      el("option", { value: "all", selected: state.statusFilter === "all" }, t("catalog.statusAll")),
      el("option", { value: "enabled", selected: state.statusFilter === "enabled" }, t("catalog.statusEnabled")),
      el("option", { value: "disabled", selected: state.statusFilter === "disabled" }, t("catalog.statusDisabled")),
    ),
  );

  // Active category quick banner (direct endpoint copy)
  const activeCat =
    state.selectedCategory !== "all" && state.selectedCategory !== "uncategorized"
      ? catById.get(state.selectedCategory) || null
      : null;

  const query = state.search.trim().toLowerCase();
  const matchesFilter = (item, kind, relatedTools) => {
    if (state.typeFilter !== "all" && state.typeFilter !== kind) return false;
    if (state.statusFilter === "enabled" && item.enabled === false) return false;
    if (state.statusFilter === "disabled" && item.enabled !== false) return false;
    if (state.selectedCategory === "uncategorized") {
      if (item.categoryId) return false;
    } else if (state.selectedCategory !== "all") {
      const hasToolInCat = relatedTools.some((rt) => rt.categoryId === state.selectedCategory);
      if (item.categoryId !== state.selectedCategory && !hasToolInCat) return false;
    }
    if (!query) return true;
    const text = [
      item.name,
      item.description,
      item.url,
      item.command,
      ...relatedTools.map((rt) => `${rt.exposedName} ${rt.originalName} ${rt.description}`),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return text.includes(query);
  };

  const cards = el("div", { className: "mg-card-list" });
  let shownCount = 0;

  // Render Upstream MCP cards
  for (const upstream of upstreams) {
    const relatedTools = allTools.filter((tool) => tool.sourceType === "mcp" && tool.sourceId === upstream.id);
    if (!matchesFilter(upstream, "mcp", relatedTools)) continue;
    shownCount += 1;

    const cat = upstream.categoryId ? catById.get(upstream.categoryId) : null;
    const oauthInfo = oauthMap[upstream.id] || null;
    const isRemote = upstream.transport !== "stdio";
    const needsAuth = isRemote && Boolean(upstream.authRequired) && !oauthInfo?.authorized;
    const expanded = state.expandedUpstreams.has(upstream.id);
    const probing = state.probingIds.has(upstream.id);
    const subtitle =
      upstream.transport === "stdio"
        ? `${upstream.command} ${(upstream.args || []).join(" ")}`.trim()
        : upstream.url;

    const toolsBox = el("div", { className: "mg-tools-box" });
    if (relatedTools.length === 0) {
      toolsBox.append(
        el("div", { className: "mg-hint" }, t("catalog.noProbedTools")),
      );
    } else {
      toolsBox.append(
        el(
          "button",
          {
            type: "button",
            className: "mg-tools-toggle",
            onClick: () => {
              if (expanded) state.expandedUpstreams.delete(upstream.id);
              else state.expandedUpstreams.add(upstream.id);
              actions.rerender();
            },
          },
          svgIcon(expanded ? "chevronDown" : "chevronRight", 13),
          t("catalog.toolsHeader", { count: relatedTools.length }),
        ),
      );

      if (expanded) {
        const rows = el("div", { className: "mg-tool-rows" });
        for (const tool of relatedTools) {
          const toolCat = tool.categoryId ? catById.get(tool.categoryId) : null;
          rows.append(
            el(
              "div",
              { className: `mg-tool-row ${!tool.enabled ? "is-disabled" : ""}` },
              el(
                "div",
                { className: "mg-tool-info" },
                el(
                  "div",
                  { className: "mg-card-title-row" },
                  el("span", { className: "mg-tool-name" }, tool.exposedName),
                  toolCat
                    ? el(
                        "span",
                        { className: "mg-badge" },
                        el("span", { className: "mg-cat-dot", style: { width: "6px", height: "6px", background: toolCat.color } }),
                        toolCat.name,
                      )
                    : null,
                  tool.hasOverride ? el("span", { className: "mg-badge mg-badge-warn" }, t("catalog.overrideTag")) : null,
                ),
                el("div", { className: "mg-tool-desc" }, tool.description),
              ),
              el(
                "div",
                { className: "mg-card-actions" },
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => actions.openPlaygroundForTool(tool),
                  },
                  svgIcon("play", 12),
                  t("action.test"),
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => actions.openToolOverrideModal(tool),
                  },
                  svgIcon("sliders", 12),
                  t("catalog.toolOverride"),
                ),
              ),
            ),
          );
        }
        toolsBox.append(rows);
      }
    }

    cards.append(
      el(
        "article",
        { className: `mg-card ${upstream.enabled === false ? "is-disabled" : ""}` },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h4", { className: "mg-card-title" }, upstream.name),
              el("span", { className: "mg-badge mg-badge-mcp" }, `${t("catalog.typeMcp")} · ${upstream.transport.toUpperCase()}`),
              cat
                ? el(
                    "span",
                    { className: "mg-badge" },
                    el("span", { className: "mg-cat-dot", style: { width: "6px", height: "6px", background: cat.color } }),
                    cat.name,
                  )
                : el("span", { className: "mg-badge" }, t("catalog.uncategorized")),
              el(
                "span",
                { className: `mg-badge ${upstream.enabled !== false ? "mg-badge-ok" : ""}` },
                upstream.enabled !== false ? t("action.enabled") : t("action.disabled"),
              ),
              needsAuth
                ? el("span", { className: "mg-badge mg-badge-warn" }, svgIcon("lock", 11), t("oauth.required"))
                : oauthInfo?.authorized
                  ? el(
                      "span",
                      { className: `mg-badge ${oauthInfo.expired ? "mg-badge-warn" : "mg-badge-ok"}` },
                      svgIcon("lock", 11),
                      oauthInfo.expired ? t("oauth.expired") : t("oauth.authorized"),
                    )
                  : null,
            ),
            el("div", { className: "mg-card-endpoint" }, subtitle),
            upstream.description ? el("div", { className: "mg-card-sub" }, upstream.description) : null,
            upstream.lastProbeError
              ? el(
                  "div",
                  { className: "mg-card-sub", style: { color: "var(--mg-danger)" } },
                  t("catalog.probeFailed", { error: upstream.lastProbeError }),
                )
              : upstream.lastProbedAt
                ? el(
                    "div",
                    { className: "mg-card-sub" },
                    t("catalog.lastProbed", { time: formatShortTime(upstream.lastProbedAt) }),
                  )
                : null,
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            isRemote
              ? el(
                  "button",
                  {
                    type: "button",
                    className: `mg-btn mg-btn-sm ${needsAuth || oauthInfo?.expired ? "mg-btn-primary" : "mg-btn-ghost"}`,
                    onClick: () => actions.openOAuthModal(upstream),
                  },
                  svgIcon("lock", 12),
                  oauthInfo?.authorized ? t("oauth.reSignIn") : t("oauth.signIn"),
                )
              : null,
            isRemote && oauthInfo?.authorized && oauthInfo?.hasRefreshToken
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => actions.refreshOAuth(upstream.id),
                  },
                  t("oauth.refresh"),
                )
              : null,
            isRemote && oauthInfo?.authorized
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => actions.logoutOAuth(upstream.id),
                  },
                  t("oauth.logout"),
                )
              : null,
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                disabled: probing,
                onClick: () => actions.probeUpstream(upstream.id),
              },
              svgIcon("refresh", 12),
              probing ? t("action.probing") : t("action.probe"),
            ),
            el("span", { className: "mg-action-divider", "aria-hidden": "true" }),
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-ghost",
                onClick: () => actions.toggleUpstream(upstream.id),
              },
              upstream.enabled !== false ? t("action.disable") : t("action.enable"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("action.edit"),
                "aria-label": t("action.edit"),
                onClick: () => actions.openMcpModal(upstream),
              },
              svgIcon("edit", 13),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn is-danger",
                title: t("action.delete"),
                "aria-label": t("action.delete"),
                onClick: () => actions.confirmDeleteUpstream(upstream),
              },
              svgIcon("trash", 13),
            ),
          ),
        ),
        toolsBox,
      ),
    );
  }

  // Render Custom HTTP API cards
  for (const api of apis) {
    const toolObj = allTools.find((tItem) => tItem.sourceType === "api" && tItem.sourceId === api.id);
    if (!matchesFilter(api, "api", toolObj ? [toolObj] : [])) continue;
    shownCount += 1;

    const cat = api.categoryId ? catById.get(api.categoryId) : null;
    cards.append(
      el(
        "article",
        { className: `mg-card ${api.enabled === false ? "is-disabled" : ""}` },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h4", { className: "mg-card-title mg-mono" }, toolObj?.exposedName || api.name),
              el("span", { className: "mg-badge mg-badge-api" }, t("catalog.typeApi")),
              el("span", { className: "mg-badge mg-badge-method" }, api.method),
              cat
                ? el(
                    "span",
                    { className: "mg-badge" },
                    el("span", { className: "mg-cat-dot", style: { width: "6px", height: "6px", background: cat.color } }),
                    cat.name,
                  )
                : el("span", { className: "mg-badge" }, t("catalog.uncategorized")),
              el(
                "span",
                { className: `mg-badge ${api.enabled !== false ? "mg-badge-ok" : ""}` },
                api.enabled !== false ? t("action.enabled") : t("action.disabled"),
              ),
            ),
            el("div", { className: "mg-card-endpoint" }, api.url),
            api.description ? el("div", { className: "mg-card-sub" }, api.description) : null,
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            toolObj
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    onClick: () => actions.openPlaygroundForTool(toolObj),
                  },
                  svgIcon("play", 12),
                  t("action.test"),
                )
              : null,
            el("span", { className: "mg-action-divider", "aria-hidden": "true" }),
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-ghost",
                onClick: () => actions.toggleApi(api.id),
              },
              api.enabled !== false ? t("action.disable") : t("action.enable"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("action.edit"),
                "aria-label": t("action.edit"),
                onClick: () => actions.openApiModal(api),
              },
              svgIcon("edit", 13),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn is-danger",
                title: t("action.delete"),
                "aria-label": t("action.delete"),
                onClick: () => actions.confirmDeleteApi(api),
              },
              svgIcon("trash", 13),
            ),
          ),
        ),
      ),
    );
  }

  const rightMain = el("div", {});
  if (activeCat) {
    const baseUrl = overview.gateway?.status?.endpointUrl || `http://127.0.0.1:${overview.gateway?.port || 4399}/mcp`;
    const catUrl = `${baseUrl}/c/${encodeURIComponent(activeCat.slug)}`;
    rightMain.append(
      el(
        "div",
        {
          className: "mg-cat-banner",
          style: { "--mg-cat-accent": activeCat.color || "var(--mg-accent)" },
        },
        el(
          "div",
          { style: { minWidth: 0, flex: "1" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("span", { className: "mg-cat-dot", style: { background: activeCat.color } }),
            el("strong", {}, activeCat.name),
            el("span", { className: "mg-badge mg-mono" }, catUrl),
          ),
          activeCat.description ? el("div", { className: "mg-hint", style: { marginTop: "4px" } }, activeCat.description) : null,
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary mg-btn-sm",
            onClick: () => actions.openCopyModal(activeCat.slug),
          },
          svgIcon("copy", 12),
          t("catalog.copyCategory"),
        ),
      ),
    );
  }

  rightMain.append(toolbar);
  if (shownCount === 0) {
    rightMain.append(
      el(
        "div",
        { className: "mg-empty" },
        el("div", { className: "mg-empty-icon" }, svgIcon("hub", 22)),
        el("h3", {}, t("catalog.emptyTitle")),
        el("p", {}, t("catalog.emptyDesc")),
        el(
          "div",
          { style: { display: "flex", justifyContent: "center", gap: "8px", flexWrap: "wrap" } },
          el(
            "button",
            { type: "button", className: "mg-btn mg-btn-primary", onClick: () => actions.openSmartImportModal() },
            svgIcon("sparkles", 13),
            t("action.smartImport"),
          ),
          el(
            "button",
            { type: "button", className: "mg-btn", onClick: () => actions.openMcpModal(null) },
            svgIcon("plus", 13),
            t("action.addMcp"),
          ),
          el(
            "button",
            { type: "button", className: "mg-btn", onClick: () => actions.openApiModal(null) },
            svgIcon("globe", 13),
            t("action.addApi"),
          ),
        ),
      ),
    );
  } else {
    rightMain.append(cards);
  }

  return el("div", { className: "mg-catalog-layout" }, leftSidebar, rightMain);
}
