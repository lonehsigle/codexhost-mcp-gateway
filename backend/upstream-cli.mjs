import { spawn } from "node:child_process";
import {
  buildCliInputSchema,
  cliArgName,
  expandUserHomePlaceholder,
  findMissingEnvVars,
  resolveEnvPlaceholders,
} from "../shared/models.mjs";
import { expandUserPath } from "./store.mjs";

const MAX_OUTPUT_BYTES = 512 * 1024;
const BASE_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "PATHEXT"];

function prepareCommand(cli, inputs, home, runtimeEnv) {
  if (cli.enabled !== true) throw new Error("CLI tool is disabled");
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new Error("Expected a CLI arguments object");
  const schema = buildCliInputSchema(cli.args);
  if (Object.keys(inputs).some((key) => !Object.hasOwn(schema.properties, key))) {
    throw new Error("Unexpected CLI argument");
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(inputs, key) || typeof inputs[key] !== "string" || inputs[key].includes("\0")) {
      throw new Error(`Expected a string for CLI argument '${key}'`);
    }
  }
  const missing = findMissingEnvVars(cli, runtimeEnv);
  if (missing.length) throw new Error(`Missing CLI environment variables: ${missing.join(", ")}`);
  const expand = (text) => resolveEnvPlaceholders(expandUserHomePlaceholder(text, home), runtimeEnv);
  const env = {};
  for (const key of BASE_ENV_KEYS) {
    if (runtimeEnv[key] !== undefined) env[key] = runtimeEnv[key];
  }
  for (const [key, value] of Object.entries(cli.env)) env[key] = expand(value);
  const separator = cli.args.indexOf("--");
  const args = cli.args.map((template, index) => {
    const key = cliArgName(template);
    if (!key) return expand(template);
    const value = inputs[key];
    if (template.startsWith("--")) return template.slice(0, template.indexOf("{")) + value;
    if (value.startsWith("-") && (separator === -1 || index < separator)) {
      throw new Error(`CLI argument '${key}' cannot start with '-' before --`);
    }
    return value;
  });
  const command = expand(cli.command);
  return {
    command: /^~[\\/]/.test(command) ? expandUserPath(command, home) : command,
    args,
    cwd: cli.cwd ? expandUserPath(expand(cli.cwd), home) : undefined,
    env,
  };
}

export class CliManager {
  constructor({ home, runtimeEnv, getProxyEnv = null }) {
    this.home = home;
    this.runtimeEnv = runtimeEnv;
    this.getProxyEnv = typeof getProxyEnv === "function" ? getProxyEnv : null;
    this.active = new Set();
    this.disposed = false;
  }

  async run(cli, inputs) {
    if (this.disposed) throw new Error("CLI manager is disposed");
    if (this.active.size >= 8) throw new Error("Too many CLI processes running");
    const extraProxyEnv = this.getProxyEnv ? this.getProxyEnv() : null;
    const effectiveRuntimeEnv =
      extraProxyEnv && Object.keys(extraProxyEnv).length > 0
        ? { ...extraProxyEnv, ...this.runtimeEnv }
        : this.runtimeEnv;
    const { command, args, cwd, env } = prepareCommand(cli, inputs, this.home, effectiveRuntimeEnv);
    if (extraProxyEnv) {
      for (const [k, v] of Object.entries(extraProxyEnv)) {
        if (env[k] === undefined && env[k.toLowerCase()] === undefined) env[k] = v;
      }
    }
    return new Promise((resolve, reject) => {
      const detached = process.platform !== "win32";
      const child = spawn(command, args, {
        cwd, env, detached, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout = [];
      const stderr = [];
      let size = 0;
      let failure = null;
      const stop = (reason) => {
        if (failure) return;
        failure = new Error(reason);
        if (detached && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        } else {
          child.kill("SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
      };
      this.active.add(stop);
      const timer = setTimeout(() => stop(`CLI timed out after ${cli.timeoutMs} ms`), cli.timeoutMs);
      for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
        stream.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_OUTPUT_BYTES) stop("CLI output exceeds 512 KiB");
          else chunks.push(chunk);
        });
        stream.on("error", () => stop("Failed to read CLI output"));
      }
      child.once("error", (error) => {
        failure ??= new Error(`CLI failed to start (${error.code || "unknown"}). Check executable and working directory.`);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        this.active.delete(stop);
        if (failure) return reject(failure);
        const output = Buffer.concat(stdout).toString("utf8");
        const diagnostic = Buffer.concat(stderr).toString("utf8");
        const content = [];
        if (code !== 0) {
          content.push({ type: "text", text: signal ? `CLI stopped by ${signal}` : `CLI exited with code ${code}` });
        }
        if (output || (code === 0 && !diagnostic)) content.push({ type: "text", text: output });
        if (diagnostic) content.push({ type: "text", text: `stderr: ${diagnostic}` });
        resolve({ ...(code !== 0 ? { isError: true } : {}), content });
      });
    });
  }

  dispose() {
    this.disposed = true;
    for (const stop of this.active) stop("CLI invocation cancelled");
  }
}
