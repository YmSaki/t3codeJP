#!/usr/bin/env node
// Downloads the pinned Cua Driver release for one platform, verifies it, and extracts the files the app runs.
// To bump: update VERSION and every sha256 from the release's SHA256SUMS, then run this for each asset.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const VERSION = "0.73.1";
const TAG = `cua-driver-rs-v${VERSION}`;
const RELEASE_URL = `https://github.com/trycua/cua/releases/download/${TAG}`;
// The release workflow's Sigstore identity; a bundle signed by anything else is refused.
const SIGNER = `URI:https://github.com/trycua/cua/.github/workflows/cd-rust-cua-driver.yml@refs/tags/${TAG}`;
// Public Sigstore (Fulcio) intermediate that issues the workflow's signing certificates.
const SIGSTORE_INTERMEDIATE = `-----BEGIN CERTIFICATE-----
MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMw
KjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0y
MjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3Jl
LmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0C
AQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV7
7LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS
0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYB
BQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjp
KFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZI
zj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJR
nZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsP
mygUY7Ii2zbdCdliiow=
-----END CERTIFICATE-----`;

const ASSETS = {
  "win-x64": {
    file: `cua-driver-rs-${VERSION}-windows-x86_64-binary.zip`,
    sha256: "7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9",
    files: ["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe"],
  },
  "win-arm64": {
    file: `cua-driver-rs-${VERSION}-windows-arm64-binary.zip`,
    sha256: "4e808b230086d2bf74c6efb5abadf24b4d770ae8f477a774547ecd09f3c5af33",
    files: ["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe"],
  },
  // Universal, so one download serves both Mac architectures.
  "mac-x64": {
    file: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
    sha256: "f0a9e8fbce21c20f05337408b54861b9172656ae299a68b4ac8984d856f1efa3",
    files: ["cua-driver", "cua-cursor-theme"],
  },
  "mac-universal": {
    file: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
    sha256: "f0a9e8fbce21c20f05337408b54861b9172656ae299a68b4ac8984d856f1efa3",
    files: ["cua-driver", "cua-cursor-theme"],
  },
  "mac-arm64": {
    file: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
    sha256: "f0a9e8fbce21c20f05337408b54861b9172656ae299a68b4ac8984d856f1efa3",
    files: ["cua-driver", "cua-cursor-theme"],
  },
};

const LICENSE_PATH = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "cua-driver",
  "LICENSE",
);

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Checks the cosign bundle the release ships beside each asset. The pinned SHA-256 is the root of trust. */
function verifySignature(name, data, bundle) {
  const certificate = new NodeCrypto.X509Certificate(
    Buffer.from(bundle.cert, "base64").toString("utf8"),
  );
  if (!certificate.verify(new NodeCrypto.X509Certificate(SIGSTORE_INTERMEDIATE).publicKey)) {
    throw new Error(`${name}: signing certificate is not issued by Sigstore.`);
  }
  if (certificate.subjectAltName !== SIGNER) {
    throw new Error(`${name}: signed by ${certificate.subjectAltName}, expected ${SIGNER}.`);
  }
  if (
    !NodeCrypto.verify(
      "sha256",
      data,
      certificate.publicKey,
      Buffer.from(bundle.base64Signature, "base64"),
    )
  ) {
    throw new Error(`${name}: signature does not match.`);
  }
}

const { values } = NodeUtil.parseArgs({
  options: {
    platform: { type: "string" },
    arch: { type: "string" },
    output: { type: "string" },
  },
});
// oxlint-disable-next-line t3code/no-global-process-runtime -- Build script without an Effect runtime; defaults to the host.
const platform = values.platform ?? (process.platform === "darwin" ? "mac" : "win");
// oxlint-disable-next-line t3code/no-global-process-runtime -- Build script without an Effect runtime; defaults to the host.
const arch = values.arch ?? process.arch;
const asset = ASSETS[`${platform}-${arch}`];
if (!asset) throw new Error(`No Cua Driver build for ${platform}-${arch}.`);
if (!values.output) throw new Error("Pass --output <directory>.");

const data = await download(`${RELEASE_URL}/${asset.file}`);
const digest = NodeCrypto.createHash("sha256").update(data).digest("hex");
if (digest !== asset.sha256) {
  throw new Error(`${asset.file}: SHA-256 ${digest} does not match the pinned ${asset.sha256}.`);
}
verifySignature(
  asset.file,
  data,
  JSON.parse((await download(`${RELEASE_URL}/${asset.file}.sigstore.json`)).toString("utf8")),
);

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cua-driver-"));
try {
  const archive = NodePath.join(work, asset.file);
  NodeFS.writeFileSync(archive, data);
  // Windows' own bsdtar reads zip; a GNU tar earlier on PATH (Git Bash) does not.
  const tar =
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The extractor runs on the build host.
    process.platform === "win32"
      ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  NodeChildProcess.execFileSync(tar, ["-xf", asset.file, ...asset.files], {
    cwd: work,
    stdio: "inherit",
  });
  NodeFS.rmSync(values.output, { recursive: true, force: true });
  NodeFS.mkdirSync(values.output, { recursive: true });
  for (const file of asset.files)
    NodeFS.copyFileSync(NodePath.join(work, file), NodePath.join(values.output, file));
  NodeFS.copyFileSync(LICENSE_PATH, NodePath.join(values.output, "LICENSE"));
  NodeFS.writeFileSync(NodePath.join(values.output, "VERSION"), `${VERSION}\n`);
  if (platform === "mac") {
    NodeChildProcess.execFileSync("chmod", [
      "+x",
      ...asset.files.map((file) => NodePath.join(values.output, file)),
    ]);
  }
} finally {
  NodeFS.rmSync(work, { recursive: true, force: true });
}
console.log(`Cua Driver ${VERSION} (${platform}-${arch}) verified and staged in ${values.output}`);
// Only the files listed above are shipped, so a release that renames one fails here, not at runtime.
NodeFS.readFileSync(NodePath.join(values.output, asset.files[0]));
