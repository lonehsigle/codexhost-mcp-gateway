/**
 * Tab 2: Skills Aggregated Marketplace & Managed Skills Center.
 * Aggregates built-in curated skills, skills.sh, GitHub repositories, custom JSON indexes,
 * and smart URL/repo recognition — installing them as locally managed skills exposed via
 * fixed 3 MCP tools (skills_list / skills_get / skills_read_file) + native MCP Prompts.
 */

import { sanitizeToolName } from "../../shared/models.mjs";
import { copyToClipboard, el, svgIcon } from "../dom.mjs";

export function formatSkillSourceLabel(sourceType, t) {
  if (sourceType === "preset") return t("catalog.skillSourceBuiltin");
  if (sourceType === "local") return t("catalog.skillSourceLocal");
  if (sourceType === "custom") return t("catalog.skillSourceCustom");
  return t("catalog.skillSourceMarket");
}

export function canSyncSkill(skill) {
  if (!skill) return false;
  if (skill.sourceType === "preset") return true;
  if (skill.sourceType === "local" && Boolean(skill.sourceUrl)) return true;
  return Boolean(skill.sourceUrl && /^https?:\/\//i.test(skill.sourceUrl));
}

export function renderSkillCard({ skill, cat, state, t, actions }) {
  const syncing = state.syncingSkillIds.has(skill.id);
  const promptName = `skill_${sanitizeToolName(skill.slug || skill.id, "skill")}`;
  const filesLabel =
    skill.fileCount > 0
      ? t("catalog.skillFilesCount", { count: skill.fileCount })
      : t("catalog.skillNoExtraFiles");

  return el(
    "article",
    { className: `mg-card ${skill.enabled === false ? "is-disabled" : ""}` },
    el(
      "div",
      { className: "mg-card-top" },
      el(
        "div",
        { style: { minWidth: 0, flex: "1" } },
        el(
          "div",
          { className: "mg-card-title-row" },
          el("h4", { className: "mg-card-title" }, skill.name),
          el("span", { className: "mg-badge mg-badge-skill" }, t("catalog.typeSkill")),
          el("span", { className: "mg-badge" }, formatSkillSourceLabel(skill.sourceType, t)),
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
            { className: `mg-badge ${skill.enabled !== false ? "mg-badge-ok" : ""}` },
            skill.enabled !== false ? t("action.enabled") : t("action.disabled"),
          ),
          el("span", { className: "mg-badge mg-mono" }, filesLabel),
          skill.version ? el("span", { className: "mg-badge mg-mono" }, `v${skill.version}`) : null,
        ),
        el(
          "div",
          { className: "mg-skill-meta-row" },
          el("span", { className: "mg-card-endpoint" }, skill.slug),
          el(
            "button",
            {
              type: "button",
              className: "mg-skill-prompt-chip",
              title: t("action.copyPromptName"),
              onClick: async () => {
                await copyToClipboard(promptName);
                actions.toast(t("action.copied"));
              },
            },
            el("span", { className: "mg-mono" }, t("catalog.skillPromptLabel", { name: promptName })),
            svgIcon("copy", 11),
          ),
          ...(Array.isArray(skill.tags) ? skill.tags.slice(0, 4) : []).map((tag) =>
            el("span", { className: "mg-badge" }, `#${tag}`),
          ),
        ),
        skill.description ? el("div", { className: "mg-card-sub" }, skill.description) : null,
      ),
      el(
        "div",
        { className: "mg-card-actions" },
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.openSkillDrawer(skill),
          },
          svgIcon("fileText", 12),
          t("action.viewSkill"),
        ),
        canSyncSkill(skill)
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-ghost",
                disabled: syncing,
                onClick: () => actions.syncSkill(skill.id),
              },
              svgIcon("refresh", 12),
              syncing ? t("action.syncing") : t("action.syncUpstream"),
            )
          : null,
        el("span", { className: "mg-action-divider", "aria-hidden": "true" }),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm mg-btn-ghost",
            onClick: () => actions.toggleSkill(skill.id),
          },
          skill.enabled !== false ? t("action.disable") : t("action.enable"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-icon-btn",
            title: t("action.edit"),
            "aria-label": t("action.edit"),
            onClick: () => actions.openSkillEditModal(skill),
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
            onClick: () => actions.confirmDeleteSkill(skill),
          },
          svgIcon("trash", 13),
        ),
      ),
    ),
  );
}

