// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import {
  SSH_DEVICE_ROOT,
  quoteRemoteArg,
  remoteDeviceEnvironment,
  remoteDeviceScript,
} from "./sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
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

it.effect.skipIf(windowsHost)("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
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

it.effect.skipIf(windowsHost)("finds Android Studio Java for a non-interactive SSH session", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
    try {
      const javaHome = NodePath.join(home, ".local/opt/android-studio/jbr");
      await NodeFSP.mkdir(NodePath.join(javaHome, "bin"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(javaHome, "bin/java"), "#!/bin/sh\necho test-java\n", {
        mode: 0o755,
      });
      const result = await exec("/bin/sh", ["-c", `${remoteDeviceEnvironment}\njava`], {
        env: { HOME: home, PATH: "/nonexistent", JAVA_HOME: "" },
      });
      expect(result.stdout.trim()).toBe("test-java");
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

it.effect.skipIf(windowsHost)(
  "preserves shell metacharacters and newlines in remote arguments",
  () =>
    Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    }),
);

it.effect.skipIf(windowsHost)(
  "rejects a Node release below the pinned agent-device engine floor",
  () =>
    Effect.sync(() => {
      const probe = NodeChildProcess.spawnSync(process.execPath, [], {
        input:
          `Object.defineProperty(process.versions, "node", { value: "22.11.0" });\n` +
          remoteDeviceScript(SSH_DEVICE_ROOT, "owner", "probe"),
        env: { HOME: NodeOS.tmpdir(), PATH: NodePath.dirname(process.execPath) },
        encoding: "utf8",
      });
      expect(probe.status).not.toBe(0);
      expect(probe.stderr).toContain("Node 22.12 or newer");
    }),
);

it.effect.skipIf(windowsHost)(
  "stops a daemon left for its owner when starting without agent tools",
  () =>
    Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const daemonFile = NodePath.join(state, "daemon.json");
        const calls = NodePath.join(home, "calls");
        const failMarker = NodePath.join(home, "fail-stop");
        const entry = await installAgentCli(home, calls, failMarker);
        await NodeFSP.mkdir(NodePath.join(home, "bin"));
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(state, "agent.json"),
          JSON.stringify({ entryPath: entry }),
        );
        await NodeFSP.writeFile(daemonFile, JSON.stringify({ httpPort: 1, token: "claims" }));
        // An empty PATH leaves no platforms, so the script ends right after the daemon check.
        const start = () =>
          NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript(SSH_DEVICE_ROOT, "owner", "start"),
            env: { HOME: home, PATH: NodePath.join(home, "bin") },
            encoding: "utf8",
          });
        await NodeFSP.writeFile(failMarker, "");
        expect(start().stderr).toContain("Could not stop the agent-device daemon");
        expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
        await NodeFSP.rm(failMarker);
        expect(start().stderr).toContain("Android SDK was not found");
        await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
        expect(await NodeFSP.readFile(calls, "utf8")).toBe(
          `daemon stop --state-dir ${state}\ndaemon stop --state-dir ${state}\n`,
        );
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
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
