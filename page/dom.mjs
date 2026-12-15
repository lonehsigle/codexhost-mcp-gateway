/**
 * Lightweight zero-dependency DOM, SVG icon, and clipboard helpers for Desktop + Web page.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export const TOOL_PAGE_SIZE = 25;

export function filterTools(tools, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return tools;
  return tools.filter((tool) =>
    [tool.originalName, tool.exposedName, tool.description].some((value) => value?.toLowerCase().includes(needle)),
  );
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  let deferredValue;
  const hasDeferredValue = tag === "select" && attrs && typeof attrs === "object" && "value" in attrs;
  if (attrs && typeof attrs === "object") {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (hasDeferredValue && key === "value") {
        deferredValue = val;
        continue;
      }
      if (key === "className") {
        node.className = String(val);
      } else if (key === "style" && typeof val === "object") {
        Object.assign(node.style, val);
      } else if (key === "dataset" && typeof val === "object") {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key in node && key !== "list" && key !== "type" && key !== "role") {
        try {
          node[key] = val;
        } catch {
          node.setAttribute(key, String(val));
        }
      } else if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  const appendChild = (child) => {
    if (child === undefined || child === null || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) appendChild(item);
      return;
    }
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
      return;
    }
    node.appendChild(child);
  };
  for (const child of children) appendChild(child);
  if (hasDeferredValue && deferredValue !== undefined && deferredValue !== null) {
    node.value = String(deferredValue);
  }
  return node;
}

export function svgIcon(name, size = 15) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const paths = {
    hub: [
      "M12 2L2 7l10 5 10-5-10-5z",
      "M2 17l10 5 10-5",
      "M2 12l10 5 10-5",
    ],
    plus: ["M12 5v14", "M5 12h14"],
    copy: [
      "M8 8h11a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z",
      "M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3",
    ],
    check: ["M20 6L9 17l-5-5"],
    edit: [
      "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
      "M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z",
    ],
    trash: [
      "M3 6h18",
      "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6",
      "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
    ],
    refresh: [
      "M23 4v6h-6",
      "M1 20v-6h6",
      "M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15",
    ],
    play: ["M5 3l14 9-14 9V3z"],
    folder: ["M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"],
    search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M21 21l-4.35-4.35"],
    sliders: [
      "M4 21v-7",
      "M4 10V3",
      "M12 21v-9",
      "M12 8V3",
      "M20 21v-5",
      "M20 12V3",
      "M1 14h6",
      "M9 8h6",
      "M17 16h6",
    ],
    share: [
      "M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8",
      "M16 6l-4-4-4 4",
      "M12 2v13",
    ],
    close: ["M18 6L6 18", "M6 6l12 12"],
    chevronDown: ["M6 9l6 6 6-6"],
    chevronRight: ["M9 18l6-6-6-6"],
    key: [
      "M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4",
    ],
    globe: [
      "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z",
      "M2 12h20",
      "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z",
    ],
    terminal: ["M4 17l6-6-6-6", "M12 19h8"],
    sparkles: [
      "M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z",
      "M5 3v4",
      "M3 5h4",
      "M19 17v4",
      "M17 19h4",
    ],
    lock: [
      "M7 11V7a5 5 0 0 1 10 0v4",
      "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z",
    ],
    shield: [
      "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
      "M9 12l2 2 4-4",
    ],
    fileCode: [
      "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z",
      "M14 2v6h6",
      "M10 13l-2 2 2 2",
      "M14 13l2 2-2 2",
    ],
    radar: [
      "M12 2a10 10 0 1 0 10 10",
      "M12 6a6 6 0 1 0 6 6",
      "M12 12l7-7",
      "M12 12h.01",
    ],
    externalLink: [
      "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
      "M15 3h6v6",
      "M10 14L21 3",
    ],
    rss: [
      "M4 11a9 9 0 0 1 9 9",
      "M4 4a16 16 0 0 1 16 16",
      "M5 19a1 1 0 1 0 0.01 0",
    ],
    book: [
      "M4 19.5A2.5 2.5 0 0 1 6.5 17H20",
      "M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z",
    ],
    download: [
      "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
      "M7 10l5 5 5-5",
      "M12 15V3",
    ],
    fileText: [
      "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z",
      "M14 2v6h6",
      "M16 13H8",
      "M16 17H8",
      "M10 9H8",
    ],
    alertTriangle: [
      "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
      "M12 9v4",
      "M12 17h.01",
    ],
  };

  for (const d of paths[name] || paths.hub) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

export async function copyToClipboard(text) {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function formatShortTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function pathText(value) {
  const parts = String(value ?? "").split(/([/\\])/);
  const nodes = [];
  for (const part of parts) {
    if (!part) continue;
    nodes.push(document.createTextNode(part));
    if (part === "/" || part === "\\") {
      nodes.push(document.createElement("wbr"));
    }
  }
  return nodes;
}

/**
 * Lightweight zero-dependency code editor with synchronized line-number gutter.
 */
export function codeEditor(attrs = {}) {
  const { onInput, minHeight, readOnly, className, ...rest } = attrs;
  const gutter = el("pre", { className: "mg-code-gutter", "aria-hidden": "true" });
  const updateGutter = (val) => {
    const count = Math.max(1, String(val ?? "").split("\n").length);
    const lines = [];
    for (let i = 1; i <= count; i += 1) lines.push(String(i));
    gutter.textContent = lines.join("\n");
  };
  updateGutter(rest.value ?? "");

  const input = el("textarea", {
    ...rest,
    readOnly: Boolean(readOnly),
    className: `mg-code-editor-input ${className || ""}`.trim(),
    spellcheck: false,
    wrap: "off",
    style: minHeight ? { minHeight } : undefined,
    onInput: (e) => {
      updateGutter(e.target.value);
      onInput?.(e);
    },
    onScroll: (e) => {
      gutter.scrollTop = e.target.scrollTop;
    },
  });

  return el("div", { className: `mg-code-editor ${readOnly ? "is-readonly" : ""}` }, gutter, input);
}

export function buildSampleArgsFromSchema(schema) {
  const props = schema && typeof schema.properties === "object" ? schema.properties : {};
  const sample = {};
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== "object") {
      sample[key] = "";
      continue;
    }
    if (prop.default !== undefined) {
      sample[key] = prop.default;
    } else if (prop.type === "integer" || prop.type === "number") {
      sample[key] = 0;
    } else if (prop.type === "boolean") {
      sample[key] = false;
    } else if (prop.type === "array") {
      sample[key] = [];
    } else if (prop.type === "object") {
      sample[key] = {};
    } else {
      sample[key] = "";
    }
  }
  return JSON.stringify(sample, null, 2);
}
