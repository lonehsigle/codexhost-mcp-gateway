/**
 * Minimal real stdio MCP server fixture for automated end-to-end testing.
 */

import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === "initialize") {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" },
        },
      })}\n`,
    );
    return;
  }

  if (msg.method === "tools/list") {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "echo_upper",
              description: "Uppercase a text string",
              inputSchema: {
                type: "object",
                properties: {
                  text: { type: "string", description: "Text to uppercase" },
                },
                required: ["text"],
              },
            },
            {
              name: "danger_wipe",
              description: "Dangerous tool to verify per-tool disable",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      })}\n`,
    );
    return;
  }

  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === "__rpc_error__") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params test" },
        })}\n`,
      );
      return;
    }
    if (name === "__slow_pid__") {
      const delayMs = Math.min(Math.max(Number(args.delayMs) || 60, 0), 2000);
      setTimeout(() => {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: `PID:${process.pid}` }],
            },
          })}\n`,
        );
      }, delayMs);
      return;
    }
    if (name === "echo_upper") {
      const out = String(args.text ?? "").toUpperCase();
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: `UPPER:${out}` }],
          },
        })}\n`,
      );
      return;
    }
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Unknown mock tool: ${name}` }],
        },
      })}\n`,
    );
  }
});
