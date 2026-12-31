/**
 * All CRUD modals & one-click copy modal for MCP Unified Gateway:
 * - category (create/edit)
 * - mcp (create/edit + paste mcpServers JSON batch import)
 * - api (create/edit + paste cURL auto-parser + OpenAPI 3 batch import)
 * - tool (per-tool category/alias/description/enabled override)
 * - copy (one-click copy root or category config for Claude Code, Codex, Cursor/Antigravity, Claude Desktop, Group Chat)
 * - target (add/edit AI sync target)
 * - confirm (in-page delete confirmation)
 */

import {
  AUTH_TYPES,
  buildCliInputSchema,
  buildClientSnippets,
  buildGatewayBaseUrl,
  CATEGORY_COLORS,
  formatKeyValueLines,
  HTTP_METHODS,
  isSafeOAuthUrl,
  parseArgsInput,
  parseCliArgs,
  parseCurlCommand,
  parseKeyValueLines,
  parseMcpServersJson,
  parseOpmlXml,
  parseSingleLineStdioCommand,
  slugify,
} from "../shared/models.mjs";
import { codeEditor, copyToClipboard, el, filterTools, formatShortTime, pathText, svgIcon, TOOL_PAGE_SIZE } from "./dom.mjs";

function categoryOptions(categories, t, includeInherit = false) {
  const opts = [];
  if (includeInherit) {
    opts.push({ value: "__inherit__", label: t("field.categoryInherit") });
  }
  opts.push({ value: "", label: t("catalog.uncategorized") });
  for (const cat of categories) {
    opts.push({ value: cat.id, label: `${cat.name} (${cat.slug})` });
  }
  return opts;
}

function makeSelect(options, selected, onChange, disabled = false) {
  const targetVal = String(selected ?? "");
  const select = el(
    "select",
    { className: "mg-select mg-select-full", disabled: Boolean(disabled), onChange: (e) => onChange(e.target.value) },
    options.map((opt) =>
      el("option", { value: opt.value, selected: String(opt.value) === targetVal }, opt.label),
    ),
  );
  select.value = targetVal;
  return select;
}

