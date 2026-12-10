import * as Schema from "effect/Schema";

import { cliArchiveFileName } from "./cliRelease.ts";

/**
 * Installer resource pinning the Linux CLI archive a Windows desktop build installs into WSL.
 * The build writes it from the `--wsl-runtime` archive; the app trusts only this digest.
 */
export const WSL_RUNTIME_MANIFEST_FILE = "wsl-runtime.json";

export const WslRuntimeManifest = Schema.Struct({
  version: Schema.String,
  arch: Schema.Literals(["x64", "arm64"]),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  size: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type WslRuntimeManifest = typeof WslRuntimeManifest.Type;

export const WslRuntimeManifestJson = Schema.fromJsonString(WslRuntimeManifest);

export const wslRuntimeArchiveFileName = (manifest: WslRuntimeManifest): string =>
  cliArchiveFileName(manifest.version, `linux-${manifest.arch}`);

// The distro cache directory name; bundled-era installs used the same archive digest.
export const wslRuntimeId = (manifest: WslRuntimeManifest): string => `sha256-${manifest.sha256}`;
