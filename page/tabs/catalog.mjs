/**
 * Tab 1: Catalog & Categories — left custom category tree + right MCP & HTTP API workspace.
 * Includes Needs Attention status filter, local MCP discovery pill, batch probe, and tools drawer entry.
 */

import { buildGatewayBaseUrl } from "../../shared/models.mjs";
import { el, filterTools, formatShortTime, svgIcon, TOOL_PAGE_SIZE } from "../dom.mjs";
import { renderSkillCard } from "./skills.mjs";

function upstreamNeedsAttention(upstream, oauthMap, missingEnvMap) {
  if (upstream.enabled === false) return false;
  const oauthInfo = oauthMap[upstream.id] || null;
  if (upstream.lastProbeError) return true;
  if (upstream.transport !== "stdio" && upstream.authRequired && !oauthInfo?.authorized) return true;
  if (oauthInfo?.authorized && oauthInfo?.expired) return true;
  if ((missingEnvMap[`mcp:${upstream.id}`] || []).length > 0) return true;
  if (!upstream.lastProbedAt) return true;
  return false;
}

function feedNeedsAttention(feed, missingEnvMap) {
  if (feed.enabled === false) return false;
  if (feed.lastProbeError) return true;
  if ((missingEnvMap[`rss:${feed.id}`] || []).length > 0) return true;
  if (!feed.lastProbedAt) return true;
  return false;
}

function renderAnnotationBadge(tool, t) {
  const ann = tool?.annotations;
  if (!ann || typeof ann !== "object") return null;
  if (ann.destructiveHint === true) {
    return el("span", { className: "mg-badge mg-badge-err" }, t("catalog.badgeDestructive"));
  }
  if (ann.readOnlyHint === true) {
    return el("span", { className: "mg-badge mg-badge-readonly" }, t("catalog.badgeReadOnly"));
  }
  return null;
}

