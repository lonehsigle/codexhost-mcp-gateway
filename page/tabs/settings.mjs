/**
 * Tab 4: Gateway Settings, Custom Storage Path (with migration), and Full Config Export/Import.
 */

import { copyToClipboard, el, svgIcon } from "../dom.mjs";

export function renderSettingsTab({ state, t, actions }) {
  const overview = state.overview;
  const gw = overview.gateway || {};
  const status = gw.status || {};
  const storage = overview.storage || {};
  const aiParser = overview.aiParser || {};

  if (!state.gwDraft) {
    state.gwDraft = {
      host: gw.host || "127.0.0.1",
      port: String(gw.port || 4399),
      serverName: gw.serverName || "mcp-gateway",
      rootMode: gw.rootMode || "progressive",
      authEnabled: gw.authEnabled !== false,
    };
  }
  if (!state.aiDraft) {
    state.aiDraft = {
      baseUrl: aiParser.baseUrl || "",
      apiKey: "",
      model: aiParser.model || "",
    };
  }
  if (state.storagePathDraft === null) {
    state.storagePathDraft = storage.customStorageDir || "";
  }

  const gwDraft = state.gwDraft;

  const gatewayPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      { className: "mg-card-top" },
      el("h3", { className: "mg-panel-title" }, t("settings.gatewaySection")),
      el(
        "div",
        { className: "mg-card-actions" },
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.toggleGatewayEnabled(!gw.enabled),
          },
          gw.enabled ? t("action.stopGateway") : t("action.startGateway"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.restartGateway(),
          },
          svgIcon("refresh", 12),
          t("action.restartGateway"),
        ),
      ),
    ),
    status.error ? el("div", { className: "mg-error-box" }, status.error) : null,
    el(
      "div",
      { className: "mg-grid-2" },
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.host")),
        el("input", {
          className: "mg-input mg-mono",
          value: gwDraft.host,
          onInput: (e) => {
            gwDraft.host = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.port")),
        el("input", {
          className: "mg-input mg-mono",
          type: "number",
          value: gwDraft.port,
          onInput: (e) => {
            gwDraft.port = e.target.value;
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
        el("label", {}, t("settings.serverName")),
        el("input", {
          className: "mg-input mg-mono",
          value: gwDraft.serverName,
          onInput: (e) => {
            gwDraft.serverName = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.rootMode")),
        el(
          "select",
          {
            className: "mg-select mg-select-full",
            value: gwDraft.rootMode,
            onChange: (e) => {
              gwDraft.rootMode = e.target.value;
            },
          },
          el("option", { value: "progressive", selected: gwDraft.rootMode === "progressive" }, t("settings.modeProgressive")),
          el("option", { value: "direct", selected: gwDraft.rootMode === "direct" }, t("settings.modeDirect")),
        ),
      ),
    ),
    el(
      "label",
      { className: "mg-checkbox-row" },
      el("input", {
        type: "checkbox",
        checked: gwDraft.authEnabled,
        onChange: (e) => {
          gwDraft.authEnabled = e.target.checked;
        },
      }),
      t("settings.authEnabled"),
    ),
    el(
      "div",
      { className: "mg-field" },
      el("label", {}, t("settings.token")),
      el(
        "div",
        { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
        el("input", {
          className: "mg-input mg-mono",
          style: { flex: "1", minWidth: "200px" },
          readOnly: true,
          type: state.revealToken ? "text" : "password",
          value: gw.token || "",
        }),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => {
              state.revealToken = !state.revealToken;
              actions.rerender();
            },
          },
          state.revealToken ? t("action.hide") : t("action.show"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: async () => {
              await copyToClipboard(gw.token || "");
              actions.toast(t("action.copied"));
            },
          },
          svgIcon("copy", 12),
          t("action.copy"),
        ),
        el(
          "button",
          {
            type: "button",
            className: "mg-btn mg-btn-sm",
            onClick: () => actions.rotateToken(),
          },
          svgIcon("key", 12),
          t("action.rotateToken"),
        ),
      ),
    ),
    el(
      "div",
      { style: { display: "flex", justifyContent: "flex-end" } },
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary",
          onClick: () => actions.saveGatewaySettings(),
        },
        t("action.save"),
      ),
    ),
  );

  // Section 1.5: User-Configured AI Assisted Doc Parser Gateway
  const aiPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el(
      "div",
      { className: "mg-card-top" },
      el("h3", { className: "mg-panel-title" }, t("settings.aiSection")),
      aiParser.configured
        ? el("span", { className: "mg-badge mg-badge-ok" }, t("action.enabled"))
        : null,
    ),
    el("div", { className: "mg-hint" }, t("settings.aiDesc")),
    el(
      "div",
      { className: "mg-grid-2" },
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.aiBaseUrl")),
        el("input", {
          className: "mg-input mg-mono",
          value: state.aiDraft.baseUrl,
          placeholder: "https://api.openai.com/v1",
          onInput: (e) => {
            state.aiDraft.baseUrl = e.target.value;
          },
        }),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.aiModel")),
        el("input", {
          className: "mg-input mg-mono",
          value: state.aiDraft.model,
          placeholder: "gpt-4o-mini / deepseek-chat",
          onInput: (e) => {
            state.aiDraft.model = e.target.value;
          },
        }),
      ),
    ),
    el(
      "div",
      { className: "mg-field" },
      el(
        "label",
        {},
        aiParser.hasApiKey
          ? `${t("settings.aiApiKey")} (${t("settings.aiApiKeySaved")})`
          : t("settings.aiApiKey"),
      ),
      el("input", {
        className: "mg-input mg-mono",
        type: "password",
        value: state.aiDraft.apiKey,
        placeholder: aiParser.hasApiKey ? "•••••••• (已保存，留空保持不变)" : "sk-...",
        onInput: (e) => {
          state.aiDraft.apiKey = e.target.value;
        },
      }),
    ),
    el(
      "div",
      { style: { display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" } },
      el(
        "button",
        {
          type: "button",
          className: "mg-btn",
          disabled: Boolean(state.aiTesting),
          onClick: () => actions.testAiParserConfig(),
        },
        svgIcon("play", 12),
        t("settings.aiTest"),
      ),
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary",
          onClick: () => actions.saveAiParserSettings(),
        },
        svgIcon("sparkles", 12),
        t("settings.aiSave"),
      ),
    ),
  );

  // Section 2: User-Customizable Storage Directory
  const storagePanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el("h3", { className: "mg-panel-title" }, t("settings.storageSection")),
    el("div", { className: "mg-hint" }, t("settings.storageDesc")),
    el(
      "div",
      { className: "mg-grid-2" },
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.currentStorageDir")),
        el("div", { className: "mg-input mg-mono", style: { opacity: "0.85" } }, storage.activeStorageDir || ""),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.defaultStorageDir")),
        el("div", { className: "mg-input mg-mono", style: { opacity: "0.7" } }, storage.defaultStorageDir || ""),
      ),
    ),
    el(
      "div",
      { className: "mg-field" },
      el("label", {}, t("settings.customStorageDir")),
      el("input", {
        className: "mg-input mg-mono",
        value: state.storagePathDraft,
        placeholder: "~/Documents/mcp-gateway-data",
        onInput: (e) => {
          state.storagePathDraft = e.target.value;
        },
      }),
    ),
    el(
      "label",
      { className: "mg-checkbox-row" },
      el("input", {
        type: "checkbox",
        checked: state.storageMigrate,
        onChange: (e) => {
          state.storageMigrate = e.target.checked;
        },
      }),
      t("settings.migrateExisting"),
    ),
    el(
      "div",
      { style: { display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" } },
      storage.customStorageDir
        ? el(
            "button",
            {
              type: "button",
              className: "mg-btn",
              onClick: () => actions.applyStorageLocation("", state.storageMigrate),
            },
            t("settings.resetStorage"),
          )
        : null,
      el(
        "button",
        {
          type: "button",
          className: "mg-btn mg-btn-primary",
          onClick: () => actions.applyStorageLocation(state.storagePathDraft, state.storageMigrate),
        },
        svgIcon("folder", 13),
        t("settings.applyStorage"),
      ),
    ),
  );

  // Section 3: Full Bundle Export / Import
  const transferPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el("h3", { className: "mg-panel-title" }, t("settings.backupTransferSection")),
    el("div", { className: "mg-hint" }, t("settings.backupTransferDesc")),
    el(
      "div",
      { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
      el(
        "button",
        {
          type: "button",
          className: "mg-btn",
          onClick: () => actions.exportBundle(),
        },
        svgIcon("copy", 13),
        t("action.exportConfig"),
      ),
    ),
    el(
      "div",
      { className: "mg-field" },
      el("textarea", {
        className: "mg-textarea",
        style: { minHeight: "96px" },
        placeholder: '{"categories":[...],"upstreams":[...],"apis":[...]}',
        value: state.importBundleText,
        onInput: (e) => {
          state.importBundleText = e.target.value;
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
          className: "mg-btn mg-btn-primary",
          disabled: !state.importBundleText.trim(),
          onClick: () => actions.importBundle(),
        },
        t("action.importConfig"),
      ),
    ),
  );

  return el("div", { className: "mg-stack" }, gatewayPanel, aiPanel, storagePanel, transferPanel);
}