export function renderModal({ state, t, actions }) {
  const modal = state.modal;
  if (!modal) return null;

  const isDrawer = [
    "mcp",
    "api",
    "cli",
    "feed",
    "feed-drawer",
    "tool",
    "tools-drawer",
    "raw-config",
    "backup-preview",
    "skill-edit",
    "skill-drawer",
    "skill-preview",
    "skill-local-scan",
    "skill-sources",
  ].includes(modal.type);
  const close = () => actions.closeModal();
  const box = el("div", {
    className: `mg-modal ${isDrawer ? "mg-drawer" : ""}`.trim(),
    role: "dialog",
    "aria-modal": "true",
    onClick: (e) => e.stopPropagation(),
  });

  const backdrop = el(
    "div",
    {
      className: `mg-modal-backdrop ${isDrawer ? "is-drawer" : ""}`.trim(),
      onClick: close,
    },
    box,
  );

  const header = (title) =>
    el(
      "div",
      { className: "mg-modal-header" },
      el("h2", {}, title),
      el(
        "button",
        { type: "button", className: "mg-icon-btn", "aria-label": t("action.close"), onClick: close },
        svgIcon("close", 16),
      ),
    );

  const categories = state.overview?.categories || [];

  // ---------- Confirm Action ----------
  if (modal.type === "confirm") {
    box.append(
      header(modal.title || t("action.confirm")),
      el("div", { className: "mg-modal-body" }, el("p", { style: { margin: 0 } }, modal.message || "")),
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: `mg-btn ${modal.confirmClass || "mg-btn-danger"}`,
            onClick: async () => {
              const fn = modal.onConfirm;
              close();
              await fn?.();
            },
          },
          modal.confirmLabel || t("action.delete"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Category CRUD ----------
  if (modal.type === "category") {
    const draft = modal.draft;
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    const nameInput = el("input", {
      className: "mg-input",
      value: draft.name,
      placeholder: "e.g. Search & Intel / 搜索情报",
      onInput: (e) => {
        draft.name = e.target.value;
        if (!draft.slugTouched) {
          draft.slug = slugify(draft.name, "");
          slugInput.value = draft.slug;
        }
      },
    });
    const slugInput = el("input", {
      className: "mg-input mg-mono",
      value: draft.slug,
      placeholder: "search",
      onInput: (e) => {
        draft.slugTouched = true;
        draft.slug = e.target.value;
      },
    });
    const descInput = el("input", {
      className: "mg-input",
      value: draft.description,
      placeholder: "Optional summary shown to models",
      onInput: (e) => {
        draft.description = e.target.value;
      },
    });

    const swatches = el(
      "div",
      { className: "mg-swatches" },
      CATEGORY_COLORS.map((hex) =>
        el("button", {
          type: "button",
          className: `mg-swatch ${draft.color === hex ? "is-active" : ""}`,
          style: { background: hex },
          "aria-label": hex,
          onClick: () => {
            draft.color = hex;
            actions.rerender();
          },
        }),
      ),
    );

    const enabledCheck = el(
      "label",
      { className: "mg-checkbox-row" },
      el("input", {
        type: "checkbox",
        checked: draft.enabled !== false,
        onChange: (e) => {
          draft.enabled = e.target.checked;
        },
      }),
      t("action.enabled"),
    );

    body.append(
      el("div", { className: "mg-field" }, el("label", {}, t("field.name")), nameInput),
      el("div", { className: "mg-field" }, el("label", {}, t("field.slug")), slugInput),
      el("div", { className: "mg-field" }, el("label", {}, t("field.description")), descInput),
      el("div", { className: "mg-field" }, el("label", {}, t("field.color")), swatches),
      enabledCheck,
    );

    box.append(
      header(draft.id ? t("modal.categoryEdit") : t("modal.categoryCreate")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy),
            onClick: () => actions.submitCategoryModal(),
          },
          t("action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Upstream MCP CRUD + Search & Presets + JSON Import + Local Scan ----------
  if (modal.type === "mcp") {
    const draft = modal.draft;
    const mode = modal.mode || (draft.id ? "form" : "search");
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    if (!draft.id) {
      body.append(
        el(
          "div",
          { className: "mg-tabs-bar" },
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "search" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "search";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.mcpTabSearch"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "form" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "form";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.mcpTabForm"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "json" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "json";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.mcpTabJson"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "scan" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "scan";
                modal.error = null;
                actions.initLocalScanSelection(modal);
                actions.rerender();
              },
            },
            t("modal.mcpTabScan"),
          ),
        ),
      );
    }

    if (mode === "search") {
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const allPresets = Array.isArray(state.overview?.presets) ? state.overview.presets : [];
      const hotQueries = ["context7", "playwright", "deepwiki", "github", "notion", "stripe", "postgres", "tavily"];

      const itemNeedsSecrets = (item) => {
        const vals = [...Object.values(item.headers || {}), ...Object.values(item.env || {})];
        return vals.some((v) => /\$\{|YOUR_|</.test(String(v)));
      };

      const renderCatalogCard = (item, badgeText, badgeClass = "mg-badge") => {
        const desc =
          typeof item.description === "string"
            ? item.description
            : isZh
              ? item.description?.["zh-CN"] || item.description?.en || ""
              : item.description?.en || item.description?.["zh-CN"] || "";
        const preview =
          item.transport === "stdio"
            ? [item.command, ...(item.args || [])].join(" ").trim()
            : item.url || "";
        const needsSecrets = itemNeedsSecrets(item);
        return el(
          "div",
          { className: "mg-preset-card" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("strong", { style: { fontSize: "12.5px" } }, item.name || item.id),
              el("span", { className: "mg-badge mg-badge-mcp" }, String(item.transport || "http").toUpperCase()),
              el("span", { className: badgeClass }, badgeText),
              item.oauthHint ? el("span", { className: "mg-badge mg-badge-ok" }, "OAuth") : null,
            ),
            desc ? el("div", { className: "mg-tool-desc", style: { marginTop: "3px" } }, desc) : null,
            preview ? el("div", { className: "mg-card-endpoint", style: { marginTop: "3px" } }, preview) : null,
          ),
          el(
            "div",
            { className: "mg-card-actions", style: { flexShrink: 0 } },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                disabled: Boolean(modal.busy),
                onClick: () => actions.applyPresetToForm(modal, item),
              },
              t("action.usePreset"),
            ),
            !needsSecrets
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-primary mg-btn-sm",
                    disabled: Boolean(modal.busy),
                    onClick: () => actions.quickAddPreset(modal, item),
                  },
                  svgIcon("plus", 12),
                  t("action.quickAdd"),
                )
              : null,
          ),
        );
      };

      const resultsBox = el("div", { className: "mg-stack", style: { gap: "8px" } });
      const hotChipsBox = el("div", { className: "mg-hot-chips" });
      const searchInput = el("input", {
        type: "text",
        className: "mg-input mg-search-input",
        value: modal.searchQuery || "",
        placeholder: t("modal.registryPlaceholder"),
        dataset: { preserveFocus: "mcp-registry-search" },
      });

      const refreshSearchResultsDom = () => {
        const curQ = String(modal.searchQuery ?? "").trim();
        const curQl = curQ.toLowerCase();
        const matchedPresets = !curQl
          ? allPresets
          : allPresets.filter((p) => {
              const desc = `${p.description?.en || ""} ${p.description?.["zh-CN"] || ""}`;
              const cmd = p.transport === "stdio" ? `${p.command || ""} ${(p.args || []).join(" ")}` : p.url || "";
              return `${p.id} ${p.name} ${p.category || ""} ${desc} ${cmd}`.toLowerCase().includes(curQl);
            });
        const curRemote = Array.isArray(modal.registryItems) ? modal.registryItems : [];
        const curSmart = modal.registrySmartMatch || null;

        // Update active state on hot chips without tearing down the search input
        hotChipsBox.replaceChildren(
          el("span", { className: "mg-hint" }, t("modal.registryHotLabel")),
          ...hotQueries.map((tag) =>
            el(
              "button",
              {
                type: "button",
                className: `mg-hot-chip ${curQl === tag ? "is-active" : ""}`,
                onClick: () => {
                  modal.searchQuery = tag;
                  searchInput.value = tag;
                  refreshSearchResultsDom();
                  actions.scheduleRegistrySearch(modal, true, refreshSearchResultsDom);
                },
              },
              tag,
            ),
          ),
        );

        const nodes = [];
        if (curSmart) {
          nodes.push(renderCatalogCard(curSmart, t("modal.registrySmartBadge"), "mg-badge mg-badge-ok"));
        }
        if (modal.registrySearching) {
          nodes.push(el("div", { className: "mg-hint" }, t("modal.registrySearching")));
        } else if (modal.registryOffline && curQ) {
          nodes.push(el("div", { className: "mg-hint", style: { color: "var(--mg-warn)" } }, t("modal.registryOffline")));
        }
        if (matchedPresets.length > 0) {
          nodes.push(
            el("div", { className: "mg-detail-label" }, t("modal.registryPresetsTitle", { count: matchedPresets.length })),
            el(
              "div",
              { className: "mg-stack", style: { gap: "6px" } },
              matchedPresets.map((p) => renderCatalogCard(p, t("modal.registryFeaturedBadge"))),
            ),
          );
        }
        if (curRemote.length > 0) {
          nodes.push(
            el("div", { className: "mg-detail-label", style: { marginTop: "4px" } }, t("modal.registryRemoteTitle", { count: curRemote.length })),
            el(
              "div",
              { className: "mg-stack", style: { gap: "6px" } },
              curRemote.map((item) => renderCatalogCard(item, t("modal.registryOfficialBadge"), "mg-badge mg-badge-api")),
            ),
          );
        }
        if (!curSmart && matchedPresets.length === 0 && curRemote.length === 0 && !modal.registrySearching) {
          nodes.push(el("div", { className: "mg-panel mg-hint" }, t("modal.registryEmpty")));
        }
        resultsBox.replaceChildren(...nodes);
      };

      searchInput.addEventListener("compositionstart", () => {
        modal.searchComposing = true;
      });
      searchInput.addEventListener("compositionend", (e) => {
        modal.searchComposing = false;
        modal.searchQuery = e.target.value;
        refreshSearchResultsDom();
        actions.scheduleRegistrySearch(modal, false, refreshSearchResultsDom);
      });
      searchInput.addEventListener("input", (e) => {
        modal.searchQuery = e.target.value;
        if (!modal.searchComposing) {
          refreshSearchResultsDom();
          actions.scheduleRegistrySearch(modal, false, refreshSearchResultsDom);
        }
      });

      refreshSearchResultsDom();

      body.append(
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.category")),
          makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
            draft.categoryId = v || null;
          }),
        ),
        el("div", { className: "mg-search-wrap" }, svgIcon("search", 14), searchInput),
        hotChipsBox,
        resultsBox,
      );
    } else if (mode === "json") {
      const communityUrl = String(state.locale ?? "").toLowerCase().startsWith("zh")
        ? "https://mcp.so/zh"
        : "https://mcp.so/";
      const jsonPreview = el("div", { className: "mg-json-preview", "aria-live": "polite" });
      const updateJsonPreview = (text) => {
        const trimmed = String(text ?? "").trim();
        if (!trimmed) {
          jsonPreview.textContent = "";
          jsonPreview.className = "mg-json-preview";
          return;
        }
        try {
          const parsed = parseMcpServersJson(trimmed);
          jsonPreview.className = "mg-json-preview is-ok";
          jsonPreview.textContent = t("modal.jsonIdentified", {
            count: parsed.length,
            names: parsed.map((item) => item.name).join(" · "),
          });
        } catch (err) {
          jsonPreview.className = "mg-json-preview is-err";
          jsonPreview.textContent = err instanceof Error ? err.message : String(err);
        }
      };
      updateJsonPreview(modal.jsonText || "");

      body.append(
        el(
          "div",
          { className: "mg-discovery-bar" },
          el(
            "div",
            { style: { minWidth: 0, flex: "1" } },
            el("strong", { style: { fontSize: "12px" } }, t("modal.mcpDiscoveryTitle")),
            el("div", { className: "mg-hint", style: { marginTop: "2px" } }, t("modal.mcpDiscoveryDesc")),
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            el(
              "a",
              {
                className: "mg-btn mg-btn-sm",
                href: "https://registry.modelcontextprotocol.io/",
                target: "_blank",
                rel: "noopener noreferrer",
                style: { textDecoration: "none" },
              },
              t("modal.mcpDiscoveryOfficial"),
              svgIcon("externalLink", 11),
            ),
            el(
              "a",
              {
                className: "mg-btn mg-btn-sm",
                href: communityUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                style: { textDecoration: "none" },
              },
              t("modal.mcpDiscoveryCommunity"),
              svgIcon("externalLink", 11),
            ),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.category")),
          makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
            draft.categoryId = v || null;
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.jsonPaste")),
          codeEditor({
            minHeight: "200px",
            value: modal.jsonText || "",
            dataset: { preserveFocus: "mcp-json-paste" },
            placeholder:
              '{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }\n  }\n}',
            onInput: (e) => {
              modal.jsonText = e.target.value;
              updateJsonPreview(modal.jsonText);
            },
          }),
        ),
        jsonPreview,
      );
    } else if (mode === "scan") {
      const scan = state.overview?.localScan || { candidates: [], excludedBuiltins: [], excludedLoopbacks: [] };
      const candidates = Array.isArray(scan.candidates) ? scan.candidates : [];
      const importable = candidates.filter((c) => !c.alreadyInGateway);
      const selectedSet = modal.scanSelected || new Set();

      body.append(
        el("div", { className: "mg-hint" }, t("modal.scanHint")),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.category")),
          makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
            draft.categoryId = v || null;
          }),
        ),
        el(
          "div",
          { className: "mg-detail-section-head", style: { marginTop: "2px" } },
          el(
            "span",
            { className: "mg-hint" },
            `${selectedSet.size} / ${importable.length}`,
          ),
          el(
            "div",
            { className: "mg-card-actions" },
            importable.length > 0
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => {
                      modal.scanSelected = new Set(importable.map((c) => c.candidateKey));
                      actions.rerender();
                    },
                  },
                  t("action.selectAll"),
                )
              : null,
            importable.length > 0
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => {
                      modal.scanSelected = new Set();
                      actions.rerender();
                    },
                  },
                  t("action.selectNone"),
                )
              : null,
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                disabled: Boolean(modal.busy),
                onClick: () => actions.refreshLocalScan(),
              },
              svgIcon("refresh", 12),
              t("action.refresh"),
            ),
          ),
        ),
      );

      if (candidates.length === 0) {
        body.append(el("div", { className: "mg-panel mg-hint" }, t("modal.scanEmpty")));
      } else {
        const scanList = el("div", { className: "mg-stack", style: { gap: "6px" } });
        for (const cand of candidates) {
          const checked = selectedSet.has(cand.candidateKey);
          const clientsText = (cand.presentIn || []).map((p) => p.targetName).join(", ");
          scanList.append(
            el(
              "label",
              {
                className: `mg-tool-row ${cand.alreadyInGateway ? "is-disabled" : ""}`,
                style: { cursor: cand.alreadyInGateway ? "default" : "pointer" },
              },
              el(
                "div",
                { style: { display: "flex", alignItems: "flex-start", gap: "9px", flex: "1", minWidth: 0 } },
                el("input", {
                  type: "checkbox",
                  checked: !cand.alreadyInGateway && checked,
                  disabled: Boolean(cand.alreadyInGateway),
                  style: { marginTop: "3px" },
                  onChange: (e) => {
                    if (e.target.checked) selectedSet.add(cand.candidateKey);
                    else selectedSet.delete(cand.candidateKey);
                    actions.rerender();
                  },
                }),
                el(
                  "div",
                  { style: { minWidth: 0, flex: "1" } },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el("span", { className: "mg-tool-name" }, cand.name),
                    el("span", { className: "mg-badge mg-badge-mcp" }, String(cand.transport || "stdio").toUpperCase()),
                    cand.alreadyInGateway
                      ? el("span", { className: "mg-badge mg-badge-ok" }, t("modal.scanAlreadyIn"))
                      : null,
                  ),
                  el("div", { className: "mg-tool-desc mg-mono" }, cand.preview || ""),
                  el("div", { className: "mg-hint", style: { marginTop: "2px" } }, t("modal.scanPresentIn", { clients: clientsText })),
                ),
              ),
            ),
          );
        }
        body.append(scanList);
      }

      if ((scan.excludedBuiltins || []).length > 0 || (scan.excludedLoopbacks || []).length > 0) {
        const notes = el("div", { className: "mg-stack", style: { gap: "6px", marginTop: "4px" } });
        if ((scan.excludedBuiltins || []).length > 0) {
          notes.append(
            el("div", { className: "mg-hint" }, t("modal.scanSkippedBuiltins", { count: scan.excludedBuiltins.length })),
            el(
              "div",
              { className: "mg-native-chips" },
              scan.excludedBuiltins.map((b) =>
                el("span", { className: "mg-badge" }, `${b.name} · ${b.vendor || "Built-in"}`),
              ),
            ),
          );
        }
        if ((scan.excludedLoopbacks || []).length > 0) {
          notes.append(
            el("div", { className: "mg-hint" }, t("modal.scanSkippedLoopbacks", { count: scan.excludedLoopbacks.length })),
          );
        }
        body.append(notes);
      }
    } else {
      body.append(
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.name")),
            el("input", {
              className: "mg-input",
              value: draft.name,
              placeholder: "e.g. github / filesystem",
              onInput: (e) => {
                draft.name = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.category")),
            makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
              draft.categoryId = v || null;
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.transport")),
            makeSelect(
              [
                { value: "http", label: "Streamable HTTP" },
                { value: "stdio", label: "stdio (Local Command)" },
                { value: "sse", label: "SSE (HTTP)" },
              ],
              draft.transport,
              (v) => {
                draft.transport = v;
                actions.rerender();
              },
            ),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.timeoutMs")),
            el("input", {
              className: "mg-input",
              type: "number",
              value: String(draft.timeoutMs ?? 20000),
              onInput: (e) => {
                draft.timeoutMs = Number(e.target.value) || 20000;
              },
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.description")),
          el("input", {
            className: "mg-input",
            value: draft.description,
            onInput: (e) => {
              draft.description = e.target.value;
            },
          }),
        ),
      );

      if (draft.transport === "stdio") {
        body.append(
          el(
            "div",
            { className: "mg-grid-2" },
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.command")),
              el("input", {
                className: "mg-input mg-mono",
                value: draft.command,
                placeholder: t("field.commandPlaceholder"),
                onPaste: (e) => {
                  const pasted = e.clipboardData?.getData("text") || "";
                  const parsed = parseSingleLineStdioCommand(pasted);
                  if (parsed) {
                    e.preventDefault();
                    draft.command = parsed.command;
                    draft.argsText = parsed.args.join("\n");
                    if (Object.keys(parsed.env).length > 0) {
                      const merged = { ...parseKeyValueLines(draft.envText, "="), ...parsed.env };
                      draft.envText = formatKeyValueLines(merged, "=");
                    }
                    actions.toast(t("toast.commandSplit"));
                    actions.rerender();
                  }
                },
                onInput: (e) => {
                  draft.command = e.target.value;
                },
              }),
            ),
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.cwd")),
              el("input", {
                className: "mg-input mg-mono",
                value: draft.cwd,
                placeholder: "/optional/path",
                onInput: (e) => {
                  draft.cwd = e.target.value;
                },
              }),
            ),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.args")),
            el("textarea", {
              className: "mg-textarea",
              value: draft.argsText,
              placeholder: "-y\n@modelcontextprotocol/server-memory",
              onInput: (e) => {
                draft.argsText = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.env")),
            el("textarea", {
              className: "mg-textarea",
              value: draft.envText,
              placeholder: "API_KEY=xxx",
              onInput: (e) => {
                draft.envText = e.target.value;
              },
            }),
          ),
        );
      } else {
        body.append(
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.url")),
            el("input", {
              className: "mg-input mg-mono",
              value: draft.url,
              placeholder: "https://example.com/mcp",
              onInput: (e) => {
                draft.url = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.headers")),
            el("textarea", {
              className: "mg-textarea",
              value: draft.headersText,
              placeholder: "Authorization: Bearer sk-...",
              onInput: (e) => {
                draft.headersText = e.target.value;
              },
            }),
          ),
        );
      }
    }

    const scanSelectedCount = modal.scanSelected ? modal.scanSelected.size : 0;
    box.append(
      header(draft.id ? t("modal.mcpEdit") : t("modal.mcpCreate")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, mode === "search" ? t("action.close") : t("action.cancel")),
        mode !== "search"
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: Boolean(modal.busy) || (mode === "scan" && scanSelectedCount === 0),
                onClick: () => {
                  if (mode === "json") {
                    actions.submitMcpJsonImport();
                  } else if (mode === "scan") {
                    actions.submitLocalMcpImport();
                  } else {
                    actions.submitMcpModal({
                      ...draft,
                      args: parseArgsInput(draft.argsText),
                      env: parseKeyValueLines(draft.envText, "="),
                      headers: parseKeyValueLines(draft.headersText, ":"),
                    });
                  }
                },
              },
              mode === "json"
                ? t("action.importJson")
                : mode === "scan"
                  ? t("modal.scanImportBtn", { count: scanSelectedCount })
                  : t("action.save"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  if (modal.type === "cli") {
    const draft = modal.draft;
    const preview = el("div", { className: "mg-hint", "aria-live": "polite" });
    const updatePreview = () => {
      try {
        const { required } = buildCliInputSchema(parseCliArgs(draft.argsText));
        preview.textContent = required.length ? t("cli.inputs", { names: required.join(", ") }) : t("cli.fixedArgs");
      } catch {
        preview.textContent = t("cli.invalidArgs");
      }
    };
    updatePreview();
    const field = (key, label, placeholder, options = {}) => {
      const { multiline = false, ...attrs } = options;
      const control = el(multiline ? "textarea" : "input", {
        className: multiline ? "mg-textarea" : "mg-input",
        "aria-label": t(label),
        value: draft[key],
        placeholder,
        onInput: (event) => {
          draft[key] = event.target.value;
          if (key === "argsText") updatePreview();
        },
        ...attrs,
      });
      return el("div", { className: "mg-field" }, el("label", {}, t(label)), control);
    };
    const category = makeSelect(categoryOptions(categories, t), draft.categoryId, (value) => {
      draft.categoryId = value || null;
    });
    category.setAttribute("aria-label", t("field.category"));
    const submit = () => {
      let args;
      try {
        args = parseCliArgs(draft.argsText);
        buildCliInputSchema(args);
      } catch {
        modal.error = t("cli.invalidArgs");
        actions.rerender();
        return;
      }
      if (draft.envText.split(/\r?\n/).some((line) => !/^\s*(?:$|#|[A-Za-z_]\w*\s*=)/.test(line))) {
        modal.error = t("cli.invalidEnv");
        actions.rerender();
        return;
      }
      actions.submitCustomTool({ ...draft, args, env: parseKeyValueLines(draft.envText) });
    };
    box.append(
      header(t(draft.id ? "modal.cliEdit" : "modal.cliCreate")),
      el(
        "div",
        { className: "mg-modal-body" },
        modal.error ? el("div", { className: "mg-error-box", role: "alert" }, modal.error) : null,
        el(
          "div",
          { className: "mg-grid-2" },
          field("name", "field.name", "echo_text"),
          el("div", { className: "mg-field" }, el("label", {}, t("field.category")), category),
        ),
        field("description", "field.description", t("cli.descriptionExample")),
        field("command", "cli.command", "printf", { className: "mg-input mg-mono" }),
        el(
          "div",
          { className: "mg-stack", style: { gap: "5px" } },
          field("argsText", "field.args", '["%s", "{text}"]', { multiline: true }),
          el("div", { className: "mg-hint" }, t("cli.argsHint")),
          preview,
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          field("cwd", "field.cwd", "~/project"),
          field("timeoutMs", "field.timeoutMs", "20000", { type: "number", min: 1000, max: 120000 }),
        ),
        field("envText", "field.env", "LANG=${LANG}", { multiline: true, style: { minHeight: "54px" } }),
        el("div", { className: "mg-hint" }, t("cli.review")),
        el(
          "label",
          { className: "mg-checkbox-row" },
          el("input", {
            type: "checkbox",
            checked: draft.enabled,
            onChange: (event) => {
              draft.enabled = event.target.checked;
              actions.rerender();
            },
          }),
          t("cli.enable"),
        ),
      ),
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          { type: "button", className: "mg-btn mg-btn-primary", disabled: modal.busy, onClick: submit },
          t(draft.enabled ? "cli.saveEnabled" : "action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- HTTP API CRUD + cURL Parser + OpenAPI Import ----------
  if (modal.type === "api") {
    const draft = modal.draft;
    const mode = modal.mode || "form";
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    if (!draft.id) {
      body.append(
        el(
          "div",
          { className: "mg-tabs-bar" },
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "form" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "form";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.apiTabForm"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "curl" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "curl";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.apiTabCurl"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "openapi" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "openapi";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.apiTabOpenApi"),
          ),
        ),
      );
    }

    if (mode === "curl") {
      body.append(
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.curlPaste")),
          el("textarea", {
            className: "mg-textarea",
            style: { minHeight: "150px" },
            value: modal.curlText || "",
            placeholder: 'curl -X POST "https://api.example.com/v1/search" \\\n  -H "Authorization: Bearer sk-..." \\\n  -H "Content-Type: application/json" \\\n  -d \'{"query":"codexhost","limit":5}\'',
            onInput: (e) => {
              modal.curlText = e.target.value;
            },
          }),
        ),
      );
    } else if (mode === "openapi") {
      body.append(
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.category")),
            makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
              draft.categoryId = v || null;
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.openApiBaseUrl")),
            el("input", {
              className: "mg-input mg-mono",
              value: modal.openApiBaseUrl || "",
              placeholder: "https://api.example.com",
              onInput: (e) => {
                modal.openApiBaseUrl = e.target.value;
              },
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.openApiPaste")),
          codeEditor({
            minHeight: "190px",
            value: modal.openApiText || "",
            dataset: { preserveFocus: "openapi-paste" },
            placeholder: '{"openapi":"3.0.0","servers":[{"url":"https://api.example.com"}],"paths":{...}}',
            onInput: (e) => {
              modal.openApiText = e.target.value;
            },
          }),
        ),
      );
    } else {
      body.append(
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.name")),
            el("input", {
              className: "mg-input mg-mono",
              value: draft.name,
              placeholder: "weather_forecast",
              onInput: (e) => {
                draft.name = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.category")),
            makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
              draft.categoryId = v || null;
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.method")),
            makeSelect(
              HTTP_METHODS.map((m) => ({ value: m, label: m })),
              draft.method,
              (v) => {
                draft.method = v;
              },
            ),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.authType")),
            makeSelect(
              AUTH_TYPES.map((a) => ({ value: a, label: a.toUpperCase() })),
              draft.auth.type,
              (v) => {
                draft.auth.type = v;
                actions.rerender();
              },
            ),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.url")),
          el("input", {
            className: "mg-input mg-mono",
            value: draft.url,
            placeholder: "https://api.example.com/v1/items/{id}",
            onInput: (e) => {
              draft.url = e.target.value;
            },
          }),
        ),
      );

      if (draft.auth.type === "bearer") {
        body.append(
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.authToken")),
            el("input", {
              className: "mg-input mg-mono",
              type: "password",
              value: draft.auth.token || "",
              onInput: (e) => {
                draft.auth.token = e.target.value;
              },
            }),
          ),
        );
      } else if (draft.auth.type === "apikey") {
        body.append(
          el(
            "div",
            { className: "mg-grid-2" },
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.authHeaderName")),
              el("input", {
                className: "mg-input mg-mono",
                value: draft.auth.headerName || "X-API-Key",
                onInput: (e) => {
                  draft.auth.headerName = e.target.value;
                },
              }),
            ),
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.authToken")),
              el("input", {
                className: "mg-input mg-mono",
                type: "password",
                value: draft.auth.token || "",
                onInput: (e) => {
                  draft.auth.token = e.target.value;
                },
              }),
            ),
          ),
        );
      } else if (draft.auth.type === "basic") {
        body.append(
          el(
            "div",
            { className: "mg-grid-2" },
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.authUser")),
              el("input", {
                className: "mg-input",
                value: draft.auth.username || "",
                onInput: (e) => {
                  draft.auth.username = e.target.value;
                },
              }),
            ),
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, t("field.authPass")),
              el("input", {
                className: "mg-input",
                type: "password",
                value: draft.auth.password || "",
                onInput: (e) => {
                  draft.auth.password = e.target.value;
                },
              }),
            ),
          ),
        );
      }

      body.append(
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.description")),
          el("input", {
            className: "mg-input",
            value: draft.description,
            placeholder: "Tell AI models when and how to call this API",
            onInput: (e) => {
              draft.description = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.queryParams")),
          el("input", {
            className: "mg-input mg-mono",
            value: draft.queryParamsText,
            placeholder: "city, lang",
            onInput: (e) => {
              draft.queryParamsText = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.headers")),
          el("textarea", {
            className: "mg-textarea",
            style: { minHeight: "56px" },
            value: draft.headersText,
            placeholder: "X-Custom-Header: value",
            onInput: (e) => {
              draft.headersText = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.inputSchema")),
          el("textarea", {
            className: "mg-textarea",
            style: { minHeight: "105px" },
            value: draft.inputSchemaText,
            onInput: (e) => {
              draft.inputSchemaText = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.bodyTemplate")),
          el("textarea", {
            className: "mg-textarea",
            style: { minHeight: "54px" },
            value: draft.bodyTemplate || "",
            placeholder: 'Optional, e.g. {"q": "{query}"}',
            onInput: (e) => {
              draft.bodyTemplate = e.target.value;
            },
          }),
        ),
      );
    }

    const primaryAction = () => {
      if (mode === "curl") {
        try {
          const parsed = parseCurlCommand(modal.curlText || "");
          draft.name = parsed.name;
          draft.description = parsed.description;
          draft.method = parsed.method;
          draft.url = parsed.url;
          draft.auth = { type: "none", ...(parsed.auth || {}) };
          draft.headersText = formatKeyValueLines(parsed.headers, ":");
          draft.queryParamsText = (parsed.queryParams || []).join(", ");
          draft.bodyTemplate = parsed.bodyTemplate || "";
          draft.inputSchemaText = JSON.stringify(parsed.inputSchema, null, 2);
          modal.mode = "form";
          modal.error = null;
          actions.rerender();
        } catch (err) {
          modal.error = err instanceof Error ? err.message : String(err);
          actions.rerender();
        }
        return;
      }
      if (mode === "openapi") {
        actions.submitOpenApiImport();
        return;
      }
      let schema;
      try {
        schema = draft.inputSchemaText.trim()
          ? JSON.parse(draft.inputSchemaText)
          : { type: "object", properties: {} };
      } catch {
        modal.error = t("error.invalidJson");
        actions.rerender();
        return;
      }
      actions.submitCustomTool({
        ...draft,
        headers: parseKeyValueLines(draft.headersText, ":"),
        queryParams: draft.queryParamsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        inputSchema: schema,
      });
    };

    box.append(
      header(draft.id ? t("modal.apiEdit") : t("modal.apiCreate")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy),
            onClick: primaryAction,
          },
          mode === "curl"
            ? t("action.parseCurl")
            : mode === "openapi"
              ? t("action.importOpenApi")
              : t("action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Per-Tool Override Modal ----------
  if (modal.type === "tool") {
    const draft = modal.draft;
    const isRssBuiltin = String(draft.toolId || "").startsWith("rss:builtin:");
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    body.append(
      el("div", { className: "mg-hint mg-mono" }, `${draft.toolId} (${draft.originalName})`),
      el(
        "label",
        { className: "mg-checkbox-row" },
        el("input", {
          type: "checkbox",
          checked: draft.enabled !== false,
          onChange: (e) => {
            draft.enabled = e.target.checked;
          },
        }),
        t("field.toolEnabled"),
      ),
      !isRssBuiltin
        ? el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.category")),
            makeSelect(categoryOptions(categories, t, true), draft.categoryId, (v) => {
              draft.categoryId = v;
            }),
          )
        : null,
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.toolAlias")),
        el("input", {
          className: "mg-input mg-mono",
          value: draft.alias,
          placeholder: draft.exposedName,
          onInput: (e) => {
            draft.alias = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.description")),
        el("textarea", {
          className: "mg-textarea",
          value: draft.description,
          placeholder: modal.defaultDescription || "",
          onInput: (e) => {
            draft.description = e.target.value;
          },
        }),
      ),
    );

    box.append(
      header(t("modal.toolEdit")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            onClick: () => actions.submitToolOverrideModal(),
          },
          t("action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- One-Click Copy Config Modal ----------
  if (modal.type === "copy") {
    const gw = state.overview?.gateway || {};
    const status = gw.status || {};
    const upstreams = state.overview?.upstreams || [];
    const rawScope = String(modal.categorySlug || "");
    const up = rawScope.startsWith("u:")
      ? upstreams.find((u) => u.id === rawScope.slice(2)) ?? null
      : null;
    const cat = !up && rawScope
      ? categories.find((c) => c.slug === rawScope) ?? null
      : null;
    const baseUrl = status.endpointUrl || buildGatewayBaseUrl(gw.host, gw.port);
    const endpointUrl = up
      ? `${baseUrl}/u/${encodeURIComponent(slugify(up.name, up.id))}`
      : cat
        ? `${baseUrl}/c/${encodeURIComponent(cat.slug)}`
        : baseUrl;
    const snippets = buildClientSnippets({
      endpointUrl,
      token: gw.token,
      authEnabled: gw.authEnabled,
      serverName: gw.serverName,
      category: cat,
      upstream: up,
      rootMode: gw.rootMode,
      categories,
      enabledToolCount: state.overview?.enabledToolCount || 0,
    });

    const formatKey = modal.format || "claudeCode";
    const formatList = [
      { key: "claudeCode", label: t("targets.formatClaudeCode") },
      { key: "codexToml", label: t("targets.formatCodexToml") },
      { key: "httpJson", label: t("targets.formatHttpJson") },
      { key: "claudeDesktop", label: t("targets.formatClaudeDesktop") },
      { key: "groupPrompt", label: t("targets.formatGroupPrompt") },
    ];
    const snippetText = snippets[formatKey] || snippets.httpJson;

    const scopeOptions = [
      { value: "", label: t("targets.scopeAll") },
      ...categories.map((c) => ({
        value: c.slug,
        label: t("targets.scopeCategory", { name: c.name, slug: c.slug }),
      })),
      ...upstreams.map((item) => ({
        value: `u:${item.id}`,
        label: t("targets.scopeUpstream", { name: item.name, slug: slugify(item.name, item.id) }),
      })),
    ];

    const body = el(
      "div",
      { className: "mg-modal-body" },
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("targets.scopeLabel")),
        makeSelect(scopeOptions, modal.categorySlug || "", (v) => {
          modal.categorySlug = v || null;
          actions.rerender();
        }),
      ),
      el(
        "div",
        { className: "mg-tabs-bar" },
        formatList.map((fmt) =>
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${formatKey === fmt.key ? "is-active" : ""}`,
              onClick: () => {
                modal.format = fmt.key;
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
        el("pre", { className: "mg-code-pre" }, snippetText),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary mg-btn-sm mg-code-copy",
            onClick: async () => {
              await copyToClipboard(snippetText);
              actions.toast(t("action.copied"));
            },
          },
          svgIcon("copy", 13),
          t("action.copy"),
        ),
      ),
    );

    box.append(
      header(t("modal.copyTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
      ),
    );
    return backdrop;
  }

  // ---------- AI Target CRUD Modal ----------
  if (modal.type === "target") {
    const draft = modal.draft;
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    const scopeOptions = [
      { value: "", label: t("targets.scopeAll") },
      ...categories.map((c) => ({
        value: c.slug,
        label: t("targets.scopeCategory", { name: c.name, slug: c.slug }),
      })),
    ];

    body.append(
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.targetName")),
        el("input", {
          className: "mg-input",
          value: draft.name,
          disabled: Boolean(draft.builtin),
          placeholder: "e.g. Windsurf / Team Agent",
          onInput: (e) => {
            draft.name = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.targetPath")),
        el("input", {
          className: "mg-input mg-mono",
          value: draft.path,
          placeholder: "~/.my-ai/mcp.json",
          onInput: (e) => {
            draft.path = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-grid-2" },
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.targetFormat")),
          makeSelect(
            [
              { value: "json-mcp-servers", label: "JSON (mcpServers)" },
              { value: "json-antigravity", label: "JSON (Antigravity serverUrl)" },
              { value: "json-copilot", label: "JSON (GitHub Copilot CLI)" },
              { value: "json-servers", label: "JSONC (VS Code servers)" },
              { value: "json-mcp-remote", label: "JSON (Claude Desktop mcp-remote)" },
              { value: "json-opencode", label: "JSON (OpenCode mcp)" },
              { value: "json-zcode", label: "JSON (ZCode mcp.servers)" },
              { value: "codex-toml", label: "TOML (Codex / Grok mcp_servers)" },
              { value: "hermes-yaml", label: "YAML (Hermes mcp_servers)" },
              { value: "dsh-cordis-yaml", label: "YAML (DeepSeek Cordis mcp-manager)" },
            ],
            draft.format,
            (v) => {
              draft.format = v;
            },
            Boolean(draft.builtin),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.targetServerName")),
          el("input", {
            className: "mg-input mg-mono",
            value: draft.serverName,
            placeholder: "mcp-gateway",
            onInput: (e) => {
              draft.serverName = e.target.value;
            },
          }),
        ),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.targetScope")),
        makeSelect(scopeOptions, draft.categorySlug || "", (v) => {
          draft.categorySlug = v || null;
        }),
      ),
    );

    box.append(
      header(draft.id ? t("modal.targetEdit") : t("modal.targetCreate")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            onClick: () => actions.submitTargetModal(),
          },
          t("action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Smart Quick Import Modal (Local Extractor + Zero-Config CodexHost Session) ----------
  if (modal.type === "smart-import") {
    const sessionInfo = modal.sessionInfo || { available: false, harnesses: [], message: "" };
    const harnesses = Array.isArray(sessionInfo.harnesses) ? sessionInfo.harnesses : [];
    const activeJob = modal.sessionJob || null;
    const isSessionRunning = Boolean(modal.busy && modal.busyMode === "session");
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    const sessionStartBtn = el(
      "button",
      {
        type: "button",
        className: "mg-btn mg-btn-primary",
        disabled: Boolean(modal.busy),
        onClick: () => actions.startSmartImportSession(),
      },
      svgIcon("sparkles", 13),
      isSessionRunning ? t("smart.sessionRunning") : t("smart.analyzeSession"),
    );

    const actionRowChildren = [];
    if (harnesses.length > 0) {
      const chosenHarnessId = String(modal.selectedHarnessId || sessionInfo.defaultHarnessId || harnesses[0].id || "");
      const agentSelect = el(
        "select",
        {
          className: "mg-select",
          "aria-label": t("smart.sessionAgentLabel"),
          disabled: Boolean(modal.busy),
          onChange: (e) => {
            modal.selectedHarnessId = e.target.value;
          },
        },
        harnesses.map((h) =>
          el(
            "option",
            {
              value: h.id,
              selected: String(h.id) === chosenHarnessId,
            },
            h.name || h.id,
          ),
        ),
      );
      agentSelect.value = chosenHarnessId;
      actionRowChildren.push(el("div", { className: "mg-session-group" }, sessionStartBtn, agentSelect));
    } else {
      actionRowChildren.push(sessionStartBtn);
    }

    actionRowChildren.push(
      el(
        "button",
        {
          type: "button",
          className: "mg-btn",
          disabled: Boolean(modal.busy),
          onClick: () => actions.runSmartImportLocal(),
        },
        svgIcon("search", 13),
        modal.busy && modal.busyMode === "local" ? t("smart.analyzing") : t("smart.analyzeLocal"),
      ),
    );

    body.append(
      el("div", { className: "mg-hint" }, t("smart.hint")),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("field.category")),
        makeSelect(categoryOptions(categories, t), modal.categoryId, (v) => {
          modal.categoryId = v || null;
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("smart.inputLabel")),
        el("textarea", {
          className: "mg-textarea",
          style: { minHeight: "130px" },
          value: modal.inputText || "",
          disabled: Boolean(modal.busy),
          dataset: { preserveFocus: "smart-import-input" },
          placeholder: t("smart.inputPlaceholder"),
          onInput: (e) => {
            modal.inputText = e.target.value;
          },
        }),
      ),
      el("div", { className: "mg-smart-actions" }, ...actionRowChildren),
    );

    // Subtle status bar for zero-config CodexHost session bridge (no API gateway form!)
    if (sessionInfo.available) {
      body.append(el("div", { className: "mg-hint" }, t("smart.sessionReadyHint")));
    } else if (!modal.sessionInfoLoading) {
      body.append(
        el(
          "div",
          { className: "mg-session-notice" },
          el(
            "div",
            { style: { flex: "1", minWidth: 0 } },
            el("strong", { style: { fontSize: "12px" } }, t("smart.sessionUnavailableTitle")),
            sessionInfo.message
              ? el("div", { className: "mg-hint", style: { marginTop: "2px" } }, sessionInfo.message)
              : null,
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm",
              disabled: Boolean(modal.busy),
              onClick: () => actions.refreshSmartSessionInfo(),
            },
            svgIcon("refresh", 12),
            t("smart.sessionRetryDetect"),
          ),
        ),
      );
    }

    // Active CodexHost parsing session live progress panel
    if (isSessionRunning) {
      const elapsedSec = activeJob ? Math.max(0, Math.round((activeJob.elapsedMs || 0) / 1000)) : 0;
      const agentLabel = activeJob?.harnessName || activeJob?.harnessId || "CodexHost";
      body.append(
        el(
          "div",
          { className: "mg-panel mg-session-box" },
          el(
            "div",
            { className: "mg-card-top" },
            el(
              "div",
              { className: "mg-card-title-row" },
              el("span", { className: "mg-pulse-dot" }),
              el(
                "strong",
                { style: { fontSize: "12.5px" } },
                activeJob
                  ? t("smart.sessionWorking", { agent: agentLabel, sec: elapsedSec })
                  : t("smart.sessionStarting"),
              ),
            ),
            el(
              "div",
              { className: "mg-card-actions" },
              activeJob?.threadId && actions.canOpenSessionThread?.()
                ? el(
                    "button",
                    {
                      type: "button",
                      className: "mg-btn mg-btn-sm",
                      onClick: () => {
                        void actions.openSessionThread(activeJob.threadId, activeJob.deepLink || "");
                      },
                    },
                    svgIcon("externalLink", 12),
                    t("smart.sessionOpenThread"),
                  )
                : null,
              activeJob?.deepLink
                ? el(
                    "button",
                    {
                      type: "button",
                      className: "mg-btn mg-btn-sm",
                      onClick: async () => {
                        await copyToClipboard(activeJob.deepLink);
                        actions.toast(t("action.copied"));
                      },
                    },
                    svgIcon("copy", 12),
                    t("smart.sessionCopyLink"),
                  )
                : null,
              el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-danger mg-btn-sm",
                  onClick: () => actions.cancelSmartImportSession(),
                },
                t("smart.sessionCancel"),
              ),
            ),
          ),
          activeJob?.progress
            ? el("div", { className: "mg-hint mg-mono", style: { marginTop: "6px" } }, activeJob.progress)
            : null,
          activeJob?.pendingQuestion
            ? el(
                "div",
                { className: "mg-hint", style: { marginTop: "6px", color: "var(--mg-warn)" } },
                t("smart.sessionPendingQuestion"),
                Array.isArray(activeJob.pendingQuestions) && activeJob.pendingQuestions.length > 0
                  ? ` — ${activeJob.pendingQuestions[0]}`
                  : "",
              )
            : null,
        ),
      );
    }

    const res = modal.result;
    if (res) {
      body.append(
        el(
          "div",
          { className: "mg-panel", style: { padding: "10px 12px" } },
          el(
            "div",
            { className: "mg-card-top", style: { alignItems: "center" } },
            el("span", {}, res.summary || ""),
            res.mode === "codexhost-session"
              ? el(
                  "div",
                  { className: "mg-card-actions" },
                  el(
                    "span",
                    { className: "mg-badge mg-badge-ok" },
                    t("smart.sessionDoneTag", { agent: res.harnessName || res.harnessId || "CodexHost" }),
                  ),
                  res.threadId && actions.canOpenSessionThread?.()
                    ? el(
                        "button",
                        {
                          type: "button",
                          className: "mg-btn mg-btn-sm",
                          onClick: () => {
                            void actions.openSessionThread(res.threadId, res.deepLink || "");
                          },
                        },
                        svgIcon("externalLink", 11),
                        t("smart.sessionOpenThread"),
                      )
                    : null,
                  res.deepLink
                    ? el(
                        "button",
                        {
                          type: "button",
                          className: "mg-btn mg-btn-sm",
                          onClick: async () => {
                            await copyToClipboard(res.deepLink);
                            actions.toast(t("action.copied"));
                          },
                        },
                        svgIcon("copy", 11),
                        t("smart.sessionCopyLink"),
                      )
                    : null,
                )
              : null,
          ),
        ),
      );

      // Placeholder quick-fill wizard
      if (Array.isArray(res.placeholders) && res.placeholders.length > 0) {
        const phBox = el(
          "div",
          { className: "mg-panel mg-stack", style: { gap: "8px", padding: "12px" } },
          el("strong", { style: { fontSize: "12.5px" } }, t("smart.placeholdersTitle")),
        );
        for (const ph of res.placeholders) {
          phBox.append(
            el(
              "div",
              { className: "mg-field" },
              el("label", {}, ph.label),
              el("input", {
                className: "mg-input mg-mono",
                value: modal.placeholderValues[ph.id] ?? "",
                dataset: { preserveFocus: `smart-ph-${ph.id}` },
                placeholder: ph.currentValue || "Enter your API key or token...",
                onInput: (e) => {
                  modal.placeholderValues[ph.id] = e.target.value;
                },
              }),
            ),
          );
        }
        body.append(phBox);
      }

      // Extracted items selectable checklist
      const upstreams = res.upstreams || [];
      const apis = res.apis || [];
      const feeds = res.feeds || [];
      if (upstreams.length + apis.length + feeds.length === 0) {
        body.append(el("div", { className: "mg-hint" }, t("smart.emptyResultHint")));
      }
      if (upstreams.length + apis.length + feeds.length > 0) {
        const listBox = el(
          "div",
          { className: "mg-stack", style: { gap: "6px" } },
          el("strong", { style: { fontSize: "12.5px" } }, t("smart.extractedTitle")),
        );
        upstreams.forEach((up, idx) => {
          const key = `mcp:${idx}`;
          const checked = modal.selectedKeys.has(key);
          listBox.append(
            el(
              "label",
              { className: "mg-tool-row", style: { cursor: "pointer" } },
              el(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "8px", flex: "1", minWidth: 0 } },
                el("input", {
                  type: "checkbox",
                  checked,
                  onChange: (e) => {
                    if (e.target.checked) modal.selectedKeys.add(key);
                    else modal.selectedKeys.delete(key);
                    actions.rerender();
                  },
                }),
                el(
                  "div",
                  { style: { minWidth: 0 } },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el("span", { className: "mg-tool-name" }, up.name),
                    el("span", { className: "mg-badge mg-badge-mcp" }, `MCP · ${up.transport.toUpperCase()}`),
                  ),
                  el(
                    "div",
                    { className: "mg-tool-desc mg-mono" },
                    up.transport === "stdio" ? `${up.command} ${(up.args || []).join(" ")}` : up.url,
                  ),
                ),
              ),
            ),
          );
        });

        apis.forEach((apiItem, idx) => {
          const key = `api:${idx}`;
          const checked = modal.selectedKeys.has(key);
          listBox.append(
            el(
              "label",
              { className: "mg-tool-row", style: { cursor: "pointer" } },
              el(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "8px", flex: "1", minWidth: 0 } },
                el("input", {
                  type: "checkbox",
                  checked,
                  onChange: (e) => {
                    if (e.target.checked) modal.selectedKeys.add(key);
                    else modal.selectedKeys.delete(key);
                    actions.rerender();
                  },
                }),
                el(
                  "div",
                  { style: { minWidth: 0 } },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el("span", { className: "mg-tool-name" }, apiItem.name),
                    el("span", { className: "mg-badge mg-badge-api" }, "API"),
                    el("span", { className: "mg-badge mg-badge-method" }, apiItem.method),
                  ),
                  el("div", { className: "mg-tool-desc mg-mono" }, apiItem.url),
                ),
              ),
            ),
          );
        });

        feeds.forEach((feedItem, idx) => {
          const key = `rss:${idx}`;
          const checked = modal.selectedKeys.has(key);
          listBox.append(
            el(
              "label",
              { className: "mg-tool-row", style: { cursor: "pointer" } },
              el(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "8px", flex: "1", minWidth: 0 } },
                el("input", {
                  type: "checkbox",
                  checked,
                  onChange: (e) => {
                    if (e.target.checked) modal.selectedKeys.add(key);
                    else modal.selectedKeys.delete(key);
                    actions.rerender();
                  },
                }),
                el(
                  "div",
                  { style: { minWidth: 0 } },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el("span", { className: "mg-tool-name" }, feedItem.name),
                    el("span", { className: "mg-badge mg-badge-rss" }, "RSS"),
                  ),
                  el("div", { className: "mg-tool-desc mg-mono" }, feedItem.url),
                ),
              ),
            ),
          );
        });
        body.append(listBox);
      }
    }

    const selectedCount = modal.selectedKeys ? modal.selectedKeys.size : 0;
    box.append(
      header(t("smart.modalTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        selectedCount > 0
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: Boolean(modal.busy),
                onClick: () => actions.commitSmartImport(),
              },
              svgIcon("check", 13),
              t("smart.commitBtn", { count: selectedCount }),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- OAuth 2.1 Real-Time Browser Authorization Modal ----------
  if (modal.type === "oauth") {
    const body = el("div", { className: "mg-modal-body" });
    body.append(
      el(
        "div",
        { className: "mg-card-title-row" },
        el("strong", {}, modal.upstream.name),
        el("span", { className: "mg-badge mg-mono" }, modal.upstream.url),
      ),
    );
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    if (modal.step === "waiting" && modal.authorizeUrl && isSafeOAuthUrl(modal.authorizeUrl)) {
      body.append(
        el("div", { className: "mg-panel", style: { padding: "12px" } }, t("oauth.waiting")),
        el(
          "div",
          { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          el(
            "a",
            {
              href: modal.authorizeUrl,
              target: "_blank",
              rel: "noopener noreferrer",
              className: "mg-btn mg-btn-primary",
              style: { textDecoration: "none" },
            },
            svgIcon("lock", 13),
            t("oauth.openBrowser"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn",
              onClick: async () => {
                await copyToClipboard(modal.authorizeUrl);
                actions.toast(t("action.copied"));
              },
            },
            svgIcon("copy", 13),
            t("oauth.copyUrl"),
          ),
        ),
        modal.redirectUri
          ? el("div", { className: "mg-hint mg-mono" }, `Callback: ${modal.redirectUri}`)
          : null,
      );
    } else if (modal.step === "manual-client") {
      const formatFixedUri = (port) => `http://127.0.0.1:${port || 43980}/oauth/callback`;
      const fixedUriInput = el("input", {
        className: "mg-input mg-mono",
        readOnly: true,
        value: formatFixedUri(modal.callbackPort),
      });
      body.append(
        el("div", { className: "mg-hint" }, t("oauth.dcrFallbackTitle")),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("oauth.redirectUriHint")),
          el(
            "div",
            { style: { display: "flex", gap: "8px" } },
            fixedUriInput,
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-sm",
                onClick: async () => {
                  await copyToClipboard(fixedUriInput.value);
                  actions.toast(t("action.copied"));
                },
              },
              svgIcon("copy", 12),
              t("action.copy"),
            ),
          ),
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("oauth.clientId")),
            el("input", {
              className: "mg-input mg-mono",
              value: modal.clientId || "",
              onInput: (e) => {
                modal.clientId = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("oauth.callbackPort")),
            el("input", {
              className: "mg-input mg-mono",
              type: "number",
              value: String(modal.callbackPort || 43980),
              onInput: (e) => {
                modal.callbackPort = Number(e.target.value) || 43980;
                fixedUriInput.value = formatFixedUri(modal.callbackPort);
              },
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("oauth.clientSecret")),
            el("input", {
              className: "mg-input mg-mono",
              type: "password",
              value: modal.clientSecret || "",
              onInput: (e) => {
                modal.clientSecret = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("oauth.scope")),
            el("input", {
              className: "mg-input mg-mono",
              value: modal.scope || "",
              placeholder: "optional",
              onInput: (e) => {
                modal.scope = e.target.value;
              },
            }),
          ),
        ),
      );
    } else {
      body.append(el("div", { className: "mg-hint" }, t("smart.analyzing")));
    }

    box.append(
      header(t("oauth.modalTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        modal.step === "manual-client"
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: Boolean(modal.busy),
                onClick: () => actions.startOAuthFlow(),
              },
              svgIcon("lock", 13),
              t("oauth.startBtn"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- Discovered Tools & Probe Result Drawer ----------
  if (modal.type === "tools-drawer") {
    const upstream = (state.overview?.upstreams || []).find((u) => u.id === modal.upstreamId);
    const allTools = state.overview?.tools || [];
    const relatedTools = upstream
      ? allTools.filter((tool) => tool.sourceType === "mcp" && tool.sourceId === upstream.id)
      : [];
    const catById = new Map(categories.map((c) => [c.id, c]));
    const oauthInfo = upstream ? state.overview?.oauthStatusByUpstream?.[upstream.id] || null : null;
    const isRemote = upstream && upstream.transport !== "stdio";
    const needsAuth = isRemote && Boolean(upstream.authRequired) && !oauthInfo?.authorized;
    const probing = upstream && (state.probingIds.has(upstream.id) || (state.batchProbing && upstream.enabled !== false));

    const body = el("div", { className: "mg-modal-body" });
    if (upstream) {
      const endpointText =
        upstream.transport === "stdio"
          ? `${upstream.command} ${(upstream.args || []).join(" ")}`.trim()
          : upstream.url;
      body.append(
        el(
          "div",
          { className: "mg-panel mg-stack", style: { gap: "6px", padding: "11px 12px" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("strong", { style: { fontSize: "13.5px" } }, upstream.name),
            el("span", { className: "mg-badge mg-badge-mcp" }, upstream.transport.toUpperCase()),
            upstream.lastProbeError
              ? el("span", { className: "mg-badge mg-badge-err" }, t("catalog.toolsDrawerStatusErr"))
              : upstream.lastProbedAt
                ? el("span", { className: "mg-badge mg-badge-ok" }, t("catalog.toolsDrawerStatusOk", { count: relatedTools.length }))
                : el("span", { className: "mg-badge" }, t("catalog.toolsDrawerStatusUntested")),
          ),
          el("div", { className: "mg-card-endpoint" }, endpointText),
          upstream.lastProbeError
            ? el("div", { className: "mg-error-box", style: { marginTop: "4px" } }, upstream.lastProbeError)
            : null,
        ),
      );
    }

    if (relatedTools.length === 0) {
      const empty = upstream?.lastProbedAt && !upstream.lastProbeError;
      body.append(el("div", { className: "mg-panel mg-hint" }, t(empty ? "catalog.emptyTools" : "catalog.toolsDrawerEmpty")));
    } else {
      const enabledToolTokens = relatedTools
        .filter((item) => item.enabled)
        .reduce((sum, item) => sum + (item.estimatedTokens || 0), 0);
      const disabledToolTokens = relatedTools
        .filter((item) => !item.enabled)
        .reduce((sum, item) => sum + (item.estimatedTokens || 0), 0);
      const hasDisabledOverride = relatedTools.some((item) => item.overrideEnabled === false);

      body.append(
        el(
          "div",
          { className: "mg-detail-section-head" },
          el(
            "span",
            { className: "mg-hint" },
            t("catalog.tokenSummary", { enabled: enabledToolTokens, saved: disabledToolTokens }),
          ),
          hasDisabledOverride && upstream
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm mg-btn-ghost",
                  onClick: () => actions.enableAllUpstreamTools(upstream.id),
                },
                t("catalog.enableAllUpstream", { count: relatedTools.length }),
              )
            : null,
        ),
      );

      const matches = filterTools(relatedTools, modal.toolQuery || "");
      const lastPage = Math.max(0, Math.ceil(matches.length / TOOL_PAGE_SIZE) - 1);
      const page = Math.min(modal.toolPage || 0, lastPage);
      const start = page * TOOL_PAGE_SIZE;
      const changePage = (nextPage) => {
        modal.toolPage = nextPage;
        body.scrollTop = 0;
        actions.rerender();
      };
      const updateQuery = (event) => {
        modal.toolQuery = event.target.value;
        if (!event.isComposing) changePage(0);
      };
      body.append(
        el("div", { className: "mg-search-wrap", style: { flex: "none" } },
          svgIcon("search", 14),
          el("input", {
            type: "search",
            className: "mg-input mg-search-input",
            placeholder: t("catalog.searchTools"),
            "aria-label": t("catalog.searchTools"),
            dataset: { preserveFocus: "drawer-tool-search" },
            value: modal.toolQuery || "",
            onInput: updateQuery,
            onCompositionend: updateQuery,
          }),
        ),
        el("div", { className: "mg-detail-section-head" },
          el("span", { className: "mg-hint", "aria-live": "polite" }, matches.length
            ? t("catalog.toolRange", { first: start + 1, last: Math.min(start + TOOL_PAGE_SIZE, matches.length), total: matches.length })
            : t("catalog.noMatchingTools")),
          lastPage > 0 ? el("div", { className: "mg-card-actions" },
            el("button", { type: "button", className: "mg-btn mg-btn-sm", disabled: page === 0, onClick: () => changePage(page - 1) }, t("action.previousPage")),
            el("button", { type: "button", className: "mg-btn mg-btn-sm", disabled: page === lastPage, onClick: () => changePage(page + 1) }, t("action.nextPage")),
          ) : null,
        ),
      );

      const list = el("div", { className: "mg-tool-rows", style: { marginTop: "0" } });
      for (const tool of matches.slice(start, start + TOOL_PAGE_SIZE)) {
        const toolCat = tool.categoryId ? catById.get(tool.categoryId) : null;
        list.append(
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
                tool.annotations?.destructiveHint === true
                  ? el("span", { className: "mg-badge mg-badge-err" }, t("catalog.badgeDestructive"))
                  : tool.annotations?.readOnlyHint === true
                    ? el("span", { className: "mg-badge mg-badge-readonly" }, t("catalog.badgeReadOnly"))
                    : null,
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
                  onClick: () => actions.toggleToolEnabled(tool),
                },
                el("span", { className: "mg-switch-thumb" }),
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm",
                  onClick: () => {
                    actions.closeModal();
                    actions.openPlaygroundForTool(tool);
                  },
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
      body.append(list);
    }

    box.append(
      header(t("catalog.toolsDrawerTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
        upstream && needsAuth
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn",
                onClick: () => actions.openOAuthModal(upstream),
              },
              svgIcon("lock", 12),
              t("oauth.signIn"),
            )
          : null,
        upstream
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: probing,
                onClick: () => actions.probeUpstream(upstream.id),
              },
              svgIcon("refresh", 12),
              probing ? t("action.probing") : t("catalog.probeAgain"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- Native AI Target Raw Config Read-Only Drawer ----------
  if (modal.type === "raw-config") {
    const body = el("div", { className: "mg-modal-body" });
    body.append(
      el(
        "div",
        { className: "mg-card-title-row" },
        el("strong", {}, modal.targetName || ""),
        el("span", { className: "mg-badge mg-mono" }, modal.format || ""),
      ),
      el("div", { className: "mg-detail-path mg-mono" }, ...pathText(modal.path || "")),
    );
    if (modal.truncated) {
      body.append(el("div", { className: "mg-hint", style: { color: "var(--mg-warn)" } }, t("modal.rawConfigTruncated")));
    }
    if (!modal.exists) {
      body.append(el("div", { className: "mg-panel mg-hint" }, t("modal.rawConfigMissing")));
    } else {
      body.append(
        codeEditor({
          readOnly: true,
          minHeight: "380px",
          value: modal.rawText || "",
        }),
      );
    }

    box.append(
      header(t("modal.rawConfigTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        modal.exists
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn",
                onClick: async () => {
                  await copyToClipboard(modal.rawText || "");
                  actions.toast(t("action.copied"));
                },
              },
              svgIcon("copy", 12),
              t("action.copy"),
            )
          : null,
        el("button", { type: "button", className: "mg-btn mg-btn-primary", onClick: close }, t("action.close")),
      ),
    );
    return backdrop;
  }

  // ---------- Backup Snapshot Read-Only Preview Drawer ----------
  if (modal.type === "backup-preview") {
    const body = el("div", { className: "mg-modal-body" });
    body.append(
      el(
        "div",
        { className: "mg-card-title-row" },
        el("strong", {}, modal.targetName || ""),
        modal.createdAt ? el("span", { className: "mg-badge" }, formatShortTime(modal.createdAt)) : null,
        modal.bytes ? el("span", { className: "mg-badge mg-mono" }, `${modal.bytes} B`) : null,
      ),
      el("div", { className: "mg-detail-path mg-mono" }, ...pathText(modal.targetPath || "")),
    );
    if (modal.truncated) {
      body.append(el("div", { className: "mg-hint", style: { color: "var(--mg-warn)" } }, t("modal.rawConfigTruncated")));
    }
    body.append(
      codeEditor({
        readOnly: true,
        minHeight: "360px",
        value: modal.rawText || "",
      }),
    );

    box.append(
      header(t("modal.backupPreviewTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el(
          "button",
          {
            type: "button",
            className: "mg-btn",
            onClick: async () => {
              await copyToClipboard(modal.rawText || "");
              actions.toast(t("action.copied"));
            },
          },
          svgIcon("copy", 12),
          t("action.copy"),
        ),
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            onClick: () => {
              actions.confirmRestoreBackup({
                id: modal.backupId,
                targetName: modal.targetName,
                targetPath: modal.targetPath,
              });
            },
          },
          t("modal.backupRestoreNow"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- RSS Feed CRUD + Curated Presets + OPML Import/Export Drawer ----------
  if (modal.type === "feed") {
    const draft = modal.draft;
    const mode = modal.mode || (draft.id ? "form" : "presets");
    const body = el("div", { className: "mg-modal-body" });
    if (modal.error) body.append(el("div", { className: "mg-error-box" }, modal.error));

    if (!draft.id) {
      body.append(
        el(
          "div",
          { className: "mg-tabs-bar" },
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "presets" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "presets";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.feedTabPresets"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "form" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "form";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.feedTabForm"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-tab-pill ${mode === "opml" ? "is-active" : ""}`,
              onClick: () => {
                modal.mode = "opml";
                modal.error = null;
                actions.rerender();
              },
            },
            t("modal.feedTabOpml"),
          ),
        ),
      );
    }

    if (mode === "presets") {
      const isZh = String(state.locale ?? "").toLowerCase().startsWith("zh");
      const allPresets = Array.isArray(state.overview?.rssPresets) ? state.overview.rssPresets : [];
      const resultsBox = el("div", { className: "mg-stack", style: { gap: "6px" } });
      const searchInput = el("input", {
        type: "text",
        className: "mg-input mg-search-input",
        value: modal.presetQuery || "",
        placeholder: t("modal.feedPresetsPlaceholder"),
        dataset: { preserveFocus: "rss-presets-search" },
      });

      const refreshPresetList = () => {
        const ql = String(modal.presetQuery ?? "").trim().toLowerCase();
        const matched = !ql
          ? allPresets
          : allPresets.filter((p) => {
              const desc = `${p.description?.en || ""} ${p.description?.["zh-CN"] || ""}`;
              return `${p.id} ${p.name} ${p.url} ${(p.tags || []).join(" ")} ${desc}`.toLowerCase().includes(ql);
            });
        if (matched.length === 0) {
          resultsBox.replaceChildren(el("div", { className: "mg-panel mg-hint" }, t("modal.feedPresetsEmpty")));
          return;
        }
        resultsBox.replaceChildren(
          ...matched.map((item) => {
            const desc =
              typeof item.description === "string"
                ? item.description
                : isZh
                  ? item.description?.["zh-CN"] || item.description?.en || ""
                  : item.description?.en || item.description?.["zh-CN"] || "";
            return el(
              "div",
              { className: "mg-preset-card" },
              el(
                "div",
                { style: { minWidth: 0, flex: "1" } },
                el(
                  "div",
                  { className: "mg-card-title-row" },
                  el("strong", { style: { fontSize: "12.5px" } }, item.name),
                  el("span", { className: "mg-badge mg-badge-rss" }, item.redditJsonMode ? "REDDIT · RSS" : "RSS"),
                  ...(item.tags || []).slice(0, 2).map((tag) => el("span", { className: "mg-badge" }, `#${tag}`)),
                ),
                desc ? el("div", { className: "mg-tool-desc", style: { marginTop: "3px" } }, desc) : null,
                el("div", { className: "mg-card-endpoint", style: { marginTop: "3px" } }, item.url),
              ),
              el(
                "div",
                { className: "mg-card-actions", style: { flexShrink: 0 } },
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm",
                    disabled: Boolean(modal.busy),
                    onClick: () => actions.applyRssPresetToForm(modal, item),
                  },
                  t("action.usePreset"),
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-primary mg-btn-sm",
                    disabled: Boolean(modal.busy),
                    onClick: () => actions.quickAddRssPreset(modal, item),
                  },
                  svgIcon("plus", 12),
                  t("action.quickAdd"),
                ),
              ),
            );
          }),
        );
      };

      searchInput.addEventListener("compositionstart", () => {
        modal.presetComposing = true;
      });
      searchInput.addEventListener("compositionend", (e) => {
        modal.presetComposing = false;
        modal.presetQuery = e.target.value;
        refreshPresetList();
      });
      searchInput.addEventListener("input", (e) => {
        modal.presetQuery = e.target.value;
        if (!modal.presetComposing) refreshPresetList();
      });
      refreshPresetList();

      body.append(
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.category")),
          makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
            draft.categoryId = v || null;
          }),
        ),
        el("div", { className: "mg-search-wrap" }, svgIcon("search", 14), searchInput),
        resultsBox,
      );
    } else if (mode === "opml") {
      const opmlPreview = el("div", { className: "mg-json-preview", "aria-live": "polite" });
      const updateOpmlPreview = (text) => {
        const trimmed = String(text ?? "").trim();
        if (!trimmed) {
          opmlPreview.textContent = "";
          opmlPreview.className = "mg-json-preview";
          return;
        }
        try {
          const parsed = parseOpmlXml(trimmed);
          opmlPreview.className = "mg-json-preview is-ok";
          opmlPreview.textContent = t("modal.opmlIdentified", {
            count: parsed.length,
            names: parsed
              .slice(0, 6)
              .map((item) => item.name)
              .join(" · "),
          });
        } catch (err) {
          opmlPreview.className = "mg-json-preview is-err";
          opmlPreview.textContent = err instanceof Error ? err.message : String(err);
        }
      };
      updateOpmlPreview(modal.opmlText || "");

      const existingFeedCount = (state.overview?.feeds || []).length;
      body.append(
        el(
          "div",
          { className: "mg-discovery-bar" },
          el("div", { className: "mg-hint", style: { flex: "1" } }, t("modal.opmlExportHint")),
          existingFeedCount > 0
            ? el(
                "button",
                {
                  type: "button",
                  className: "mg-btn mg-btn-sm",
                  onClick: () => actions.exportFeedsOpml(),
                },
                svgIcon("copy", 12),
                t("action.exportOpml"),
              )
            : null,
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.category")),
          makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
            draft.categoryId = v || null;
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.opmlPaste")),
          codeEditor({
            minHeight: "220px",
            value: modal.opmlText || "",
            dataset: { preserveFocus: "rss-opml-paste" },
            placeholder:
              '<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <body>\n    <outline text="r/LocalLLaMA" xmlUrl="https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day" />\n  </body>\n</opml>',
            onInput: (e) => {
              modal.opmlText = e.target.value;
              updateOpmlPreview(modal.opmlText);
            },
          }),
        ),
        opmlPreview,
      );
    } else {
      body.append(
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.name")),
            el("input", {
              className: "mg-input",
              value: draft.name,
              placeholder: "e.g. Reddit r/LocalLLaMA",
              onInput: (e) => {
                draft.name = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.category")),
            makeSelect(categoryOptions(categories, t), draft.categoryId, (v) => {
              draft.categoryId = v || null;
            }),
          ),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.feedUrl")),
          el("input", {
            className: "mg-input mg-mono",
            value: draft.url,
            placeholder: "https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day",
            onInput: (e) => {
              draft.url = e.target.value;
            },
          }),
          el("div", { className: "mg-hint" }, t("field.feedUrlHint")),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.description")),
          el("input", {
            className: "mg-input",
            value: draft.description,
            onInput: (e) => {
              draft.description = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.tags")),
          el("input", {
            className: "mg-input",
            value: draft.tagsText,
            placeholder: "reddit, ai, llm",
            onInput: (e) => {
              draft.tagsText = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-grid-2" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.cacheTtlSec")),
            el("input", {
              className: "mg-input",
              type: "number",
              value: String(draft.cacheTtlSec ?? 600),
              onInput: (e) => {
                draft.cacheTtlSec = Number(e.target.value);
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.timeoutMs")),
            el("input", {
              className: "mg-input",
              type: "number",
              value: String(draft.timeoutMs ?? 15000),
              onInput: (e) => {
                draft.timeoutMs = Number(e.target.value) || 15000;
              },
            }),
          ),
        ),
        el(
          "label",
          { className: "mg-checkbox-row" },
          el("input", {
            type: "checkbox",
            checked: Boolean(draft.redditJsonMode),
            onChange: (e) => {
              draft.redditJsonMode = e.target.checked;
            },
          }),
          t("field.redditJsonMode"),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.userAgent")),
          el("input", {
            className: "mg-input mg-mono",
            value: draft.userAgent,
            placeholder: "Optional custom User-Agent",
            onInput: (e) => {
              draft.userAgent = e.target.value;
            },
          }),
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("field.headers")),
          el("textarea", {
            className: "mg-textarea",
            value: draft.headersText,
            placeholder: "Authorization: Bearer ${RSS_TOKEN}",
            onInput: (e) => {
              draft.headersText = e.target.value;
            },
          }),
        ),
      );
    }

    const footerBtns = [el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel"))];
    if (mode === "opml") {
      footerBtns.push(
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy),
            onClick: () => actions.submitOpmlImport(),
          },
          t("action.importOpml"),
        ),
      );
    } else if (mode === "form") {
      footerBtns.push(
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy),
            onClick: () => {
              if (!draft.url.trim()) {
                modal.error = t("error.requiredFields");
                actions.rerender();
                return;
              }
              actions.submitFeedModal({
                id: draft.id,
                name: draft.name,
                description: draft.description,
                url: draft.url,
                categoryId: draft.categoryId || null,
                tags: draft.tagsText,
                headers: parseKeyValueLines(draft.headersText, ":"),
                userAgent: draft.userAgent,
                cacheTtlSec: Number.isFinite(Number(draft.cacheTtlSec)) ? Number(draft.cacheTtlSec) : 600,
                timeoutMs: Number(draft.timeoutMs) || 15000,
                redditJsonMode: Boolean(draft.redditJsonMode),
                enabled: draft.enabled !== false,
              });
            },
          },
          t("action.save"),
        ),
      );
    }

    box.append(header(draft.id ? t("modal.feedEdit") : t("modal.feedCreate")), body, el("div", { className: "mg-modal-footer" }, ...footerBtns));
    return backdrop;
  }

  // ---------- RSS Feed Connectivity Diagnostics Drawer (no reader UI) ----------
  if (modal.type === "feed-drawer") {
    const feed = (state.overview?.feeds || []).find((f) => f.id === modal.feedId);
    const probing = feed ? state.probingFeedIds.has(feed.id) : false;
    const probeSample = feed ? state.feedProbeSamples?.[feed.id] || null : null;
    const body = el("div", { className: "mg-modal-body" });

    if (feed) {
      body.append(
        el(
          "div",
          { className: "mg-panel mg-stack", style: { gap: "6px", padding: "11px 12px" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("strong", { style: { fontSize: "13.5px" } }, feed.name),
            el("span", { className: "mg-badge mg-badge-rss" }, (feed.detectedFormat || "RSS").toUpperCase()),
            feed.lastProbeError
              ? el("span", { className: "mg-badge mg-badge-err" }, t("catalog.toolsDrawerStatusErr"))
              : feed.lastProbedAt
                ? el(
                    "span",
                    { className: "mg-badge mg-badge-ok" },
                    t("catalog.feedDrawerStatusOk", {
                      format: (feed.detectedFormat || "RSS").toUpperCase(),
                      count: feed.lastItemCount || 0,
                    }),
                  )
                : el("span", { className: "mg-badge" }, t("catalog.toolsDrawerStatusUntested")),
          ),
          el("div", { className: "mg-card-endpoint" }, feed.url),
          feed.detectedTitle
            ? el("div", { className: "mg-hint" }, `Title: ${feed.detectedTitle}`)
            : null,
          el(
            "div",
            { className: "mg-hint mg-mono" },
            `TTL: ${feed.cacheTtlSec ?? 600}s · Timeout: ${feed.timeoutMs || 15000}ms${feed.redditJsonMode ? " · Reddit JSON" : ""}`,
          ),
          feed.lastProbeError
            ? el("div", { className: "mg-error-box", style: { marginTop: "4px" } }, feed.lastProbeError)
            : null,
        ),
      );

      if (probeSample && Array.isArray(probeSample.sampleItems) && probeSample.sampleItems.length > 0) {
        body.append(
          el("div", { className: "mg-detail-label" }, t("catalog.feedDrawerSampleTitle")),
          el(
            "div",
            { className: "mg-rss-sample-list" },
            probeSample.sampleItems.slice(0, 5).map((item) =>
              el(
                "div",
                { className: "mg-rss-sample-row" },
                el("span", { className: "mg-rss-sample-title", title: item.title }, item.title),
                item.publishedAt
                  ? el("span", { className: "mg-hint mg-mono", style: { flexShrink: 0 } }, formatShortTime(item.publishedAt))
                  : null,
              ),
            ),
          ),
        );
      } else {
        body.append(el("div", { className: "mg-panel mg-hint" }, t("catalog.feedDrawerSampleHint")));
      }
    }

    box.append(
      header(t("catalog.feedDrawerTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
        feed
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn",
                onClick: () => actions.openPlaygroundForRssFeed(feed),
              },
              svgIcon("play", 12),
              t("catalog.feedDrawerTestDigest"),
            )
          : null,
        feed
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: probing,
                onClick: () => actions.probeFeed(feed.id),
              },
              svgIcon("refresh", 12),
              probing ? t("action.probing") : t("catalog.probeAgain"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- Skill Create / Edit Drawer ----------
  if (modal.type === "skill-edit") {
    const d = modal.draft;
    const isEdit = Boolean(d.id);
    const body = el(
      "div",
      { className: "mg-modal-body" },
      modal.error ? el("div", { className: "mg-error-box" }, modal.error) : null,
      modal.loading
        ? el("div", { className: "mg-panel mg-hint" }, t("status.loading"))
        : el(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "12px" } },
            el(
              "div",
              { className: "mg-form-grid" },
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("field.name")),
                el("input", {
                  type: "text",
                  className: "mg-input",
                  value: d.name,
                  placeholder: "e.g. Code Review Expert",
                  onInput: (e) => {
                    d.name = e.target.value;
                    if (!isEdit && !d.slugTouched) {
                      d.slug = slugify(d.name, "");
                      const slugEl = box.querySelector('[data-skill-slug="1"]');
                      if (slugEl) slugEl.value = d.slug;
                    }
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("skills.fieldSlug")),
                el("input", {
                  type: "text",
                  className: "mg-input mg-mono",
                  dataset: { skillSlug: "1" },
                  value: d.slug,
                  placeholder: "code-review-expert",
                  onInput: (e) => {
                    d.slug = e.target.value;
                    d.slugTouched = true;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("field.category")),
                makeSelect(categoryOptions(categories, t), d.categoryId || "", (v) => {
                  d.categoryId = v || null;
                }),
              ),
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("skills.fieldVersion")),
                el("input", {
                  type: "text",
                  className: "mg-input mg-mono",
                  value: d.version,
                  placeholder: "1.0.0",
                  onInput: (e) => {
                    d.version = e.target.value;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("skills.fieldAuthor")),
                el("input", {
                  type: "text",
                  className: "mg-input",
                  value: d.author,
                  placeholder: "team / author",
                  onInput: (e) => {
                    d.author = e.target.value;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field" },
                el("label", {}, t("skills.fieldTags")),
                el("input", {
                  type: "text",
                  className: "mg-input",
                  value: d.tagsText,
                  placeholder: "review, security, git",
                  onInput: (e) => {
                    d.tagsText = e.target.value;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field mg-form-span-2" },
                el("label", {}, t("field.description")),
                el("input", {
                  type: "text",
                  className: "mg-input",
                  value: d.description,
                  onInput: (e) => {
                    d.description = e.target.value;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field mg-form-span-2" },
                el("label", {}, t("skills.fieldTriggers")),
                el("input", {
                  type: "text",
                  className: "mg-input",
                  value: d.triggersText,
                  placeholder: "pr review, diff check, security audit",
                  onInput: (e) => {
                    d.triggersText = e.target.value;
                  },
                }),
              ),
              el(
                "div",
                { className: "mg-field mg-form-span-2" },
                el("label", {}, t("skills.fieldContent")),
                codeEditor({
                  value: d.content,
                  minHeight: "240px",
                  placeholder: "---\nname: my-skill\ndescription: ...\n---\n\n# Instructions\n",
                  onInput: (e) => {
                    d.content = e.target.value;
                  },
                }),
              ),
            ),
          ),
    );

    box.append(
      header(isEdit ? t("skills.modalEdit") : t("skills.modalCreate")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy || modal.loading),
            onClick: () => actions.submitSkillEditModal(),
          },
          t("action.save"),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Skill Inspector & Support Files Drawer ----------
  if (modal.type === "skill-drawer") {
    const skill = (state.overview?.skills || []).find((s) => s.id === modal.skillId) || modal.skill || null;
    const files = Array.isArray(modal.files) ? modal.files : [];
    const activeTab = modal.activeTab === "files" ? "files" : "doc";
    const body = el("div", { className: "mg-modal-body" });

    if (modal.error) {
      body.append(el("div", { className: "mg-error-box" }, modal.error));
    }

    if (modal.loading) {
      body.append(el("div", { className: "mg-panel mg-hint" }, t("status.loading")));
    } else if (skill) {
      body.append(
        el(
          "div",
          { className: "mg-panel", style: { display: "flex", flexDirection: "column", gap: "6px" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("strong", {}, skill.name),
            el("span", { className: "mg-badge mg-badge-skill mg-mono" }, skill.slug),
            modal.promptName
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-skill-prompt-chip",
                    title: t("action.copyPromptName"),
                    onClick: async () => {
                      await copyToClipboard(modal.promptName);
                      actions.toast(t("action.copied"));
                    },
                  },
                  el("span", { className: "mg-mono" }, t("catalog.skillPromptLabel", { name: modal.promptName })),
                  svgIcon("copy", 11),
                )
              : null,
          ),
          skill.description ? el("div", { className: "mg-hint" }, skill.description) : null,
          skill.sourceUrl ? el("div", { className: "mg-card-endpoint" }, skill.sourceUrl) : null,
        ),
        el(
          "div",
          { className: "mg-safety-banner" },
          svgIcon("shield", 14),
          el("span", {}, t("skills.drawerReadOnlyNotice")),
        ),
        el(
          "div",
          { className: "mg-tabs-inline" },
          el(
            "button",
            {
              type: "button",
              className: `mg-btn mg-btn-sm ${activeTab === "doc" ? "mg-btn-primary" : ""}`,
              onClick: () => {
                modal.activeTab = "doc";
                actions.rerender();
              },
            },
            svgIcon("book", 12),
            t("skills.drawerTabDoc"),
          ),
          el(
            "button",
            {
              type: "button",
              className: `mg-btn mg-btn-sm ${activeTab === "files" ? "mg-btn-primary" : ""}`,
              onClick: () => {
                modal.activeTab = "files";
                actions.rerender();
              },
            },
            svgIcon("fileText", 12),
            t("skills.drawerTabFiles", { count: files.length }),
          ),
        ),
      );

      if (activeTab === "doc") {
        body.append(
          el(
            "div",
            { className: "mg-field" },
            codeEditor({
              value: modal.docDraft ?? "",
              minHeight: "300px",
              onInput: (e) => {
                modal.docDraft = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { style: { display: "flex", justifyContent: "flex-end" } },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary mg-btn-sm",
                disabled: Boolean(modal.savingDoc),
                onClick: () => actions.saveSkillDrawerDoc(),
              },
              t("action.save"),
            ),
          ),
        );
      } else {
        const filesList =
          files.length === 0
            ? el("div", { className: "mg-panel mg-hint" }, t("skills.drawerNoFiles"))
            : el(
                "div",
                { className: "mg-skill-file-list" },
                files.map((f) => {
                  const isSelected = modal.selectedFilePath === f.path;
                  return el(
                    "div",
                    {
                      className: `mg-skill-file-item ${isSelected ? "is-active" : ""}`,
                      onClick: () => actions.selectSkillDrawerFile(f.path),
                    },
                    el(
                      "div",
                      { style: { minWidth: 0, flex: "1", display: "flex", alignItems: "center", gap: "6px" } },
                      svgIcon("fileText", 12),
                      el("span", { className: "mg-mono mg-skill-file-path", title: f.path }, f.path),
                    ),
                    el("span", { className: "mg-hint mg-mono" }, `${f.bytes ?? 0} B`),
                    el(
                      "button",
                      {
                        type: "button",
                        className: "mg-icon-btn is-danger",
                        title: t("action.delete"),
                        "aria-label": t("action.delete"),
                        onClick: (e) => {
                          e.stopPropagation();
                          actions.deleteSkillDrawerFile(f.path);
                        },
                      },
                      svgIcon("trash", 12),
                    ),
                  );
                }),
              );

        const editorSection = el(
          "div",
          { className: "mg-panel", style: { display: "flex", flexDirection: "column", gap: "8px" } },
          el(
            "div",
            { className: "mg-detail-section-head" },
            el("span", { className: "mg-detail-label" }, t("action.addFile")),
            modal.selectedFilePath
              ? el(
                  "button",
                  {
                    type: "button",
                    className: "mg-btn mg-btn-sm mg-btn-ghost",
                    onClick: () => {
                      modal.selectedFilePath = "";
                      modal.filePathDraft = "";
                      modal.fileContentDraft = "";
                      actions.rerender();
                    },
                  },
                  svgIcon("plus", 12),
                  t("action.addFile"),
                )
              : null,
          ),
          el("input", {
            type: "text",
            className: "mg-input mg-mono",
            placeholder: t("skills.drawerFilePathPlaceholder"),
            value: modal.filePathDraft || "",
            dataset: { preserveFocus: "skill-file-path" },
            onInput: (e) => {
              modal.filePathDraft = e.target.value;
            },
          }),
          modal.loadingFile
            ? el("div", { className: "mg-hint" }, t("status.loading"))
            : codeEditor({
                value: modal.fileContentDraft || "",
                minHeight: "190px",
                placeholder: t("skills.drawerFileContentPlaceholder"),
                onInput: (e) => {
                  modal.fileContentDraft = e.target.value;
                },
              }),
          el(
            "div",
            { style: { display: "flex", justifyContent: "flex-end" } },
            el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary mg-btn-sm",
                disabled: Boolean(modal.savingFile || modal.loadingFile),
                onClick: () => actions.saveSkillDrawerFile(),
              },
              t("skills.drawerSaveFile"),
            ),
          ),
        );

        body.append(filesList, editorSection);
      }
    }

    box.append(
      header(t("skills.modalDrawerTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
        skill
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                onClick: () => actions.openPlaygroundForSkill(skill),
              },
              svgIcon("play", 12),
              t("skills.drawerTestInPlayground"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- Skill Preview Before Install Drawer ----------
  if (modal.type === "skill-preview") {
    const preview = modal.preview || null;
    const fileList = Array.isArray(preview?.fileList) ? preview.fileList : [];
    const body = el("div", { className: "mg-modal-body" });

    if (modal.error) {
      body.append(el("div", { className: "mg-error-box" }, modal.error));
    }

    if (modal.loading) {
      body.append(el("div", { className: "mg-panel mg-hint" }, t("skills.previewLoading")));
    } else if (preview) {
      body.append(
        el(
          "div",
          { className: "mg-panel", style: { display: "flex", flexDirection: "column", gap: "6px" } },
          el(
            "div",
            { className: "mg-card-title-row" },
            el("strong", {}, preview.name || preview.slug),
            el("span", { className: "mg-badge mg-badge-skill mg-mono" }, preview.slug),
            preview.version ? el("span", { className: "mg-badge mg-mono" }, `v${preview.version}`) : null,
            preview.author ? el("span", { className: "mg-badge" }, preview.author) : null,
          ),
          preview.description ? el("div", { className: "mg-hint" }, preview.description) : null,
          preview.sourceUrl ? el("div", { className: "mg-card-endpoint" }, preview.sourceUrl) : null,
          Array.isArray(preview.tags) && preview.tags.length > 0
            ? el(
                "div",
                { className: "mg-market-tags" },
                preview.tags.map((tag) => el("span", { className: "mg-badge" }, `#${tag}`)),
              )
            : null,
        ),
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("skills.installCategoryLabel")),
          makeSelect(categoryOptions(categories, t), modal.categoryId || "", (v) => {
            modal.categoryId = v || "";
          }),
        ),
        fileList.length > 0
          ? el(
              "div",
              { className: "mg-panel", style: { display: "flex", flexDirection: "column", gap: "6px" } },
              el("div", { className: "mg-detail-label" }, t("skills.previewFilesTitle", { count: fileList.length })),
              el(
                "div",
                { className: "mg-skill-file-list" },
                fileList.map((f) =>
                  el(
                    "div",
                    { className: "mg-skill-file-item is-readonly" },
                    svgIcon("fileText", 12),
                    el("span", { className: "mg-mono mg-skill-file-path" }, f.path),
                    el("span", { className: "mg-hint mg-mono" }, `${f.bytes ?? 0} B`),
                  ),
                ),
              ),
            )
          : null,
        el(
          "div",
          { className: "mg-field" },
          el("label", {}, t("skills.drawerTabDoc")),
          codeEditor({
            value: preview.skillMd || "",
            minHeight: "260px",
            readOnly: true,
          }),
        ),
      );
    }

    box.append(
      header(t("skills.modalPreviewTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
        preview
          ? el(
              "button",
              {
                type: "button",
                className: "mg-btn mg-btn-primary",
                disabled: Boolean(modal.busy),
                onClick: () => actions.confirmInstallFromPreview(),
              },
              svgIcon("download", 12),
              modal.busy ? t("action.installing") : t("action.install"),
            )
          : null,
      ),
    );
    return backdrop;
  }

  // ---------- Scan Local AI Client Skills Drawer ----------
  if (modal.type === "skill-local-scan") {
    const scan = modal.scan || state.overview?.localSkillScan || { candidates: [] };
    const candidates = Array.isArray(scan.candidates) ? scan.candidates : [];
    const importable = candidates.filter((c) => !c.alreadyInGateway);
    const selectedSet = modal.selected instanceof Set ? modal.selected : new Set();

    const body = el(
      "div",
      { className: "mg-modal-body" },
      modal.error ? el("div", { className: "mg-error-box" }, modal.error) : null,
      el("div", { className: "mg-hint" }, t("skills.localScanHint")),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("skills.installCategoryLabel")),
        makeSelect(categoryOptions(categories, t), modal.categoryId || "", (v) => {
          modal.categoryId = v || "";
        }),
      ),
      el(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center", justifyContent: "space-between" } },
        el(
          "div",
          { style: { display: "flex", gap: "6px" } },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm",
              disabled: importable.length === 0,
              onClick: () => {
                modal.selected = new Set(importable.map((c) => c.candidateKey));
                actions.rerender();
              },
            },
            t("action.selectAll"),
          ),
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-sm mg-btn-ghost",
              onClick: () => {
                modal.selected = new Set();
                actions.rerender();
              },
            },
            t("action.selectNone"),
          ),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            disabled: Boolean(modal.busy),
            onClick: () => actions.refreshLocalSkillsScan(),
          },
          svgIcon("refresh", 12),
          t("action.refresh"),
        ),
      ),
    );

    if (candidates.length === 0) {
      body.append(el("div", { className: "mg-panel mg-hint" }, t("skills.localScanEmpty")));
    } else {
      body.append(
        el(
          "div",
          { className: "mg-card-list" },
          candidates.map((cand) => {
            const checked = selectedSet.has(cand.candidateKey);
            const disabled = Boolean(cand.alreadyInGateway);
            return el(
              "label",
              { className: `mg-preset-card ${disabled ? "is-disabled" : ""}`, style: { cursor: disabled ? "default" : "pointer" } },
              el(
                "div",
                { style: { display: "flex", alignItems: "flex-start", gap: "9px", minWidth: 0, flex: "1" } },
                el("input", {
                  type: "checkbox",
                  checked,
                  disabled,
                  style: { marginTop: "3px" },
                  onChange: (e) => {
                    if (e.target.checked) selectedSet.add(cand.candidateKey);
                    else selectedSet.delete(cand.candidateKey);
                    actions.rerender();
                  },
                }),
                el(
                  "div",
                  { style: { minWidth: 0, flex: "1" } },
                  el(
                    "div",
                    { className: "mg-card-title-row" },
                    el("strong", {}, cand.name || cand.slug),
                    el("span", { className: "mg-badge mg-mono" }, cand.slug),
                    cand.fileCount > 0
                      ? el("span", { className: "mg-badge mg-mono" }, t("skills.metaFiles", { count: cand.fileCount }))
                      : null,
                    disabled ? el("span", { className: "mg-badge mg-badge-ok" }, t("skills.localScanAlreadyIn")) : null,
                  ),
                  cand.description ? el("div", { className: "mg-card-sub" }, cand.description) : null,
                  el(
                    "div",
                    { className: "mg-hint", style: { marginTop: "3px" } },
                    t("skills.localScanFoundIn", { clients: (cand.clients || []).join(", ") }),
                  ),
                  el("div", { className: "mg-card-endpoint", style: { marginTop: "2px" } }, ...pathText(cand.localPath)),
                ),
              ),
            );
          }),
        ),
      );
    }

    box.append(
      header(t("skills.modalLocalScanTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.cancel")),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-primary",
            disabled: Boolean(modal.busy) || selectedSet.size === 0,
            onClick: () => actions.submitLocalSkillsImport(),
          },
          svgIcon("download", 12),
          t("skills.localScanImportBtn", { count: selectedSet.size }),
        ),
      ),
    );
    return backdrop;
  }

  // ---------- Skills Market Sources Manager Drawer ----------
  if (modal.type === "skill-sources") {
    const sources = state.overview?.skillSources || [];
    const d = modal.draft;
    const typeLabel = (srcType) => {
      if (srcType === "github") return t("skills.sourceTypeGithub");
      if (srcType === "json-index") return t("skills.sourceTypeJson");
      if (srcType === "skills-sh") return t("skills.sourceTypeSkillsSh");
      return t("catalog.skillSourceBuiltin");
    };

    const body = el(
      "div",
      { className: "mg-modal-body" },
      modal.error ? el("div", { className: "mg-error-box" }, modal.error) : null,
      el("div", { className: "mg-hint" }, t("skills.sourcesHint")),
      el(
        "div",
        { className: "mg-card-list" },
        sources.map((src) => {
          const isOn = src.enabled !== false;
          const endpointText =
            src.type === "github"
              ? `${src.repo}${src.branch ? `@${src.branch}` : ""}${src.subpath ? `/${src.subpath}` : ""}`
              : src.url || src.id;
          return el(
            "div",
            { className: `mg-preset-card ${isOn ? "" : "is-disabled"}` },
            el(
              "div",
              { style: { minWidth: 0, flex: "1" } },
              el(
                "div",
                { className: "mg-card-title-row" },
                el("strong", {}, src.name || src.id),
                el(
                  "span",
                  { className: `mg-badge ${src.builtin ? "mg-badge-skill" : ""}` },
                  src.builtin ? t("skills.sourceBuiltinTag") : t("skills.sourceCustomTag"),
                ),
                el("span", { className: "mg-badge" }, typeLabel(src.type)),
              ),
              el("div", { className: "mg-card-endpoint", style: { marginTop: "3px" } }, endpointText),
              src.description ? el("div", { className: "mg-hint", style: { marginTop: "2px" } }, src.description) : null,
            ),
            el(
              "div",
              { className: "mg-card-actions" },
              el(
                "button",
                {
                  type: "button",
                  className: `mg-switch ${isOn ? "is-on" : ""}`,
                  role: "switch",
                  "aria-checked": String(isOn),
                  "aria-label": `${src.name || src.id} ${isOn ? t("action.disable") : t("action.enable")}`,
                  onClick: () => actions.toggleSkillSource(src.id, !isOn),
                },
                el("span", { className: "mg-switch-thumb" }),
              ),
              !src.builtin
                ? el(
                    "button",
                    {
                      type: "button",
                      className: "mg-icon-btn is-danger",
                      title: t("action.delete"),
                      "aria-label": t("action.delete"),
                      onClick: () => actions.deleteSkillSource(src.id),
                    },
                    svgIcon("trash", 12),
                  )
                : null,
            ),
          );
        }),
      ),
      el(
        "div",
        { className: "mg-panel", style: { display: "flex", flexDirection: "column", gap: "10px" } },
        el("h4", { className: "mg-panel-title", style: { margin: 0 } }, t("skills.sourcesAddTitle")),
        el(
          "div",
          { className: "mg-form-grid" },
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.name")),
            el("input", {
              type: "text",
              className: "mg-input",
              value: d.name,
              placeholder: "My Team Skills",
              onInput: (e) => {
                d.name = e.target.value;
              },
            }),
          ),
          el(
            "div",
            { className: "mg-field" },
            el("label", {}, t("field.transport")),
            makeSelect(
              [
                { value: "github", label: t("skills.sourceTypeGithub") },
                { value: "json-index", label: t("skills.sourceTypeJson") },
              ],
              d.type,
              (v) => {
                d.type = v;
                actions.rerender();
              },
            ),
          ),
          ...(d.type === "github"
            ? [
                el(
                  "div",
                  { className: "mg-field mg-form-span-2" },
                  el("label", {}, "GitHub Repo"),
                  el("input", {
                    type: "text",
                    className: "mg-input mg-mono",
                    value: d.repo,
                    placeholder: t("skills.sourceRepoPlaceholder"),
                    onInput: (e) => {
                      d.repo = e.target.value;
                    },
                  }),
                ),
                el(
                  "div",
                  { className: "mg-field" },
                  el("label", {}, "Branch"),
                  el("input", {
                    type: "text",
                    className: "mg-input mg-mono",
                    value: d.branch,
                    placeholder: t("skills.sourceBranchPlaceholder"),
                    onInput: (e) => {
                      d.branch = e.target.value;
                    },
                  }),
                ),
                el(
                  "div",
                  { className: "mg-field" },
                  el("label", {}, "Subpath"),
                  el("input", {
                    type: "text",
                    className: "mg-input mg-mono",
                    value: d.subpath,
                    placeholder: t("skills.sourceSubpathPlaceholder"),
                    onInput: (e) => {
                      d.subpath = e.target.value;
                    },
                  }),
                ),
              ]
            : [
                el(
                  "div",
                  { className: "mg-field mg-form-span-2" },
                  el("label", {}, t("field.url")),
                  el("input", {
                    type: "text",
                    className: "mg-input mg-mono",
                    value: d.url,
                    placeholder: t("skills.sourceUrlPlaceholder"),
                    onInput: (e) => {
                      d.url = e.target.value;
                    },
                  }),
                ),
              ]),
        ),
        el(
          "div",
          { style: { display: "flex", justifyContent: "flex-end" } },
          el(
            "button",
            {
              type: "button",
              className: "mg-btn mg-btn-primary mg-btn-sm",
              disabled: Boolean(modal.busy),
              onClick: () => actions.submitSkillSourceModal(),
            },
            svgIcon("plus", 12),
            t("action.save"),
          ),
        ),
      ),
    );

    box.append(
      header(t("skills.modalSourcesTitle")),
      body,
      el(
        "div",
        { className: "mg-modal-footer" },
        el("button", { type: "button", className: "mg-btn", onClick: close }, t("action.close")),
      ),
    );
    return backdrop;
  }

  return null;
}
