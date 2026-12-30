// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { DEVICE_HUB_VERSION, AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import {
  SSH_DEVICE_ROOT,
  quoteRemoteArg,
  remoteDeviceEnvironment,
  remoteDeviceScript,
} from "./sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// Installed JDKs at these fixed paths would win over the fixtures, so the Java cases run without them.
const hostFreeEnvironment = remoteDeviceEnvironment
  .replace(":/opt/homebrew/bin:/usr/local/bin", "")
  .replace(" /opt/android-studio/jbr", "")
  .replace(" /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home", "");

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const agentEntry = (home: string, version = AGENT_DEVICE_VERSION) =>
  NodePath.join(
    home,
    SSH_DEVICE_ROOT,
    "tools",
    `agent-device@${version}`,
    "node_modules/agent-device/bin/agent-device.mjs",
  );

/** Installs a fake agent-device CLI the way the script does, so its path passes provenance. */
const installAgentCli = async (home: string, calls: string, failMarker: string) => {
  const entry = agentEntry(home);
  await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
  await NodeFSP.writeFile(
    entry,
    `import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (fs.existsSync(${JSON.stringify(failMarker)})) process.exit(1);
const stateDir = process.argv[process.argv.indexOf("--state-dir") + 1];
const pid = JSON.parse(fs.readFileSync(stateDir + "/daemon.json", "utf8")).pid;
if (pid) process.kill(pid, "SIGTERM");`,
  );
  await NodeFSP.writeFile(
    NodePath.join(
      home,
      SSH_DEVICE_ROOT,
      "tools",
      `agent-device@${AGENT_DEVICE_VERSION}`,
      ".install-complete",
    ),
    AGENT_DEVICE_VERSION,
  );
  return entry;
};

