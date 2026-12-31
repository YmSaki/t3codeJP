// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns the driver child and its stdio protocol outside any Effect fiber.
// Speaks MCP over the stdio of one `cua-driver mcp --embedded --direct` child; no socket or pipe other processes could reach.
import * as NodeChildProcess from "node:child_process";

import type { DriverCallResult, DriverTool } from "./computerUsePolicy.ts";

const START_TIMEOUT_MS = 20_000;
const CLOSE_GRACE_MS = 3_000;

export interface CuaDriverClient {
  readonly instructions: string;
  readonly tools: ReadonlyArray<DriverTool>;
  /** Aborting tells the driver to cancel and rejects at once, without waiting for its answer. */
  readonly call: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<DriverCallResult>;
  /** Resolves when the driver exits, for any reason. */
  readonly exited: Promise<void>;
  readonly close: () => Promise<void>;
  /** Ends the driver at once, with any input it is still sending. */
  readonly kill: () => void;
}

export interface StartCuaDriverOptions {
  readonly executablePath: string;
  /** macOS: the app's bundle id, echoed by `check_permissions` to confirm TCC attribution. */
  readonly hostBundleId?: string;
}

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
}

export const startCuaDriver = async (options: StartCuaDriverOptions): Promise<CuaDriverClient> => {
  const child = NodeChildProcess.spawn(options.executablePath, ["mcp", "--embedded", "--direct"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      // Embedded: inherit this app's permission grants, never prompt or relaunch on its own.
      CUA_DRIVER_EMBEDDED: "1",
      ...(options.hostBundleId ? { CUA_DRIVER_HOST_BUNDLE_ID: options.hostBundleId } : {}),
      // The bundled version is pinned and verified at build time, and nothing is reported upstream.
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    },
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let nextId = 1;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  // Drained so a chatty driver cannot fill the pipe and stall.
  child.stderr.resume();
  void exited.then(() => {
    for (const resolve of pending.values()) resolve({ error: { message: "Cua Driver exited." } });
    pending.clear();
  });

  const send = (message: unknown) => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const request = (method: string, params: unknown, signal?: AbortSignal): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Cancelled."));
        return;
      }
      if (child.exitCode !== null || !child.stdin.writable) {
        reject(new Error("Cua Driver is not running."));
        return;
      }
      const id = nextId++;
      const cancel = () => {
        if (!pending.delete(id)) return;
        send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, reason: "Stopped by the user." },
        });
        reject(new Error("Cancelled."));
      };
      signal?.addEventListener("abort", cancel, { once: true });
      pending.set(id, (response) => {
        signal?.removeEventListener("abort", cancel);
        if (response.error) {
          reject(new Error(response.error.message ?? "Cua Driver request failed."));
        } else {
          resolve(response.result);
        }
      });
      send({ jsonrpc: "2.0", id, method, params });
    });

  const close = async () => {
    if (child.exitCode !== null) return;
    // The driver shuts its runtime down on stdin EOF; kill only if it does not.
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), CLOSE_GRACE_MS);
    await exited;
    clearTimeout(timer);
  };

  try {
    const started = await Promise.race([
      (async () => {
        const initialized = (await request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "T3CodeJP", version: "1" },
        })) as { instructions?: string };
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        const listed = (await request("tools/list", {})) as { tools?: DriverTool[] };
        return { instructions: initialized.instructions ?? "", tools: listed.tools ?? [] };
      })(),
      exited.then(() => Promise.reject(new Error("Cua Driver exited while starting."))),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Cua Driver did not start in time.")), START_TIMEOUT_MS),
      ),
    ]);
    return {
      ...started,
      call: (name, args, signal) =>
        request("tools/call", { name, arguments: args }, signal) as Promise<DriverCallResult>,
      exited,
      close,
      kill: () => void child.kill(),
    };
  } catch (error) {
    await close();
    throw error;
  }
};
