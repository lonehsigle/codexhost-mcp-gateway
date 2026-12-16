/**
 * CodexHost Web host entry — registers "MCP Unified Gateway / MCP 聚合网关"
 * directly in the CH Web primary left sidebar via `api.panels.register({ placement: "main" })`
 * while reusing the exact same cross-platform page implementation (`../page/index.mjs`).
 */

import { mount } from "../page/index.mjs";

function detectColorScheme(doc) {
  const body = doc?.body;
  const html = doc?.documentElement;
  if (
    body?.hasAttribute("data-ds-dark-theme") ||
    html?.hasAttribute("data-ds-dark-theme") ||
    html?.getAttribute("data-theme") === "dark" ||
    body?.getAttribute("data-theme") === "dark" ||
    html?.classList.contains("dark") ||
    body?.classList.contains("dark")
  ) {
    return "dark";
  }
  const win = doc?.defaultView;
  if (html && win?.getComputedStyle) {
    const scheme = win.getComputedStyle(html).colorScheme;
    if (scheme === "dark") return "dark";
    if (scheme === "light") return "light";
  }
  if (win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
    return "dark";
  }
  return "light";
}

function detectLocale(doc) {
  const lang = doc?.documentElement?.lang || doc?.defaultView?.navigator?.language || "zh-CN";
  return lang.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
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

      let currentScheme = detectColorScheme(doc);
      let currentLocale = detectLocale(doc);

      const applyContainerHostAttrs = () => {
        container.lang = currentLocale;
        container.style.colorScheme = currentScheme;
      };
      applyContainerHostAttrs();

      const syncAppearance = () => {
        const nextScheme = detectColorScheme(doc);
        if (nextScheme !== currentScheme) {
          currentScheme = nextScheme;
          applyContainerHostAttrs();
          for (const fn of schemeListeners) fn(currentScheme);
        }
        const nextLocale = detectLocale(doc);
        if (nextLocale !== currentLocale) {
          currentLocale = nextLocale;
          applyContainerHostAttrs();
          for (const fn of localeListeners) fn(currentLocale);
        }
      };

      const observer = new MutationObserver(syncAppearance);
      if (doc?.body) {
        observer.observe(doc.body, {
          attributes: true,
          attributeFilter: ["data-ds-dark-theme", "class", "data-theme"],
        });
      }
      if (doc?.documentElement) {
        observer.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ["lang", "data-theme", "data-ds-dark-theme", "class"],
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