function formatInstallCount(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

export function renderSkillsTab({ state, t, actions }) {
  const overview = state.overview;
  const categories = overview.categories || [];
  const catById = new Map(categories.map((c) => [c.id, c]));
  const skills = overview.skills || [];
  const enabledSkills = overview.enabledSkillCount ?? skills.filter((s) => s.enabled !== false).length;
  const skillSources = (overview.skillSources || []).filter((s) => s.enabled !== false);
  const newLocalSkills = overview.localSkillScan?.newImportableCount || 0;
  const marketResult = state.skillsMarketResult;
  const marketItems = Array.isArray(marketResult?.items) ? marketResult.items : [];
  const smartMatch = marketResult?.smartMatch || null;
  const failedSources = (marketResult?.sources || []).filter((s) => s && s.ok === false && !s.skipped);

  // Installed lookup by slug so local installs reflect immediately even before market re-fetch
  const installedSlugs = new Set(skills.map((s) => String(s.slug || "").toLowerCase()));

  // ---------- Hero & Quick Action Bar ----------
  const hero = el(
    "section",
    { className: "mg-panel mg-skills-hero" },
    el(
      "div",
      { className: "mg-skills-hero-top" },
      el(
        "div",
        { className: "mg-skills-hero-copy" },
        el(
          "div",
          { className: "mg-card-title-row" },
          svgIcon("book", 16),
          el("h2", { className: "mg-skills-hero-title" }, t("skills.heroTitle")),
          el(
            "span",
            { className: "mg-badge mg-badge-skill" },
            t("catalog.skillsHubCount", { enabled: enabledSkills, total: skills.length }),
          ),
        ),
        el("p", { className: "mg-hint", style: { margin: "5px 0 0" } }, t("skills.heroDesc")),
      ),
      el(
        "div",
        { className: "mg-skills-hero-actions" },
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary mg-btn-sm",
            onClick: () => actions.openSkillEditModal(null),
          },
          svgIcon("plus", 13),
          t("action.addSkill"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.openSkillLocalScanModal(),
          },
          svgIcon("radar", 13),
          t("action.scanLocalSkills"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.openSkillSourcesModal(),
          },
          svgIcon("sliders", 13),
          t("action.manageSources"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm mg-btn-ghost",
            disabled: Boolean(state.skillsMarketLoading),
            onClick: () => actions.searchSkillsMarket({ immediate: true, force: true }),
          },
          svgIcon("refresh", 12),
          t("action.refresh"),
        ),
      ),
    ),
    newLocalSkills > 0
      ? el(
          "div",
          { style: { marginTop: "10px" } },
          el(
            "button",
            {
              type: "button",
              className: "mg-discover-pill",
              onClick: () => actions.openSkillLocalScanModal(),
            },
            svgIcon("radar", 13),
            t("skills.localDiscoverPill", { count: newLocalSkills }),
          ),
        )
      : null,
  );

  // ---------- Search, Source Filter & Install Target Category ----------
  const searchInput = el("input", {
    type: "text",
    className: "mg-input mg-search-input",
    placeholder: t("skills.searchPlaceholder"),
    value: state.skillsMarketQuery,
    dataset: { preserveFocus: "skills-market-search" },
    onCompositionstart: () => {
      state.skillsMarketComposing = true;
    },
    onCompositionend: (e) => {
      state.skillsMarketComposing = false;
      state.skillsMarketQuery = e.target.value;
      actions.searchSkillsMarket({ immediate: false });
    },
    onInput: (e) => {
      state.skillsMarketQuery = e.target.value;
      if (!state.skillsMarketComposing) {
        actions.searchSkillsMarket({ immediate: false });
      }
    },
    onKeydown: (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        actions.searchSkillsMarket({ immediate: true });
      }
    },
  });

  const sourceSelect = el(
    "select",
    {
      className: "mg-select",
      value: state.skillsMarketSourceId,
      onChange: (e) => {
        state.skillsMarketSourceId = e.target.value;
        actions.searchSkillsMarket({ immediate: true });
      },
    },
    el("option", { value: "all", selected: state.skillsMarketSourceId === "all" }, t("skills.sourceAll")),
    ...skillSources.map((src) =>
      el(
        "option",
        { value: src.id, selected: state.skillsMarketSourceId === src.id },
        src.name || src.id,
      ),
    ),
  );
  sourceSelect.value = state.skillsMarketSourceId;

  const installCatSelect = el(
    "select",
    {
      className: "mg-select",
      "aria-label": t("skills.installCategoryLabel"),
      title: t("skills.installCategoryLabel"),
      value: state.skillsMarketInstallCategoryId || "",
      onChange: (e) => {
        state.skillsMarketInstallCategoryId = e.target.value || "";
        actions.rerender();
      },
    },
    el(
      "option",
      { value: "", selected: !state.skillsMarketInstallCategoryId },
      `${t("skills.installCategoryLabel")}: ${t("catalog.uncategorized")}`,
    ),
    ...categories.map((cat) =>
      el(
        "option",
        { value: cat.id, selected: state.skillsMarketInstallCategoryId === cat.id },
        `${t("skills.installCategoryLabel")}: ${cat.name}`,
      ),
    ),
  );
  installCatSelect.value = state.skillsMarketInstallCategoryId || "";

  const toolbar = el(
    "div",
    { className: "mg-toolbar mg-skills-toolbar" },
    el("div", { className: "mg-search-wrap" }, svgIcon("search", 14), searchInput),
    sourceSelect,
    installCatSelect,
  );

  // ---------- Smart URL/Repo Match Banner ----------
  const smartCard = smartMatch
    ? (() => {
        const smartKey = `smart:${state.skillsMarketQuery.trim()}`;
        const installing = state.installingMarketIds.has(smartKey);
        const targetSummary =
          smartMatch.kind === "raw-url"
            ? smartMatch.rawUrl
            : smartMatch.repo
              ? `${smartMatch.repo}${smartMatch.subpath ? `/${smartMatch.subpath}` : ""}`
              : state.skillsMarketQuery.trim();
        return el(
          "div",
          { className: "mg-skill-smart-card" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              svgIcon("sparkles", 14),
              el("strong", {}, t("skills.smartMatchTitle")),
              el("span", { className: "mg-badge mg-badge-skill mg-mono" }, smartMatch.kind),
            ),
            el("div", { className: "mg-card-endpoint", style: { marginTop: "4px" } }, targetSummary),
            el("div", { className: "mg-hint", style: { marginTop: "3px" } }, t("skills.smartMatchHint")),
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                onClick: () => actions.openSkillPreviewModal({ rawInput: state.skillsMarketQuery.trim() }),
              },
              svgIcon("fileText", 12),
              t("action.preview"),
            ),
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm mg-btn-primary",
                disabled: installing,
                onClick: () =>
                  actions.installMarketSkill({
                    rawInput: state.skillsMarketQuery.trim(),
                    marketKey: smartKey,
                  }),
              },
              svgIcon("download", 12),
              installing ? t("action.installing") : t("action.install"),
            ),
          ),
        );
      })()
    : null;

  // ---------- Partial Offline Warning ----------
  const offlineBanner =
    failedSources.length > 0
      ? el(
          "div",
          { className: "mg-skills-offline-banner" },
          el("span", {}, `${t("skills.offlineWarning")} ${failedSources.map((s) => s.name || s.id).join(" · ")}`),
        )
      : null;

  // ---------- Market Cards Grid ----------
  let marketContent;
  if (state.skillsMarketLoading && marketItems.length === 0) {
    marketContent = el("div", { className: "mg-panel mg-hint" }, t("skills.loading"));
  } else if (marketItems.length === 0) {
    marketContent = el(
      "div",
      { className: "mg-empty" },
      el("div", { className: "mg-empty-icon" }, svgIcon("book", 22)),
      el("p", { style: { margin: 0 } }, t("skills.emptyResult")),
    );
  } else {
    marketContent = el(
      "div",
      { className: "mg-market-grid" },
      marketItems.map((item) => {
        const key = item.marketId || `${item.sourceId}:${item.slug}`;
        const installing = state.installingMarketIds.has(key);
        const isInstalled = Boolean(item.installed) || installedSlugs.has(String(item.slug || "").toLowerCase());
        const installsStr = formatInstallCount(item.installs);

        return el(
          "article",
          { className: `mg-market-card ${isInstalled ? "is-installed" : ""}` },
          el(
            "div",
            { className: "mg-market-card-head" },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("h4", { className: "mg-card-title" }, item.name || item.slug),
              isInstalled ? el("span", { className: "mg-badge mg-badge-ok" }, t("action.installed")) : null,
            ),
            el(
              "div",
              { className: "mg-market-badges" },
              el("span", { className: "mg-badge mg-badge-skill" }, item.sourceName || item.sourceId),
              item.author ? el("span", { className: "mg-badge" }, item.author) : null,
              item.version ? el("span", { className: "mg-badge mg-mono" }, `v${item.version}`) : null,
              installsStr
                ? el("span", { className: "mg-badge mg-mono" }, t("skills.metaInstalls", { count: installsStr }))
                : null,
              item.fileCount > 0
                ? el("span", { className: "mg-badge mg-mono" }, t("skills.metaFiles", { count: item.fileCount }))
                : null,
            ),
          ),
          el("div", { className: "mg-market-desc" }, item.description || item.slug),
          Array.isArray(item.tags) && item.tags.length > 0
            ? el(
                "div",
                { className: "mg-market-tags" },
                item.tags.slice(0, 4).map((tag) => el("span", { className: "mg-badge" }, `#${tag}`)),
              )
            : null,
          el(
            "div",
            { className: "mg-market-card-foot" },
            el("span", { className: "mg-hint mg-mono mg-market-slug", title: item.slug }, item.slug),
            el(
              "div",
              { className: "mg-card-actions" },
              el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm mg-btn-ghost",
                  onClick: () => actions.openSkillPreviewModal({ item }),
                },
                svgIcon("fileText", 12),
                t("action.preview"),
              ),
              el(
                "button",
                {
                  type: "button",
                  className: `mg-btn mg-btn-sm ${isInstalled ? "" : "mg-btn-primary"}`,
                  disabled: installing,
                  onClick: () => actions.installMarketSkill({ item, marketKey: key }),
                },
                svgIcon("download", 12),
                installing
                  ? t("action.installing")
                  : isInstalled
                    ? t("action.reinstall")
                    : t("action.install"),
              ),
            ),
          ),
        );
      }),
    );
  }

  // ---------- Installed & Managed Skills Section ----------
  const installedSection = el(
    "section",
    { className: "mg-skills-installed-section" },
    el(
      "div",
      { className: "mg-panel-header", style: { marginBottom: "10px" } },
      el(
        "h3",
        { className: "mg-panel-title" },
        t("skills.installedSectionTitle", { enabled: enabledSkills, total: skills.length }),
      ),
    ),
    skills.length === 0
      ? el("div", { className: "mg-panel mg-hint" }, t("skills.installedEmptyHint"))
      : el(
          "div",
          { className: "mg-card-list" },
          skills.map((skill) =>
            renderSkillCard({
              skill,
              cat: skill.categoryId ? catById.get(skill.categoryId) : null,
              state,
              t,
              actions,
            }),
          ),
        ),
  );

  return el(
    "div",
    { className: "mg-skills-layout" },
    hero,
    toolbar,
    smartCard,
    offlineBanner,
    marketContent,
    installedSection,
  );
}
