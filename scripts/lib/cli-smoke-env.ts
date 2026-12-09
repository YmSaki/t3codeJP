// @effect-diagnostics nodeBuiltinImport:off - builds the environment for plain Node smoke scripts.
import * as NodePath from "node:path";

// A fresh CLI creates its secret store key through the Secret Service on this bus on Linux, so it
// is the one host variable the isolated smoke runs pass on.
export const sessionBusEnv = (hostEnv: NodeJS.ProcessEnv) =>
  hostEnv.DBUS_SESSION_BUS_ADDRESS === undefined
    ? {}
    : { DBUS_SESSION_BUS_ADDRESS: hostEnv.DBUS_SESSION_BUS_ADDRESS };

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
  APPDATA: NodePath.join(input.home, "AppData/Roaming"),
  LOCALAPPDATA: NodePath.join(input.home, "AppData/Local"),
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
  ...(input.platform === "win32"
    ? {
        SystemRoot: input.systemRoot,
        WINDIR: input.systemRoot,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        PROCESSOR_ARCHITECTURE: input.arch === "arm64" ? "ARM64" : "AMD64",
      }
    : {}),
  ...sessionBusEnv(hostEnv),
});