const executable = async (file: string, body = "exit 0") => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const completeSdk = async (sdk: string, adb = "echo Android Debug Bridge") => {
  await executable(NodePath.join(sdk, "platform-tools/adb"), adb);
  await executable(NodePath.join(sdk, "emulator/emulator"));
  await executable(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"));
};

/** Runs the probe through the SSH shell setup, then `after` in that same shell. */
const probeAndroid = (setup: (home: string) => Promise<Record<string, string>>, after = "true") =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-sdk-"));
    try {
      const env = await setup(home);
      await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
      const probe = NodePath.join(home, "probe.cjs");
      await NodeFSP.writeFile(probe, remoteDeviceScript(SSH_DEVICE_ROOT, "fixture", "probe"));
      const result = await exec(
        "/bin/sh",
        ["-c", `${remoteDeviceEnvironment}\n"$NODE" "$PROBE" && ${after}`],
        {
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            NODE: process.execPath,
            PROBE: probe,
            ...env,
          },
        },
      );
      const [inventory = "", ...rest] = result.stdout.trim().split("\n");
      const android = JSON.parse(inventory).platforms.find(
        (entry: { platform: string }) => entry.platform === "android",
      );
      return { android, after: rest.join("\n") };
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

it.effect.skipIf(windowsHost)("does not offer Android when the SDK adb cannot run", () =>
  Effect.gen(function* () {
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await completeSdk(sdk, "exit 1");
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({ platform: "android", available: false, reason: expect.any(String) });
  }),
);

it.effect.skipIf(windowsHost)("does not offer Android when SDK tools are directories", () =>
  Effect.gen(function* () {
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await executable(NodePath.join(sdk, "platform-tools/adb"), "echo Android Debug Bridge");
      await NodeFSP.mkdir(NodePath.join(sdk, "emulator/emulator"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"), {
        recursive: true,
      });
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({
      platform: "android",
      available: false,
      reason: expect.stringContaining("Android Emulator"),
    });
  }),
);

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      // Incomplete default locations must not shadow the configured SDK.
      await NodeFSP.mkdir(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, "Android/Sdk"), { recursive: true });
      sdk = NodePath.join(home, "custom-sdk");
      await completeSdk(sdk);
      return { ANDROID_SDK_ROOT: sdk };
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds Android Studio Java on macOS when the java launcher has no JDK", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
      try {
        // The macOS java launcher exits with an error when no JDK is installed.
        await executable(
          NodePath.join(home, "bin/java"),
          "echo 'Unable to locate a Java Runtime.' >&2; exit 1",
        );
        const javaHome = NodePath.join(
          home,
          "Applications/Android Studio.app/Contents/jbr/Contents/Home",
        );
        await executable(NodePath.join(javaHome, "bin/java"));
        const result = await exec("/bin/sh", ["-c", `${hostFreeEnvironment}\necho "$JAVA_HOME"`], {
          env: { HOME: home, PATH: NodePath.join(home, "bin"), JAVA_HOME: "" },
        });
        expect(result.stdout.trim()).toBe(javaHome);
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.effect.each([
  { platform: "darwin", expected: "-gpu host -gpu auto" },
  { platform: "linux", expected: "-gpu auto" },
])("starts the hub with token and GPU flags on $platform", ({ platform, expected }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input:
            `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n` +
            remoteDeviceScript(SSH_DEVICE_ROOT, "owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
            EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "-gpu auto",
          },
          encoding: "utf8",
        });
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // Stands in for the hub: it serves /readyz and prints its startup link.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
  console.log("gpu-args=" + process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS);
  console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
        );

        // Earlier hub runs log multibyte text, such as Apple's curly-quoted CoreDevice errors.
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(state, "hub.log"),
          "“Get Display Info” is not supported\n".repeat(20),
          { mode: 0o600 },
        );

        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        const log = await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8");
        expect(log).toContain(`state-dir=${state}\n`);
        expect(log).toContain(`gpu-args=${expected}\n`);
      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("stop kills a hub that ignores SIGTERM instead of leaving it running", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-stop-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript(SSH_DEVICE_ROOT, "owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      let pid: number | undefined;
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // A hub that keeps running through SIGTERM, as one busy shutting down a device can.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        expect(run("start").stderr).toBe("");
        pid = JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).pid;
        expect(run("stop").status).toBe(0);
        let running = true;
        try {
          process.kill(pid!, 0);
        } catch {
          running = false;
        }
        expect(running).toBe(false);
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("stop keeps the hub record and fails when the hub outlives SIGKILL", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-stuck-"));
      // SIGKILL has no effect on a process stuck in uninterruptible I/O; the preload stands in for that.
      const preload = NodePath.join(home, "unkillable.cjs");
      await NodeFSP.writeFile(
        preload,
        `const kill = process.kill.bind(process);
process.kill = (pid, signal) => (signal === "SIGKILL" ? true : kill(pid, signal));`,
      );
      const run = (mode: "start" | "stop", stuck = false) =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript(SSH_DEVICE_ROOT, "owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
            ...(stuck ? { NODE_OPTIONS: `--require ${preload}` } : {}),
          },
          encoding: "utf8",
        });
      let pid: number | undefined;
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        expect(run("start").stderr).toBe("");
        const hubFile = NodePath.join(state, "hub.json");
        pid = JSON.parse(await NodeFSP.readFile(hubFile, "utf8")).pid;
        const stopped = run("stop", true);
        process.kill(pid!, 0);
        expect(JSON.parse(await NodeFSP.readFile(hubFile, "utf8")).pid).toBe(pid);
        expect(JSON.parse(stopped.stdout)).toMatchObject({ hub: "stop_failed" });
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect.skipIf(windowsHost)("keeps a daemon record its missing agent CLI cannot stop", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
    try {
      const state = NodePath.join(home, ".t3/device/hosts/owner");
      const daemonFile = NodePath.join(state, "daemon.json");
      await NodeFSP.mkdir(NodePath.join(home, "bin"));
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(state, "agent.json"),
        JSON.stringify({ entryPath: NodePath.join(home, "missing/agent-device.mjs") }),
      );
      const start = async (pid: number) => {
        await NodeFSP.writeFile(daemonFile, JSON.stringify({ pid, httpPort: 1, token: "claims" }));
        return NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript(SSH_DEVICE_ROOT, "owner", "start"),
          env: { HOME: home, PATH: NodePath.join(home, "bin") },
          encoding: "utf8",
        });
      };
      // This test process stands in for a daemon that is still running.
      expect((await start(process.pid)).stderr).toContain("Could not stop the agent-device daemon");
      expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
      const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
      expect((await start(exited)).stderr).toContain("Android SDK was not found");
      await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

