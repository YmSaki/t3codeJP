// Runs the bundled Cua Driver for agents on this machine's backend, and decides what may reach the foreground.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The driver path is checked synchronously when a call needs it.
import * as NodeFS from "node:fs";

import {
  DesktopComputerCommand,
  DesktopComputerEvent,
  type ClientSettings,
  type ComputerUseForegroundMode,
  type ComputerUseToolResult,
  type DesktopComputerCommand as DesktopComputerCommandType,
  type DesktopComputerEvent as DesktopComputerEventType,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts";
import { DESKTOP_APP_ID } from "@t3tools/shared/productIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { MacPermission } from "../permissions/MacPermission.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import {
  deliveringToolNames,
  isBackgroundUnavailable,
  listTools,
  prepareCall,
  textResult,
  toToolResult,
  withDelivery,
  type DriverCallResult,
} from "./computerUsePolicy.ts";
import { startCuaDriver, type CuaDriverClient } from "./CuaDriverClient.ts";
import { runInForeground, type ScreenRect } from "./ForegroundGate.ts";

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopComputerCommand));
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopComputerEvent));
const lineEncoder = new TextEncoder();

const OFF = "Computer Use is off. The user can turn it on in Settings → Computer Use.";

export class DesktopComputerUse extends Context.Service<
  DesktopComputerUse,
  {
    readonly configure: (settings: ClientSettings) => Effect.Effect<void>;
    readonly events: Stream.Stream<Uint8Array>;
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/computerUse/DesktopComputerUse") {}

interface WindowRecord {
  readonly window_id?: unknown;
  readonly bounds?: Partial<ScreenRect>;
  readonly z_index?: unknown;
  readonly is_on_screen?: unknown;
}

const isRect = (bounds: Partial<ScreenRect> | undefined): bounds is ScreenRect =>
  bounds !== undefined &&
  [bounds.x, bounds.y, bounds.width, bounds.height].every((value) => typeof value === "number") &&
  (bounds.width ?? 0) > 0 &&
  (bounds.height ?? 0) > 0;

/** The window a call acts on, so the notice can frame it. */
const targetBounds = async (
  driver: CuaDriverClient,
  args: Readonly<Record<string, unknown>>,
): Promise<ScreenRect | undefined> => {
  if (typeof args.pid !== "number") return undefined;
  const listed = await driver.call("list_windows", { pid: args.pid });
  const windows = (listed.structuredContent as { windows?: WindowRecord[] } | undefined)?.windows;
  if (!Array.isArray(windows)) return undefined;
  const match =
    windows.find((window) => window.window_id === args.window_id) ??
    windows
      .filter((window) => window.is_on_screen === true)
      .toSorted((a, b) => Number(b.z_index ?? -1) - Number(a.z_index ?? -1))[0];
  return isRect(match?.bounds) ? match.bounds : undefined;
};

const withNote = (result: DriverCallResult, note: string): ComputerUseToolResult => {
  const converted = toToolResult(result);
  return { ...converted, content: [...converted.content, { type: "text", text: note }] };
};

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const outbox = yield* PubSub.unbounded<DesktopComputerEventType>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  let enabled = false;
  let foreground: ComputerUseForegroundMode = "never";
  let driver: Promise<CuaDriverClient> | undefined;
  const running = new Map<string, AbortController>();
  // One notice at a time: two agents must not front windows over each other.
  let foregroundQueue: Promise<unknown> = Promise.resolve();

  const emit = (event: DesktopComputerEventType) => runFork(PubSub.publish(outbox, event));

  const executablePath = () => {
    const name = environment.platform === "win32" ? "cua-driver.exe" : "cua-driver";
    const candidates = environment.isPackaged
      ? [environment.path.join(environment.resourcesPath, "cua-driver", name)]
      : [
          process.env.T3CODE_CUA_DRIVER_PATH,
          environment.path.join(environment.rootDir, "apps", "desktop", ".cua-driver", name),
        ];
    return candidates.find(
      (candidate): candidate is string => candidate !== undefined && NodeFS.existsSync(candidate),
    );
  };

  // The driver inherits this app's grants; macOS caches them per process, so ask before it starts.
  const missingMacPermissions = (): MacPermission[] =>
    environment.platform !== "darwin"
      ? []
      : [
          ...(Electron.systemPreferences.isTrustedAccessibilityClient(false)
            ? []
            : ["accessibility" as const]),
          ...(Electron.systemPreferences.getMediaAccessStatus("screen") === "granted"
            ? []
            : ["screen-recording" as const]),
        ];
  // macOS shows its own dialog for each request. One at a time, so the two do not stack.
  const requestMacPermission = (missing: ReadonlyArray<MacPermission>) => {
    const [first] = missing;
    if (first === "accessibility") Electron.systemPreferences.isTrustedAccessibilityClient(true);
    if (first === "screen-recording") {
      void Electron.desktopCapturer
        .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
        .catch(() => undefined);
    }
  };

  const stopDriver = () => {
    const current = driver;
    driver = undefined;
    for (const controller of running.values()) controller.abort();
    return current?.then((client) => client.close()).catch(() => undefined) ?? Promise.resolve();
  };

  const ensureDriver = () => {
    if (driver) return driver;
    const path = executablePath();
    if (path === undefined) {
      return Promise.reject(new Error("This build of T3CodeJP does not include Cua Driver."));
    }
    const started = startCuaDriver({
      executablePath: path,
      ...(environment.platform === "darwin" ? { hostBundleId: DESKTOP_APP_ID } : {}),
    });
    driver = started;
    void started.then(
      (client) =>
        client.exited.then(() => {
          if (driver === started) driver = undefined;
        }),
      () => {
        if (driver === started) driver = undefined;
      },
    );
    return started;
  };

  const callInForeground = async (
    client: CuaDriverClient,
    tool: string,
    args: Record<string, unknown>,
    first: DriverCallResult,
    signal: AbortSignal,
  ): Promise<ComputerUseToolResult> => {
    if (foreground !== "when-needed") {
      return withNote(
        first,
        "The user allows Computer Use in the background only, so this action was not run. Try another way to reach the same result, or ask the user to do this step.",
      );
    }
    const target = await targetBounds(client, args);
    if (target === undefined) {
      return withNote(
        first,
        "This action needs the window in front, but its window could not be found. Pass the target's pid and window_id.",
      );
    }
    const step = foregroundQueue.then(() =>
      runInForeground({
        target,
        platform: environment.platform,
        signal,
        action: () => client.call(tool, withDelivery(args, "foreground")),
      }),
    );
    foregroundQueue = step.catch(() => undefined);
    const outcome = await step;
    if (outcome.kind === "done") return toToolResult(outcome.value);
    return textResult(
      outcome.reason === "stopped"
        ? "The user stopped this action before it ran. Do not retry it unless the user asks."
        : outcome.reason === "timed-out"
          ? "The user kept working, so this action did not run within its time limit. Try again later or ask the user."
          : "The notice for this action could not be shown, so it did not run.",
    );
  };

  const execute = async (
    command: Extract<DesktopComputerCommandType, { type: "call" | "listTools" }>,
    signal: AbortSignal,
  ): Promise<ComputerUseToolResult> => {
    if (!enabled) return textResult(OFF);
    const missing = missingMacPermissions();
    if (missing.length > 0) {
      requestMacPermission(missing);
      return textResult(
        `macOS has not allowed T3CodeJP to control this Mac (${missing.join(", ")}). macOS asked the user for permission; ask them to allow it, then try again.`,
      );
    }
    let client: CuaDriverClient;
    try {
      client = await ensureDriver();
    } catch (error) {
      return textResult(
        `Cua Driver could not start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (command.type === "listTools") {
      return listTools(client.tools, command.names, client.instructions);
    }
    const prepared = prepareCall(
      command.tool,
      command.arguments,
      deliveringToolNames(client.tools),
    );
    if (!prepared.ok) return prepared.result;
    const first = await client.call(command.tool, prepared.arguments);
    if (!prepared.delivers || !isBackgroundUnavailable(first) || signal.aborted) {
      return toToolResult(first);
    }
    return callInForeground(client, command.tool, prepared.arguments, first, signal);
  };

  const handleCommandLine = (line: string) =>
    Effect.sync(() => {
      const decoded = decodeCommand(line);
      if (Option.isNone(decoded)) return;
      const command = decoded.value;
      if (command.type === "cancel") {
        running.get(command.id)?.abort();
        return;
      }
      const controller = new AbortController();
      running.set(command.id, controller);
      void execute(command, controller.signal)
        .catch((error: unknown) =>
          textResult(
            `Computer Use failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        .then((result) => {
          running.delete(command.id);
          emit({ type: "result", id: command.id, result });
        });
    });

  const configure = (settings: ClientSettings) =>
    Effect.sync(() => {
      foreground = settings.computerUseForeground;
      if (settings.computerUseEnabled === enabled) return;
      enabled = settings.computerUseEnabled;
      if (!enabled) void stopDriver();
      else requestMacPermission(missingMacPermissions());
      emit({ type: "state", enabled });
    });

  yield* Effect.addFinalizer(() => Effect.promise(stopDriver));
  // Read before any backend starts, so the first state it hears is the real one.
  const stored = yield* clientSettings.get.pipe(Effect.orElseSucceed(() => Option.none()));
  const initial = Option.getOrElse(stored, () => DEFAULT_CLIENT_SETTINGS);
  enabled = initial.computerUseEnabled;
  foreground = initial.computerUseForeground;

  return DesktopComputerUse.of({
    configure,
    // Subscribes before announcing, so a new backend learns the state it starts with.
    events: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(outbox);
        yield* PubSub.publish(outbox, { type: "state", enabled });
        return Stream.fromSubscription(subscription);
      }),
    ).pipe(Stream.map((event) => lineEncoder.encode(`${encodeEvent(event)}\n`))),
    handleCommandLine,
  });
});

export const layer = Layer.effect(DesktopComputerUse, make);
