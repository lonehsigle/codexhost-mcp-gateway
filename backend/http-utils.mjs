/**
 * Bounded HTTP response readers (zero external dependencies) to protect the gateway
 * against oversized or stalled upstream responses.
 */

export async function readBoundedText(
  res,
  { maxBytes = 2 * 1024 * 1024, throwOnOverflow = false } = {},
) {
  if (!res) return { text: "", truncated: false, bytes: 0 };
  if (!res.body || typeof res.body.getReader !== "function") {
    const raw = await res.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength > maxBytes) {
      if (throwOnOverflow) {
        throw new Error(`HTTP response exceeds ${maxBytes} byte limit`);
      }
      return {
        text: buf.subarray(0, maxBytes).toString("utf8"),
        truncated: true,
        bytes: maxBytes,
      };
    }
    return { text: raw, truncated: false, bytes: buf.byteLength };
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        if (throwOnOverflow) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response exceeds ${maxBytes} byte limit`);
        }
        const remaining = Math.max(0, maxBytes - totalBytes);
        if (remaining > 0) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return {
    text: Buffer.concat(chunks, totalBytes).toString("utf8"),
    truncated,
    bytes: totalBytes,
  };
}

export async function readBoundedJson(res, maxBytes = 1024 * 1024) {
  if (res && !res.body && typeof res.text !== "function" && typeof res.json === "function") {
    const data = await res.json();
    const bytes = Buffer.byteLength(JSON.stringify(data ?? null), "utf8");
    if (bytes > maxBytes) {
      throw new Error(`HTTP response exceeds ${maxBytes} byte limit`);
    }
    return data;
  }
  const { text } = await readBoundedText(res, { maxBytes, throwOnOverflow: true });
  return JSON.parse(text);
}