/** A remote HOME with stand-in hub and daemon processes for the stop mode. */
const withRemoteHome = (
  body: (remote: {
    readonly home: string;
    readonly calls: string;
    readonly failMarker: string;
    readonly register: (
      owner: string,
      options?: { readonly hubOwner?: string; readonly port?: number; readonly entryPath?: string },
    ) => Promise<{ readonly state: string; readonly hubPid: number; readonly daemonPid: number }>;
    readonly stop: (owner: string) => unknown;
  }) => Promise<void>,
) =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-stop-"));
    const pids: number[] = [];
    try {
      const calls = NodePath.join(home, "calls");
      const failMarker = NodePath.join(home, "fail-stop");
      await installAgentCli(home, calls, failMarker);
      const idle = NodePath.join(home, "idle.mjs");
      await NodeFSP.writeFile(idle, "setInterval(() => {}, 1 << 30);\n");
      // Started through a shell that exits at once, so init reaps a stopped stand-in instead of
      // this test process holding it as a zombie that still answers kill(pid, 0).
      const spawnIdle = async (...args: string[]) => {
        const { stdout } = await exec("/bin/sh", [
          "-c",
          '"$0" "$@" >/dev/null 2>&1 & echo $!',
          process.execPath,
          idle,
          ...args,
        ]);
        const pid = Number(stdout.trim());
        pids.push(pid);
        return pid;
      };
      await body({
        home,
        calls,
        failMarker,
        register: async (owner, options = {}) => {
          const state = NodePath.join(home, SSH_DEVICE_ROOT, "hosts", owner);
          await NodeFSP.mkdir(state, { recursive: true });
          const port = options.port ?? 41_001;
          const hubPid = await spawnIdle("--port", String(port));
          await NodeFSP.writeFile(
            NodePath.join(state, "hub.json"),
            JSON.stringify({
              owner: options.hubOwner ?? owner,
              pid: hubPid,
              port,
              entryPath: idle,
            }),
          );
          const daemonPid = await spawnIdle("daemon");
          await NodeFSP.writeFile(
            NodePath.join(state, "daemon.json"),
            JSON.stringify({ pid: daemonPid, httpPort: 1, token: "claims" }),
          );
          await NodeFSP.writeFile(
            NodePath.join(state, "agent.json"),
            JSON.stringify({ entryPath: options.entryPath ?? agentEntry(home) }),
          );
          return { state, hubPid, daemonPid };
        },
        stop: (owner) => {
          const result = NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript(SSH_DEVICE_ROOT, owner, "stop"),
            env: { HOME: home, PATH: "/usr/bin:/bin" },
            encoding: "utf8",
          });
          expect(result.stderr).toBe("");
          return JSON.parse(result.stdout);
        },
      });
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

/** A stopped stand-in can linger as a zombie until init reaps it, and ps reports that as defunct. */
const running = (pid: number) =>
  NodeChildProcess.spawnSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  }).stdout.includes("idle.mjs");

