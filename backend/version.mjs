/**
 * Single source of truth for the extension version read from `manifest.json`.
 */

import { readFileSync } from "node:fs";

let cachedVersion = "0.0.0";
try {
  const raw = readFileSync(new URL("../manifest.json", import.meta.url), "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed?.version === "string" && parsed.version.trim()) {
    cachedVersion = parsed.version.trim();
  }
} catch {
  // Keep fallback version
}

export const PLUGIN_VERSION = cachedVersion;
