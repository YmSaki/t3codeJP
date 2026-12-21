// @effect-diagnostics nodeBuiltinImport:off - builds the environment for plain Node smoke scripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Security.framework reads the default keychain from the served process's HOME.
// Keep both the keychain and its preferences inside the disposable smoke directory.
export function prepareSmokeHome(home: string, platform: string) {
  if (platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true") return;
  const library = NodePath.join(home, "Library");
  NodeFS.mkdirSync(NodePath.join(library, "Preferences"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(library, "Keychains"), { recursive: true });
  const keychain = NodePath.join(library, "Keychains", "login.keychain-db");
  const password = NodeCrypto.randomBytes(32).toString("hex");
  const security = (command: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("/usr/bin/security", [command, ...args], {
      env: { HOME: home },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`security ${command} failed: ${result.stderr}`);
  };
  security("create-keychain", "-p", password, keychain);
  security("list-keychains", "-d", "user", "-s", keychain);
  security("default-keychain", "-d", "user", "-s", keychain);
  security("unlock-keychain", "-p", password, keychain);
  return { keychain, password, security };
}

// Let the Windows ACL command report its own 60s timeout before stopping the server.
export const readinessSeconds = (platform: string) => (platform === "win32" ? 90 : 30);

// A fresh Linux CLI creates its secret store key through the Secret Service on this bus.
export const sessionBusEnv = (hostEnv: NodeJS.ProcessEnv) =>
  hostEnv.DBUS_SESSION_BUS_ADDRESS === undefined
    ? {}
    : { DBUS_SESSION_BUS_ADDRESS: hostEnv.DBUS_SESSION_BUS_ADDRESS };

export const windowsSmokeEnv = (home: string, systemRoot: string, arch: string) => ({
  SystemRoot: systemRoot,
  WINDIR: systemRoot,
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  PROCESSOR_ARCHITECTURE: arch === "arm64" ? "ARM64" : "AMD64",
  APPDATA: NodePath.join(home, "AppData/Roaming"),
  LOCALAPPDATA: NodePath.join(home, "AppData/Local"),
});

// Credentials, provider homes, NODE_OPTIONS, and all ambient T3 variables are deliberately absent.
export const distributionEnv = (
  input: {
    readonly platform: string;
    readonly arch: string;
    readonly home: string;
    readonly t3Home: string;
    readonly binDir: string;
    readonly tempDir: string;
    readonly systemRoot: string;
    readonly systemPath: string;
  },
  hostEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => ({
  PATH: `${input.binDir}${NodePath.delimiter}${input.systemPath}`,
  HOME: input.home,
  USERPROFILE: input.home,
  XDG_CONFIG_HOME: NodePath.join(input.home, ".config"),
  XDG_DATA_HOME: NodePath.join(input.home, ".local/share"),
  XDG_CACHE_HOME: NodePath.join(input.home, ".cache"),
  XDG_STATE_HOME: NodePath.join(input.home, ".local/state"),
  TMPDIR: input.tempDir,
  TMP: input.tempDir,
  TEMP: input.tempDir,
  T3CODE_HOME: input.t3Home,
  T3CODE_INSTALL_BIN_DIR: input.binDir,
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_DISABLE_AUTO_UPDATE: "true",
  T3CODE_DEV_SEED: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: NodePath.join(input.home, ".gitconfig"),
  NO_COLOR: "1",
  TERM: "dumb",
  CI: "true",
  ...(input.platform === "win32" ? windowsSmokeEnv(input.home, input.systemRoot, input.arch) : {}),
  ...sessionBusEnv(hostEnv),
});