describe.skipIf(windowsHost)("stop mode", () => {
  it.effect("stops only the registration it names, once", () =>
    withRemoteHome(async ({ home, calls, register, stop }) => {
      const previous = await register("previous", { port: 41_001 });
      const other = await register("other-environment", { port: 41_002 });
      expect(stop("previous")).toEqual({ hub: "stopped", agent: "stopped" });
      expect([running(previous.hubPid), running(previous.daemonPid)]).toEqual([false, false]);
      expect([running(other.hubPid), running(other.daemonPid)]).toEqual([true, true]);
      expect(await NodeFSP.readFile(calls, "utf8")).toBe(
        `daemon stop --state-dir ${previous.state}\n`,
      );
      expect((await NodeFSP.readdir(previous.state)).toSorted()).toEqual(["agent.json"]);
      await NodeFSP.access(agentEntry(home));
      expect(stop("previous")).toEqual({ hub: "absent", agent: "absent" });
      expect(stop("never-started")).toEqual({ hub: "absent", agent: "absent" });
      await expect(
        NodeFSP.access(NodePath.join(home, SSH_DEVICE_ROOT, "hosts", "never-started")),
      ).rejects.toThrow();
    }),
  );

  it.effect.each([
    {
      name: "outside the tools directory",
      entry: (home: string) => NodePath.join(home, "evil.mjs"),
    },
    {
      name: "climbing out of an install",
      entry: (home: string) => `${NodePath.dirname(agentEntry(home))}/../../../../../evil.mjs`,
    },
    { name: "in an unfinished install", entry: (home: string) => agentEntry(home, "9.9.9") },
  ])("does not run an agent CLI $name", ({ entry }) =>
    withRemoteHome(async ({ home, calls, register, stop }) => {
      for (const file of [NodePath.join(home, "evil.mjs"), agentEntry(home, "9.9.9")]) {
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
        await NodeFSP.writeFile(
          file,
          `require("node:fs").writeFileSync(${JSON.stringify(calls)}, "ran");`,
        );
      }
      const previous = await register("previous", { entryPath: entry(home) });
      expect(stop("previous")).toEqual({ hub: "stopped", agent: "untrusted_executable" });
      expect(running(previous.daemonPid)).toBe(true);
      await expect(NodeFSP.access(calls)).rejects.toThrow();
      await NodeFSP.access(NodePath.join(previous.state, "daemon.json"));
    }),
  );

  it.effect("reports a running daemon whose CLI is gone as not stopped", () =>
    withRemoteHome(async ({ home, register, stop }) => {
      const previous = await register("previous");
      await NodeFSP.rm(agentEntry(home));
      expect(stop("previous")).toEqual({ hub: "stopped", agent: "missing_executable" });
      expect(running(previous.daemonPid)).toBe(true);
      const daemonFile = NodePath.join(previous.state, "daemon.json");
      const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
      await NodeFSP.writeFile(daemonFile, JSON.stringify({ pid: exited, httpPort: 1 }));
      expect(stop("previous")).toEqual({ hub: "absent", agent: "stopped" });
      await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
    }),
  );

  it.effect("keeps the record of a daemon whose stop failed", () =>
    withRemoteHome(async ({ failMarker, register, stop }) => {
      await NodeFSP.writeFile(failMarker, "");
      const previous = await register("previous");
      expect(stop("previous")).toEqual({ hub: "stopped", agent: "stop_failed" });
      expect(running(previous.daemonPid)).toBe(true);
      const daemonFile = NodePath.join(previous.state, "daemon.json");
      await NodeFSP.access(daemonFile);
      // A record left by a daemon that already exited does not block for good.
      const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
      await NodeFSP.writeFile(daemonFile, JSON.stringify({ pid: exited, httpPort: 1 }));
      expect(stop("previous")).toEqual({ hub: "absent", agent: "stopped" });
    }),
  );

  it.effect("leaves a registration whose hub record names another owner", () =>
    withRemoteHome(async ({ calls, register, stop }) => {
      const previous = await register("previous", { hubOwner: "someone-else" });
      expect(stop("previous")).toEqual({ unmatched: true });
      expect([running(previous.hubPid), running(previous.daemonPid)]).toEqual([true, true]);
      await expect(NodeFSP.access(calls)).rejects.toThrow();
    }),
  );

  it.effect("reports a registration another operation holds as locked", () =>
    withRemoteHome(async ({ register, stop }) => {
      const previous = await register("previous");
      // This test process stands in for the live lock holder.
      await NodeFSP.symlink(
        `${process.pid}:fixture`,
        NodePath.join(previous.state, "runtime.lock"),
      );
      expect(stop("previous")).toEqual({ locked: true });
      expect([running(previous.hubPid), running(previous.daemonPid)]).toEqual([true, true]);
    }),
  );
});
