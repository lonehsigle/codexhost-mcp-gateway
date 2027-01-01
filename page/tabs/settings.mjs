/**
 * Tab 4: Gateway Settings, Custom Storage Path (with migration), and Full Config Export/Import.
 */

import { copyToClipboard, el, svgIcon } from "../dom.mjs";

export function renderSettingsTab({ state, t, actions }) {
  const overview = state.overview;
  const gw = overview.gateway || {};
  const status = gw.status || {};
  const storage = overview.storage || {};

  if (!state.gwDraft) {
    state.gwDraft = {
      host: gw.host || "127.0.0.1",
      port: String(gw.port || 4399),
      serverName: gw.serverName || "mcp-gateway",
      rootMode: gw.rootMode || "progressive",
      authEnabled: gw.authEnabled !== false,
      readOnlyMode: Boolean(gw.readOnlyMode),
      maxToolOutputChars: String(gw.maxToolOutputChars || 0),
      stdioIdleTimeoutSec: String(gw.stdioIdleTimeoutSec ?? 600),
      followHostProxy: gw.followHostProxy !== false,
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
    status.error
      ? el(
          "div",
          { className: "mg-error-box" },
          status.errorCode === "EADDRINUSE" || /\bEADDRINUSE\b/i.test(String(status.error))
            ? status.suggestedPort
              ? t("settings.portConflictHint", {
                  port: status.port || gw.port || 4399,
                  suggestedPort: status.suggestedPort,
                })
              : t("settings.portConflictHintSimple", { port: status.port || gw.port || 4399 })
            : status.error,
        )
      : null,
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
      el(
        "label",
        { className: "mg-checkbox-row" },
        el("input", {
          type: "checkbox",
          checked: Boolean(gwDraft.readOnlyMode),
          onChange: (e) => {
            gwDraft.readOnlyMode = e.target.checked;
          },
        }),
        t("settings.readOnlyMode"),
      ),
      el("div", { className: "mg-hint" }, t("settings.readOnlyModeHint")),
    ),
    el(
      "div",
      { className: "mg-grid-2" },
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.maxToolOutputChars")),
        el("input", {
          className: "mg-input mg-mono",
          type: "number",
          min: "0",
          max: "200000",
          step: "1000",
          value: gwDraft.maxToolOutputChars,
          onInput: (e) => {
            gwDraft.maxToolOutputChars = e.target.value;
          },
        }),
        el(
          "div",
          { className: "mg-preset-pills" },
          ...[
            { label: t("settings.outputPresetOff"), val: "0" },
            { label: "16K", val: "16000" },
            { label: "32K", val: "32000" },
            { label: "64K", val: "64000" },
          ].map((preset) =>
            el(
              "button",
              {
                type: "button",
                className: `mg-hot-chip ${String(gwDraft.maxToolOutputChars) === preset.val ? "is-active" : ""}`,
                onClick: () => {
                  gwDraft.maxToolOutputChars = preset.val;
                  actions.rerender();
                },
              },
              preset.label,
            ),
          ),
        ),
        el("div", { className: "mg-hint" }, t("settings.maxToolOutputHint")),
      ),
      el(
        "div",
        { className: "mg-field" },
        el("label", {}, t("settings.stdioIdleTimeoutSec")),
        el("input", {
          className: "mg-input mg-mono",
          type: "number",
          min: "0",
          max: "86400",
          step: "30",
          value: gwDraft.stdioIdleTimeoutSec,
          onInput: (e) => {
            gwDraft.stdioIdleTimeoutSec = e.target.value;
          },
        }),
        el(
          "div",
          { className: "mg-hint" },
          t("settings.stdioIdleTimeoutHint", {
            count: overview.observability?.activeStdioConnections ?? 0,
          }),
        ),
      ),
    ),
    el(
      "div",
      { className: "mg-field" },
      el(
        "label",
        { className: "mg-check-row" },
        el("input", {
          type: "checkbox",
          checked: gwDraft.followHostProxy !== false,
          onChange: (e) => {
            gwDraft.followHostProxy = e.target.checked;
            actions.rerender();
          },
        }),
        el("span", {}, t("settings.followHostProxy")),
      ),
      el(
        "div",
        { className: "mg-hint" },
        (() => {
          const np = overview.networkProxy || {};
          const statusLine = !gwDraft.followHostProxy
            ? t("settings.hostProxyDisabled")
            : np.active && np.proxyUrl
              ? t("settings.hostProxyActive", {
                  url: np.proxyUrl,
                  bypass: np.bypassCount || 0,
                })
              : t("settings.hostProxyDirect");
          return `${t("settings.followHostProxyHint")} ${statusLine}`;
        })(),
      ),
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
  const importBtn = el(
    "button",
    {
      type: "button",
      className: "mg-btn mg-btn-primary",
      disabled: !state.importBundleText.trim(),
      onClick: () => actions.importBundle(),
    },
    t("action.importConfig"),
  );

  const transferPanel = el(
    "section",
    { className: "mg-panel mg-stack" },
    el("h3", { className: "mg-panel-title" }, t("settings.backupTransferSection")),
    el("div", { className: "mg-hint" }, t("settings.backupTransferDesc")),
    el(
      "label",
      { className: "mg-checkbox-row" },
      el("input", {
        type: "checkbox",
        checked: state.exportRedactSecrets !== false,
        onChange: (e) => {
          state.exportRedactSecrets = e.target.checked;
        },
      }),
      t("settings.redactExport"),
    ),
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
        placeholder: '{"categories":[...],"upstreams":[...],"apis":[...],"clis":[...],"feeds":[...],"skills":[...]}',
        value: state.importBundleText,
        onInput: (e) => {
          state.importBundleText = e.target.value;
          importBtn.disabled = !state.importBundleText.trim();
        },
      }),
    ),
    el("div", { style: { display: "flex", justifyContent: "flex-end" } }, importBtn),
  );

  return el("div", { className: "mg-stack" }, gatewayPanel, storagePanel, transferPanel);
}
