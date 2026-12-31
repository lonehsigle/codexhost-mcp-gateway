/**
 * Pure-Node ZIP packager & validator for CodexHost Host Extension (`manifestVersion: 2`).
 * Outputs `dist/mcp-gateway-<version>.zip` ready for direct drag-and-drop import into CodexHost Desktop/Web.
 */

import crypto from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const INCLUDE_PATHS = [
  "manifest.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "assets",
  "shared",
  "page",
  "web",
  "backend",
];

// Keep web/style.css strictly synced with page/style.css so CH Web sidebar and Desktop page stay identical
await mkdir(path.join(rootDir, "web"), { recursive: true });
await writeFile(path.join(rootDir, "web", "style.css"), await readFile(path.join(rootDir, "page", "style.css")));

async function collectFiles(relPath, out) {
  const abs = path.join(rootDir, relPath);
  const info = await stat(abs);
  if (info.isDirectory()) {
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      await collectFiles(path.posix.join(relPath, entry.name), out);
    }
  } else if (info.isFile()) {
    const bytes = await readFile(abs);
    out.push({ name: relPath.replaceAll("\\", "/"), bytes });
  }
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, bytes } of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(bytes) >>> 0;
    const deflated = deflateRawSync(bytes, { level: 9 });
    const useDeflate = deflated.length < bytes.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : bytes;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const files = [];
for (const p of INCLUDE_PATHS) {
  await collectFiles(p, files);
}
files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const manifestEntry = files.find((f) => f.name === "manifest.json");
if (!manifestEntry) throw new Error("Missing manifest.json");
const manifest = JSON.parse(manifestEntry.bytes.toString("utf8"));

if (manifest.manifestVersion !== 2) {
  throw new Error(`Expected manifestVersion 2, got ${manifest.manifestVersion}`);
}
if ("permissions" in manifest) {
  throw new Error("manifest.json must not declare `permissions` to stay compatible across CodexHost versions");
}

// Validate against CodexHost 0.45+ hostExtensionManifestV2Schema & packageLimit rules
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;
const ALLOWED_SUFFIX_RE = /\.(?:js|mjs|cjs|css|json|png|jpe?g|webp|gif|woff2|md|txt|svg|ts|tsx|ya?ml)$/iu;
const ALLOWED_BASENAME_RE = /^(?:licen[cs]e|notice|\.gitignore|\.gitattributes)$/iu;
const UNSAFE_STATIC_PATTERNS = [
  { label: "eval()", re: /\beval\s*\(/ },
  { label: "new Function()", re: /\bnew\s+Function\s*\(/ },
];

const canonicalSeen = new Set();
for (const f of files) {
  const canonical = f.name.normalize("NFC").toLowerCase();
  if (canonical === ".host-extension-generation.json") {
    throw new Error(`Forbidden internal index file in package: ${f.name}`);
  }
  if (canonicalSeen.has(canonical)) {
    throw new Error(`Duplicate canonical path in package: ${f.name}`);
  }
  canonicalSeen.add(canonical);
  const parts = f.name.split("/");
  if (parts.length > 32) {
    throw new Error(`Resource path exceeds 32 segments: ${f.name}`);
  }
  if (/[\x00-\x1f\x7f<>"|*]/u.test(f.name) || parts.some((p) => /[. ]$/u.test(p) || RESERVED_NAME_RE.test(p))) {
    throw new Error(`Non-portable extension resource path: ${f.name}`);
  }
  if (!ALLOWED_SUFFIX_RE.test(f.name) && !ALLOWED_BASENAME_RE.test(path.posix.basename(f.name))) {
    throw new Error(`Unsupported extension package file: ${f.name}`);
  }
  if (/\.(?:mjs|cjs|js)$/i.test(f.name)) {
    const src = f.bytes.toString("utf8");
    for (const pat of UNSAFE_STATIC_PATTERNS) {
      if (pat.re.test(src)) {
        throw new Error(`Static scan warning (${pat.label}) in ${f.name}`);
      }
    }
  }
}

for (const [field, maxLen] of [
  ["name", 128],
  ["description", 4096],
  ["details", 16384],
]) {
  const val = manifest[field];
  if (!val) continue;
  for (const lang of ["en", "zh-CN"]) {
    if (typeof val[lang] === "string" && val[lang].length > maxLen) {
      throw new Error(`manifest.${field}.${lang} exceeds ${maxLen} char limit`);
    }
  }
}

const frontendEntries = [manifest.page?.entry, manifest.widget?.entry, manifest.web?.entry]
  .filter(Boolean)
  .map((p) => p.normalize("NFC").toLowerCase());
if (manifest.backend?.entry && frontendEntries.includes(manifest.backend.entry.normalize("NFC").toLowerCase())) {
  throw new Error("A backend entry cannot also be a frontend entry");
}
for (const entryPath of [
  manifest.page?.entry,
  manifest.page?.style,
  manifest.web?.entry,
  manifest.web?.style,
  manifest.backend?.entry,
].filter(Boolean)) {
  if (!files.some((f) => f.name === entryPath)) {
    throw new Error(`Declared manifest entry missing from package: ${entryPath}`);
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function assertPngMagic(entry, label) {
  if (entry.name.toLowerCase().endsWith(".png")) {
    if (entry.bytes.length < 8 || !entry.bytes.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error(`${label} is not a valid PNG file: ${entry.name}`);
    }
  }
}

const iconEntry = files.find((f) => f.name === manifest.icon);
if (!iconEntry || iconEntry.bytes.length > 128 * 1024) {
  throw new Error("Icon missing or exceeds 128 KiB limit");
}
assertPngMagic(iconEntry, "Icon");
let totalScreenshotsBytes = 0;
for (const shotPath of manifest.screenshots || []) {
  const shotEntry = files.find((f) => f.name === shotPath);
  if (!shotEntry || shotEntry.bytes.length > 512 * 1024) {
    throw new Error(`Screenshot missing or exceeds 512 KiB limit: ${shotPath}`);
  }
  assertPngMagic(shotEntry, "Screenshot");
  totalScreenshotsBytes += shotEntry.bytes.length;
}
if (totalScreenshotsBytes > 2 * 1024 * 1024) {
  throw new Error("Total screenshots size exceeds 2 MiB limit");
}
const backendEntry = files.find((f) => f.name === manifest.backend?.entry);
if (!backendEntry || backendEntry.bytes.length > 2 * 1024 * 1024) {
  throw new Error("Backend entry missing or exceeds 2 MiB limit");
}

const distDir = path.join(rootDir, "dist");
await mkdir(distDir, { recursive: true });
const outFile = path.join(distDir, `${manifest.id}-${manifest.version}.zip`);
const zipBytes = buildZip(files);
await writeFile(outFile, zipBytes);
const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");

console.log(`Packed ${files.length} files -> ${outFile} (${zipBytes.length} bytes, sha256=${sha256})`);
for (const f of files) {
  console.log(`  - ${f.name} (${f.bytes.length} B)`);
}
