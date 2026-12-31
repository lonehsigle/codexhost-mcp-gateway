/**
 * CodexHost Web host entry — registers "MCP Unified Gateway / MCP 聚合网关"
 * directly in the CH Web primary left sidebar via `api.panels.register({ placement: "main" })`
 * while reusing the exact same cross-platform page implementation (`../page/index.mjs`).
 */

import { mount } from "../page/index.mjs";

function normalizeColorScheme(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "dark" || value === "light") return value;
  return "";
}

export function detectColorScheme(doc, hostApi = null) {
  const explicitFromApi = normalizeColorScheme(hostApi?.colorScheme);
  if (explicitFromApi) return explicitFromApi;

  const html = doc?.documentElement;
  const body = doc?.body;

  // CodexHost v0.49+ explicit host theme attributes take highest priority over prefers-color-scheme
  for (const el of [html, body]) {
    if (!el) continue;
    const explicit =
      normalizeColorScheme(el.getAttribute?.("data-cx-color-scheme")) ||
      normalizeColorScheme(el.getAttribute?.("data-color-scheme")) ||
      normalizeColorScheme(el.getAttribute?.("data-theme"));
    if (explicit) return explicit;
  }

  if (
    body?.hasAttribute("data-ds-dark-theme") ||
    html?.hasAttribute("data-ds-dark-theme") ||
    html?.classList.contains("dark") ||
    body?.classList.contains("dark")
  ) {
    return "dark";
  }
  if (html?.classList.contains("light") || body?.classList.contains("light")) {
    return "light";
  }
  const win = doc?.defaultView;
  if (html && win?.getComputedStyle) {
    const scheme = normalizeColorScheme(win.getComputedStyle(html).colorScheme);
    if (scheme) return scheme;
  }
  if (win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
    return "dark";
  }
  return "light";
}

function detectLocale(doc, hostApi = null) {
  const lang =
    hostApi?.locale ||
    doc?.documentElement?.lang ||
    doc?.defaultView?.navigator?.language ||
    "zh-CN";
  return String(lang).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export async function activate(api) {
  const disposePanel = api.panels.register({
    id: "mcp-gateway",
    title: {
      en: "MCP Gateway",
      "zh-CN": "MCP 聚合网关",
    },
    placement: "main",
    render(container, panelSignal) {
      const doc = container.ownerDocument;
      const win = doc?.defaultView;
      const schemeListeners = new Set();
      const localeListeners = new Set();

      let currentScheme = detectColorScheme(doc, api);
      let currentLocale = detectLocale(doc, api);

      const applyContainerHostAttrs = () => {
        container.lang = currentLocale;
        container.style.colorScheme = currentScheme;
        container.setAttribute("data-cx-color-scheme", currentScheme);
      };
      applyContainerHostAttrs();

      const updateScheme = (nextScheme) => {
        const normalized = normalizeColorScheme(nextScheme);
        if (!normalized || normalized === currentScheme) return;
        currentScheme = normalized;
        applyContainerHostAttrs();
        for (const fn of schemeListeners) fn(currentScheme);
      };

      const updateLocale = (nextLocale) => {
        const normalized = String(nextLocale ?? "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
        if (normalized === currentLocale) return;
        currentLocale = normalized;
        applyContainerHostAttrs();
        for (const fn of localeListeners) fn(currentLocale);
      };

      const syncAppearance = () => {
        updateScheme(detectColorScheme(doc, api));
        updateLocale(detectLocale(doc, api));
      };

      const offHostTheme = api.onColorSchemeChange?.((next) => updateScheme(next));
      const offHostLocale = api.onLocaleChange?.((next) => updateLocale(next));

      const observer = new MutationObserver(syncAppearance);
      if (doc?.body) {
        observer.observe(doc.body, {
          attributes: true,
          attributeFilter: [
            "data-cx-color-scheme",
            "data-color-scheme",
            "data-ds-dark-theme",
            "class",
            "data-theme",
          ],
        });
      }
      if (doc?.documentElement) {
        observer.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: [
            "lang",
            "data-cx-color-scheme",
            "data-color-scheme",
            "data-theme",
            "data-ds-dark-theme",
            "class",
          ],
        });
      }

      const media = win?.matchMedia?.("(prefers-color-scheme: dark)");
      media?.addEventListener?.("change", syncAppearance, { signal: panelSignal });

      let unmountFn = null;
      let disposed = false;

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        observer.disconnect();
        offHostTheme?.();
        offHostLocale?.();
        schemeListeners.clear();
        localeListeners.clear();
        const fn = unmountFn;
        unmountFn = null;
        fn?.();
      };
      panelSignal?.addEventListener?.("abort", cleanup, { once: true });

      const pageApi = {
        id: api.id || "mcp-gateway",
        apiVersion: api.apiVersion || 1,
        hostTarget: "web",
        get locale() {
          return currentLocale;
        },
        get colorScheme() {
          return currentScheme;
        },
        signal: panelSignal,
        backend: api.backend,
        assets: api.assets,
        storage: api.storage,
        navigate: api.navigate,
        harnesses: api.harnesses,
        onLocaleChange: (cb) => {
          localeListeners.add(cb);
          return () => localeListeners.delete(cb);
        },
        onColorSchemeChange: (cb) => {
          schemeListeners.add(cb);
          return () => schemeListeners.delete(cb);
        },
      };

      void Promise.resolve(mount(container, pageApi)).then((fn) => {
        if (disposed) {
          fn?.();
        } else {
          unmountFn = fn;
        }
      });

      return cleanup;
    },
  });

  api.track?.(disposePanel);
  return () => {
    disposePanel?.();
  };
}