export function renderCatalogTab({ state, t, actions }) {
  const overview = state.overview;
  const categories = overview.categories || [];
  const upstreams = overview.upstreams || [];
  const apis = overview.apis || [];
  const clis = overview.clis || [];
  const feeds = overview.feeds || [];
  const skills = overview.skills || [];
  const resources = [...upstreams, ...apis, ...clis, ...feeds, ...skills];
  const allTools = overview.tools || [];
  const toolsBySource = new Map();
  for (const tool of allTools) {
    const key = `${tool.sourceType}:${tool.sourceId}`;
    if (!toolsBySource.has(key)) toolsBySource.set(key, []);
    toolsBySource.get(key).push(tool);
  }
  const rssTools = allTools.filter((tool) => tool.sourceType === "rss");
  const skillsTools = allTools.filter((tool) => tool.sourceType === "skills");
  const oauthMap = overview.oauthStatusByUpstream || {};
  const missingEnvMap = overview.missingEnvByResource || {};
  const catById = new Map(categories.map((c) => [c.id, c]));
  const newLocalCount = overview.localScan?.newImportableCount || 0;

  const uncategorizedCount = resources.filter((item) => !item.categoryId).length;
  const totalResources = resources.length;
  const attentionCount =
    upstreams.filter((u) => upstreamNeedsAttention(u, oauthMap, missingEnvMap)).length +
    apis.filter((a) => a.enabled !== false && (missingEnvMap[`api:${a.id}`] || []).length > 0).length +
    clis.filter((cli) => cli.enabled && missingEnvMap[`cli:${cli.id}`]?.length).length +
    feeds.filter((f) => feedNeedsAttention(f, missingEnvMap)).length;
  const enabledUpstreams = upstreams.filter((u) => u.enabled !== false);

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
    const resourceCount = resources.filter((item) => item.categoryId === cat.id).length;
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

  // ---------- Right Workspace: Quick Status Filter + Local Discovery Pill + Search + Batch Probe ----------
  const quickFilterRow = el(
    "div",
    { className: "mg-toolbar-top" },
    el(
      "div",
      { className: "mg-toolbar-left" },
      el(
        "div",
        { className: "mg-seg-filter", role: "group", "aria-label": t("catalog.statusAll") },
        el(
          "button",
          {
            type: "button",
            className: `mg-seg-btn ${state.statusFilter !== "attention" ? "is-active" : ""}`,
            "aria-pressed": String(state.statusFilter !== "attention"),
            onClick: () => {
              state.statusFilter = "all";
              actions.rerender();
            },
          },
          el("span", {}, t("catalog.filterTabAll")),
          el("span", { className: "mg-seg-count" }, String(totalResources)),
        ),
        el(
          "button",
          {
            type: "button",
            className: `mg-seg-btn ${state.statusFilter === "attention" ? "is-active" : ""}`,
            "aria-pressed": String(state.statusFilter === "attention"),
            onClick: () => {
              state.statusFilter = state.statusFilter === "attention" ? "all" : "attention";
              actions.rerender();
            },
          },
          el("span", {}, t("catalog.filterTabAttention")),
          el(
            "span",
            { className: `mg-seg-count ${attentionCount > 0 ? "is-warn" : ""}` },
            String(attentionCount),
          ),
        ),
      ),
      newLocalCount > 0
        ? el(
            "button",
            {
              type: "button",
              className: "mg-discover-pill",
              onClick: () => actions.openLocalScanModal(),
            },
            svgIcon("radar", 13),
            t("catalog.discoverLocalPill", { count: newLocalCount }),
          )
        : null,
    ),
    enabledUpstreams.length > 0
      ? el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            disabled: Boolean(state.batchProbing),
            onClick: () => actions.probeBatchUpstreams(),
          },
          svgIcon("refresh", 12),
          state.batchProbing ? t("action.probeBatchBusy") : t("action.probeBatch"),
        )
      : null,
  );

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
      el("option", { value: "cli", selected: state.typeFilter === "cli" }, t("catalog.filterCli")),
      el("option", { value: "rss", selected: state.typeFilter === "rss" }, t("catalog.filterRss")),
      el("option", { value: "skills", selected: state.typeFilter === "skills" }, t("catalog.filterSkills")),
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
      el("option", { value: "attention", selected: state.statusFilter === "attention" }, t("catalog.statusAttention")),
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
  const matchesFilter = (item, kind, relatedTools, toolMatches) => {
    if (state.typeFilter !== "all" && state.typeFilter !== kind) return false;
    if (state.statusFilter === "enabled" && item.enabled === false) return false;
    if (state.statusFilter === "disabled" && item.enabled !== false) return false;
    if (state.statusFilter === "attention") {
      if (kind === "mcp" && !upstreamNeedsAttention(item, oauthMap, missingEnvMap)) return false;
      if ((kind === "api" || kind === "cli") && (item.enabled === false || !missingEnvMap[`${kind}:${item.id}`]?.length)) {
        return false;
      }
      if (kind === "rss" && !feedNeedsAttention(item, missingEnvMap)) return false;
      if (kind === "skills") return false;
    }
    if (state.selectedCategory === "uncategorized") {
      if (item.categoryId) return false;
    } else if (state.selectedCategory !== "all") {
      const hasToolInCat = relatedTools.some((rt) => rt.categoryId === state.selectedCategory);
      if (item.categoryId !== state.selectedCategory && !hasToolInCat) return false;
    }
    if (!query) return true;
    const text = [
      item.name,
      item.slug,
      item.author,
      item.description,
      item.url,
      item.command,
      ...(Array.isArray(item.tags) ? item.tags : []),
      ...(Array.isArray(item.triggers) ? item.triggers : []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return text.includes(query) || (toolMatches ?? filterTools(relatedTools, query)).length > 0;
  };

  const cards = el("div", { className: "mg-card-list" });
  let shownCount = 0;

  // Render Upstream MCP cards
  for (const upstream of upstreams) {
    const relatedTools = toolsBySource.get(`mcp:${upstream.id}`) || [];
    const matches = filterTools(relatedTools, query);
    if (!matchesFilter(upstream, "mcp", relatedTools, matches)) continue;
    shownCount += 1;
    const visibleTools = matches.length ? matches : relatedTools;
    const openDrawer = () => actions.openToolsDrawer(upstream, matches.length ? state.search : "");

    const cat = upstream.categoryId ? catById.get(upstream.categoryId) : null;
    const oauthInfo = oauthMap[upstream.id] || null;
    const missingEnvs = missingEnvMap[`mcp:${upstream.id}`] || [];
    const isRemote = upstream.transport !== "stdio";
    const needsAuth = isRemote && Boolean(upstream.authRequired) && !oauthInfo?.authorized;
    const expanded = state.expandedUpstreams.has(upstream.id);
    const probing = state.probingIds.has(upstream.id) || Boolean(state.batchProbing && upstream.enabled !== false);
    const subtitle =
      upstream.transport === "stdio"
        ? `${upstream.command} ${(upstream.args || []).join(" ")}`.trim()
        : upstream.url;

    const toolsBox = el("div", { className: "mg-tools-box" });
    if (relatedTools.length === 0) {
      const empty = upstream.lastProbedAt && !upstream.lastProbeError;
      toolsBox.append(el("div", { className: "mg-hint" }, t(empty ? "catalog.emptyTools" : "catalog.noProbedTools")));
    } else {
      toolsBox.append(
        el(
          "div",
          { className: "mg-tools-bar" },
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
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm mg-btn-ghost",
              onClick: openDrawer,
            },
            svgIcon("externalLink", 12),
            t("action.viewTools"),
          ),
        ),
      );

      if (expanded) {
        const rows = el("div", { className: "mg-tool-rows" });
        for (const tool of visibleTools.slice(0, TOOL_PAGE_SIZE)) {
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
                  renderAnnotationBadge(tool, t),
                  tool.estimatedTokens
                    ? el("span", { className: "mg-badge mg-mono" }, t("catalog.tokenEst", { tokens: tool.estimatedTokens }))
                    : null,
                  toolCat
                    ? el(
                        "span",
                        { className: "mg-badge" },
                        el("span", {
                          className: "mg-cat-dot",
                          style: { width: "6px", height: "6px", background: toolCat.color },
                        }),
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
                    className: `mg-switch ${tool.overrideEnabled !== false ? "is-on" : ""}`,
                    role: "switch",
                    "aria-checked": String(tool.overrideEnabled !== false),
                    "aria-label": `${tool.exposedName} ${tool.overrideEnabled !== false ? t("action.disable") : t("action.enable")}`,
                    title: tool.overrideEnabled !== false ? t("action.disable") : t("action.enable"),
                    onClick: () => actions.toggleToolEnabled(tool),
                  },
                  el("span", { className: "mg-switch-thumb" }),
                ),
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
        if (visibleTools.length > TOOL_PAGE_SIZE) {
          toolsBox.append(el(
            "button",
            { type: "button", className: "mg-btn mg-btn-sm", onClick: openDrawer },
            t("catalog.browseTools", { count: visibleTools.length }),
          ));
        }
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
                    el("span", {
                      className: "mg-cat-dot",
                      style: { width: "6px", height: "6px", background: cat.color },
                    }),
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
              missingEnvs.length > 0
                ? el(
                    "span",
                    {
                      className: "mg-badge mg-badge-warn",
                      title: t("catalog.missingEnvTitle", { vars: missingEnvs.join(", ") }),
                    },
                    t("catalog.missingEnvBadge", { count: missingEnvs.length }),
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

  const renderCustomTool = (resource, kind) => {
    const isCli = kind === "cli";
    const toolObj = toolsBySource.get(`${kind}:${resource.id}`)?.[0];
    if (!matchesFilter(resource, kind, toolObj ? [toolObj] : [])) return;
    shownCount += 1;

    const cat = resource.categoryId ? catById.get(resource.categoryId) : null;
    const missingEnvs = missingEnvMap[`${kind}:${resource.id}`] || [];
    const enabled = resource.enabled !== false;
    const unavailable = isCli && enabled && toolObj && !toolObj.enabled;
    cards.append(
      el(
        "article",
        { className: `mg-card ${enabled ? "" : "is-disabled"}` },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h4", { className: "mg-card-title mg-mono" }, toolObj?.exposedName || resource.name),
              el("span", { className: "mg-badge mg-badge-api" }, isCli ? "CLI" : t("catalog.typeApi")),
              isCli ? null : el("span", { className: "mg-badge mg-badge-method" }, resource.method),
              toolObj ? renderAnnotationBadge(toolObj, t) : null,
              cat
                ? el(
                    "span",
                    { className: "mg-badge" },
                    el("span", {
                      className: "mg-cat-dot",
                      style: { width: "6px", height: "6px", background: cat.color },
                    }),
                    cat.name,
                  )
                : el("span", { className: "mg-badge" }, t("catalog.uncategorized")),
              el(
                "span",
                { className: `mg-badge ${unavailable ? "mg-badge-warn" : enabled ? "mg-badge-ok" : ""}` },
                unavailable
                  ? t(toolObj.overrideEnabled ? "cli.categoryDisabled" : "cli.overrideDisabled")
                  : t(enabled ? "action.enabled" : "action.disabled"),
              ),
              missingEnvs.length > 0
                ? el(
                    "span",
                    {
                      className: "mg-badge mg-badge-warn",
                      title: t("catalog.missingEnvTitle", { vars: missingEnvs.join(", ") }),
                    },
                    t("catalog.missingEnvBadge", { count: missingEnvs.length }),
                  )
                : null,
            ),
            el("div", { className: "mg-card-endpoint" }, isCli ? resource.command : resource.url),
            resource.description ? el("div", { className: "mg-card-sub" }, resource.description) : null,
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            isCli && toolObj
              ? el("button", {
                  type: "button",
                  className: "mg-icon-btn",
                  title: t("catalog.toolOverride"),
                  "aria-label": t("catalog.toolOverride"),
                  onClick: () => actions.openToolOverrideModal(toolObj),
                }, svgIcon("sliders", 13))
              : null,
            toolObj
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    disabled: isCli && !toolObj.enabled,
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
                onClick: () => actions.toggleCustomTool(kind, resource),
              },
              enabled ? t("action.disable") : t("action.enable"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("action.edit"),
                "aria-label": t("action.edit"),
                onClick: () => isCli ? actions.openCliModal(resource) : actions.openApiModal(resource),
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
                onClick: () => actions.confirmDeleteCustomTool(kind, resource),
              },
              svgIcon("trash", 13),
            ),
          ),
        ),
      ),
    );
  };
  for (const api of apis) renderCustomTool(api, "api");
  for (const cli of clis) renderCustomTool(cli, "cli");

  // Render RSS Aggregation Built-in Tools summary bar + RSS feed governance cards
  const visibleFeeds = feeds.filter((feed) => matchesFilter(feed, "rss", []));
  if (rssTools.length > 0 && (visibleFeeds.length > 0 || state.typeFilter === "rss")) {
    const enabledFeedCount = overview.enabledFeedCount ?? feeds.filter((f) => f.enabled !== false).length;
    const hubToolsBox = el("div", { className: "mg-tools-box" });
    hubToolsBox.append(
      el(
        "div",
        { className: "mg-tools-bar" },
        el(
          "button",
          {
            type: "button",
            className: "mg-tools-toggle",
            onClick: () => {
              state.rssHubExpanded = !state.rssHubExpanded;
              actions.rerender();
            },
          },
          svgIcon(state.rssHubExpanded ? "chevronDown" : "chevronRight", 13),
          t("catalog.toolsHeader", { count: rssTools.length }),
        ),
        el(
          "span",
          { className: "mg-badge mg-badge-rss" },
          t("catalog.rssHubCount", { enabled: enabledFeedCount, total: feeds.length }),
        ),
      ),
    );
    if (state.rssHubExpanded) {
      const rows = el("div", { className: "mg-tool-rows" });
      for (const tool of rssTools) {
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
                renderAnnotationBadge(tool, t),
                tool.estimatedTokens
                  ? el("span", { className: "mg-badge mg-mono" }, t("catalog.tokenEst", { tokens: tool.estimatedTokens }))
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
                  className: `mg-switch ${tool.overrideEnabled !== false ? "is-on" : ""}`,
                  role: "switch",
                  "aria-checked": String(tool.overrideEnabled !== false),
                  "aria-label": `${tool.exposedName} ${tool.overrideEnabled !== false ? t("action.disable") : t("action.enable")}`,
                  onClick: () => actions.toggleToolEnabled(tool),
                },
                el("span", { className: "mg-switch-thumb" }),
              ),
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
      hubToolsBox.append(rows);
    }

    cards.append(
      el(
        "article",
        { className: "mg-card mg-rss-hub-card" },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              svgIcon("rss", 14),
              el("h4", { className: "mg-card-title" }, t("catalog.rssHubTitle")),
              el("span", { className: "mg-badge mg-badge-rss" }, "Mode A"),
            ),
            el("div", { className: "mg-card-sub" }, t("catalog.rssHubDesc")),
          ),
        ),
        hubToolsBox,
      ),
    );
  }

  for (const feed of visibleFeeds) {
    shownCount += 1;
    const cat = feed.categoryId ? catById.get(feed.categoryId) : null;
    const feedMissingEnvs = missingEnvMap[`rss:${feed.id}`] || [];
    const probing = state.probingFeedIds.has(feed.id);
    const formatLabel = feed.detectedFormat ? `${t("catalog.typeRss")} · ${feed.detectedFormat.toUpperCase()}` : t("catalog.typeRss");

    cards.append(
      el(
        "article",
        { className: `mg-card ${feed.enabled === false ? "is-disabled" : ""}` },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h4", { className: "mg-card-title" }, feed.name),
              el("span", { className: "mg-badge mg-badge-rss" }, formatLabel),
              cat
                ? el(
                    "span",
                    { className: "mg-badge" },
                    el("span", {
                      className: "mg-cat-dot",
                      style: { width: "6px", height: "6px", background: cat.color },
                    }),
                    cat.name,
                  )
                : el("span", { className: "mg-badge" }, t("catalog.uncategorized")),
              el(
                "span",
                { className: `mg-badge ${feed.enabled !== false ? "mg-badge-ok" : ""}` },
                feed.enabled !== false ? t("action.enabled") : t("action.disabled"),
              ),
              ...(Array.isArray(feed.tags) ? feed.tags.slice(0, 3) : []).map((tag) =>
                el("span", { className: "mg-badge" }, `#${tag}`),
              ),
              feedMissingEnvs.length > 0
                ? el(
                    "span",
                    {
                      className: "mg-badge mg-badge-warn",
                      title: t("catalog.missingEnvTitle", { vars: feedMissingEnvs.join(", ") }),
                    },
                    t("catalog.missingEnvBadge", { count: feedMissingEnvs.length }),
                  )
                : null,
            ),
            el("div", { className: "mg-card-endpoint" }, feed.url),
            feed.description ? el("div", { className: "mg-card-sub" }, feed.description) : null,
            feed.lastProbeError
              ? el(
                  "div",
                  { className: "mg-card-sub", style: { color: "var(--mg-danger)" } },
                  t("catalog.probeFailed", { error: feed.lastProbeError }),
                )
              : feed.lastProbedAt
                ? el(
                    "div",
                    { className: "mg-card-sub" },
                    t("catalog.feedItemCount", {
                      count: feed.lastItemCount || 0,
                      time: formatShortTime(feed.lastProbedAt),
                    }),
                  )
                : el("div", { className: "mg-card-sub" }, t("catalog.feedNotProbed")),
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                disabled: probing,
                onClick: () => actions.probeFeed(feed.id),
              },
              svgIcon("refresh", 12),
              probing ? t("action.probing") : t("action.probeFeed"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-ghost",
                onClick: () => actions.openFeedDrawer(feed),
              },
              svgIcon("externalLink", 12),
              t("action.viewProbe"),
            ),
            el("span", { className: "mg-action-divider", "aria-hidden": "true" }),
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-ghost",
                onClick: () => actions.toggleFeed(feed.id),
              },
              feed.enabled !== false ? t("action.disable") : t("action.enable"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-icon-btn",
                title: t("action.edit"),
                "aria-label": t("action.edit"),
                onClick: () => actions.openFeedModal(feed, "form"),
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
                onClick: () => actions.confirmDeleteFeed(feed),
              },
              svgIcon("trash", 13),
            ),
          ),
        ),
      ),
    );
  }

  // Render Skills Aggregation Built-in Tools + Prompts Hub card & managed Skill cards
  const visibleSkills = skills.filter((skill) => matchesFilter(skill, "skills", []));
  if (skillsTools.length > 0 && (visibleSkills.length > 0 || state.typeFilter === "skills")) {
    const enabledSkillCount = overview.enabledSkillCount ?? skills.filter((s) => s.enabled !== false).length;
    const skillsToolsBox = el("div", { className: "mg-tools-box" });
    skillsToolsBox.append(
      el(
        "div",
        { className: "mg-tools-bar" },
        el(
          "button",
          {
            type: "button",
            className: "mg-tools-toggle",
            onClick: () => {
              state.skillsHubExpanded = !state.skillsHubExpanded;
              actions.rerender();
            },
          },
          svgIcon(state.skillsHubExpanded ? "chevronDown" : "chevronRight", 13),
          t("catalog.toolsHeader", { count: skillsTools.length }),
        ),
        el(
          "span",
          { className: "mg-badge mg-badge-skill" },
          t("catalog.skillsHubCount", { enabled: enabledSkillCount, total: skills.length }),
        ),
      ),
    );
    if (state.skillsHubExpanded) {
      const rows = el("div", { className: "mg-tool-rows" });
      for (const tool of skillsTools) {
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
                renderAnnotationBadge(tool, t),
                tool.estimatedTokens
                  ? el("span", { className: "mg-badge mg-mono" }, t("catalog.tokenEst", { tokens: tool.estimatedTokens }))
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
                  className: `mg-switch ${tool.overrideEnabled !== false ? "is-on" : ""}`,
                  role: "switch",
                  "aria-checked": String(tool.overrideEnabled !== false),
                  "aria-label": `${tool.exposedName} ${tool.overrideEnabled !== false ? t("action.disable") : t("action.enable")}`,
                  onClick: () => actions.toggleToolEnabled(tool),
                },
                el("span", { className: "mg-switch-thumb" }),
              ),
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
      skillsToolsBox.append(rows);
    }

    cards.append(
      el(
        "article",
        { className: "mg-card mg-skills-hub-card" },
        el(
          "div",
          { className: "mg-card-top" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              svgIcon("book", 14),
              el("h4", { className: "mg-card-title" }, t("catalog.skillsHubTitle")),
              el("span", { className: "mg-badge mg-badge-skill" }, "L1→L2→L3 + Prompts"),
            ),
            el("div", { className: "mg-card-sub" }, t("catalog.skillsHubDesc")),
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                onClick: () => actions.openSkillsTab(),
              },
              svgIcon("book", 12),
              t("action.skillsMarket"),
            ),
          ),
        ),
        skillsToolsBox,
      ),
    );
  }

  for (const skill of visibleSkills) {
    shownCount += 1;
    cards.append(
      renderSkillCard({
        skill,
        cat: skill.categoryId ? catById.get(skill.categoryId) : null,
        state,
        t,
        actions,
      }),
    );
  }

  const rightMain = el("div", {});
  if (activeCat) {
    const baseUrl =
      overview.gateway?.status?.endpointUrl ||
      buildGatewayBaseUrl(overview.gateway?.host, overview.gateway?.port);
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
          activeCat.description
            ? el("div", { className: "mg-hint", style: { marginTop: "4px" } }, activeCat.description)
            : null,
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

  rightMain.append(quickFilterRow, toolbar);

  if (shownCount === 0) {
    const hasResources = totalResources > 0;
    rightMain.append(
      el(
        "div",
        { className: "mg-empty" },
        el("div", { className: "mg-empty-icon" }, svgIcon(hasResources ? "search" : "hub", 22)),
        el("h3", {}, hasResources ? t("catalog.emptyFilteredTitle") : t("catalog.emptyTitle")),
        el("p", {}, hasResources ? t("catalog.emptyFilteredDesc") : t("catalog.emptyDesc")),
        hasResources
          ? el(
              "div",
              { style: { display: "flex", justifyContent: "center", gap: "8px", flexWrap: "wrap" } },
              el(
                "button",
                { type: "button", className: "mg-btn", onClick: () => actions.resetFilters() },
                t("catalog.clearFilters"),
              ),
            )
          : el(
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
                { type: "button", className: "mg-btn", onClick: () => actions.openLocalScanModal() },
                svgIcon("radar", 13),
                t("action.scanLocal"),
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
              el(
                "button",
                { type: "button", className: "mg-btn", onClick: () => actions.openCliModal(null) },
                svgIcon("terminal", 13),
                t("action.addCli"),
              ),
              el(
                "button",
                { type: "button", className: "mg-btn", onClick: () => actions.openFeedModal(null, "presets") },
                svgIcon("rss", 13),
                t("action.addRss"),
              ),
              el(
                "button",
                { type: "button", className: "mg-btn", onClick: () => actions.openSkillsTab() },
                svgIcon("book", 13),
                t("action.skillsMarket"),
              ),
            ),
      ),
    );
  } else {
    rightMain.append(cards);
  }

  return el("div", { className: "mg-catalog-layout" }, leftSidebar, rightMain);
}
