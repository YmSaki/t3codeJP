import type {
  DesktopUpdateState,
  DesktopBridge,
  DesktopCliCommandState,
} from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type BootErrorEnvironment,
  buildErrorReport,
  bootRecoveryLinks,
  resolveTriageCommand,
  updateActionFor,
} from "./bootError";

const desktopWith = (getState: () => Promise<DesktopCliCommandState>) =>
  ({ cliCommand: { getState } }) as unknown as DesktopBridge;

const notOnPath = (launcherPath: string | null): DesktopCliCommandState => ({
  supported: launcherPath !== null,
  installedPath: null,
  onPath: false,
  launcherPath,
});

describe("resolveTriageCommand", () => {
  it("uses the desktop launcher even with a t3 on PATH", async () => {
    const onPath = { ...notOnPath("/home/me/.t3codejp/bin/t3"), onPath: true };
    await expect(resolveTriageCommand(desktopWith(async () => onPath))).resolves.toBe(
      "/home/me/.t3codejp/bin/t3 triage",
    );
    await expect(
      resolveTriageCommand(desktopWith(async () => notOnPath("/home/me/.t3codejp/bin/t3"))),
    ).resolves.toBe("/home/me/.t3codejp/bin/t3 triage");
  });

  it("in WSL-only mode runs the Windows launcher whatever the distro's PATH says", async () => {
    const launcher = "C:\\Users\\me\\.t3codejp\\bin\\t3.cmd";
    for (const onPath of [false, true]) {
      const state = { ...notOnPath(launcher), onPath, wslDistro: "Ubuntu" };
      await expect(resolveTriageCommand(desktopWith(async () => state))).resolves.toBe(
        `${launcher} triage`,
      );
    }
  });

  it("quotes launcher paths for the shell that runs them", async () => {
    await expect(
      resolveTriageCommand(desktopWith(async () => notOnPath("/Users/O'Neil/.t3codejp/bin/t3"))),
    ).resolves.toBe(`'/Users/O'"'"'Neil/.t3codejp/bin/t3' triage`);
    await expect(
      resolveTriageCommand(
        desktopWith(async () => notOnPath("C:\\Users\\Me\\.t3codejp\\bin\\t3.cmd")),
      ),
    ).resolves.toBe("C:\\Users\\Me\\.t3codejp\\bin\\t3.cmd triage");
    await expect(
      resolveTriageCommand(
        desktopWith(async () => notOnPath("C:\\Users\\Jo O'Neil\\.t3codejp\\bin\\t3.cmd")),
      ),
    ).resolves.toBe("& 'C:\\Users\\Jo O''Neil\\.t3codejp\\bin\\t3.cmd' triage");
  });

  it("uses the fork install path without a usable desktop launcher", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(resolveTriageCommand(undefined)).resolves.toBe("~/.t3codejp/cli-bin/t3 triage");
    await expect(resolveTriageCommand({} as DesktopBridge)).resolves.toBe(
      "~/.t3codejp/cli-bin/t3 triage",
    );
    await expect(resolveTriageCommand(desktopWith(async () => notOnPath(null)))).resolves.toBe(
      "~/.t3codejp/cli-bin/t3 triage",
    );
    const staleWindowsPathEntry = { ...notOnPath(null), supported: true, onPath: true };
    await expect(
      resolveTriageCommand(desktopWith(async () => staleWindowsPathEntry)),
    ).resolves.toBe("~/.t3codejp/cli-bin/t3 triage");
    await expect(
      resolveTriageCommand(desktopWith(() => Promise.reject(new Error("ipc closed")))),
    ).resolves.toBe("~/.t3codejp/cli-bin/t3 triage");
  });
});

const environment: BootErrorEnvironment = {
  version: "0.1.3-nightly.20261026.3707",
  channel: "nightly",
  surface: "web",
  platform: "MacIntel",
  userAgent: "Test",
  time: "2026-10-26T00:00:00.000Z",
};

it("routes boot recovery to the fork release channel and issue tracker", () => {
  for (const [channel, suffix] of [
    ["stable", "/latest"],
    ["nightly", "?q=nightly"],
  ] as const) {
    const links = bootRecoveryLinks({ ...environment, channel });
    expect(links.download).toBe(`https://github.com/YmSaki/t3codeJP/releases${suffix}`);
    const issue = new URL(links.issue);
    expect(issue.origin + issue.pathname).toBe("https://github.com/YmSaki/t3codeJP/issues/new");
    expect(issue.searchParams.get("template")).toBe("bug_report.yml");
  }
});

describe("buildErrorReport", () => {
  it("drops hosts and tokens from URLs in the error", () => {
    const error = new TypeError(
      "Failed to fetch dynamically imported module: http://studio.tail1234.ts.net:3773/assets/a.js?pair=SECRET#token=SECRET",
      {
        cause: new Error(
          "ws://studio.tail1234.ts.net:3773/ws?token=SECRET closed, main-a.js?sig=SECRET",
        ),
      },
    );
    error.stack = `TypeError: ${error.message}\n    at http://studio.tail1234.ts.net:3773/src/main.tsx?t=1:10:5`;
    const report = buildErrorReport(error, environment);
    expect(report).not.toContain("SECRET");
    expect(report).not.toContain("tail1234");
    expect(report).toContain("module: /assets/a.js\n    at /src/main.tsx:10:5");
    expect(report).toContain("Caused by: Error: /ws closed, main-a.js");
    expect(report).toContain("Version: 0.1.3-nightly.20261026.3707");
  });
});

describe("updateActionFor", () => {
  it("offers an action only when a newer build exists", () => {
    const state = (status: DesktopUpdateState["status"], downloadPercent: number | null = null) =>
      ({ status, downloadPercent }) as DesktopUpdateState;
    expect(updateActionFor(state("available"))).toEqual({ kind: "download" });
    expect(updateActionFor(state("downloading", 41.6))).toEqual({
      kind: "downloading",
      percent: 42,
    });
    expect(updateActionFor(state("downloaded"))).toEqual({ kind: "install" });
    for (const status of ["disabled", "idle", "checking", "up-to-date", "error"] as const) {
      expect(updateActionFor(state(status))).toBeNull();
    }
    expect(updateActionFor(undefined)).toBeNull();
  });
});
