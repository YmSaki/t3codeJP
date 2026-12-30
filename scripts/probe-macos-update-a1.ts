// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- The macOS updater probe timestamps its native process log.
// Issue #143 A1: records the code-signing facts of two explicitly unsigned builds. It launches no
// app, serves no feed and installs nothing. A2 (the in-app update itself) is never run here.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DESKTOP_APP_ID } from "@t3tools/shared/productIdentity";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import Plist from "plist";

import { parseUpdateManifest, type UpdateManifest } from "./lib/update-manifest.ts";

const SCHEMA = "t3codejp.macos-update-probe-a1/v1";
const VERSIONS = ["1.0.0", "1.0.1"] as const;
const A2_NOT_RUN = {
  status: "not-run",
  reason:
    "Once Squirrel's verification passes, ShipIt relaunches the app outside this run's process " +
    "tree, so the update cannot be confined to an isolated data home and a loopback feed " +
    "(source-derived, not observed).",
} as const;
const TEXT_LIMIT = 64 * 1024;

type Captured = {
  command: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
};

type Archive = { name: string; size: number; sha256: string; sha512: string };

export const hostRejection = (
  platform: string,
  hostArch: string,
  requestedArch: string | undefined,
  rosettaTranslated: boolean,
): string | null => {
  if (platform !== "darwin")
    return `A1 reads macOS code signatures and runs only on macOS (this host is ${platform}).`;
  if (requestedArch !== "x64" && requestedArch !== "arm64") return "Pass --arch x64|arm64.";
  if (rosettaTranslated) return "Run natively, not under Rosetta translation.";
  if (requestedArch !== hostArch)
    return `The artifacts are ${requestedArch} but this host is ${hostArch}; run on a native ${requestedArch} host.`;
  return null;
};

// The bundle A1 reads must be the exact archive the update feed would hand to Squirrel.
export const candidateArchiveMismatch = (
  manifest: UpdateManifest,
  version: string,
  archive: Archive,
): string | null => {
  if (manifest.version !== version)
    return `The manifest is for ${manifest.version}, not ${version}.`;
  const listed = manifest.files.find((file) => file.url === archive.name);
  if (listed === undefined) return `The manifest does not list ${archive.name}.`;
  if (listed.sha512 !== archive.sha512)
    return `The sha512 of ${archive.name} differs from the manifest.`;
  if (listed.size !== archive.size)
    return `The size of ${archive.name} is ${archive.size}, the manifest says ${listed.size}.`;
  return null;
};

// codesign prints an implicit (for example ad-hoc cdhash) requirement as a "# designated =>" comment.
export const parseSigningFacts = (display: Captured, requirement: Captured) => {
  const text = `${display.stdout}\n${display.stderr}`;
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1] ?? null;
  const designated = /^(# )?designated => (.*)$/m.exec(
    `${requirement.stdout}\n${requirement.stderr}`,
  );
  const unsigned = [display, requirement].every(
    (result) =>
      result.exitCode === 1 &&
      result.signal === null &&
      /: code object is not signed at all\s*$/m.test(`${result.stdout}\n${result.stderr}`),
  );
  const readableSignature =
    [display, requirement].every((result) => result.exitCode === 0 && result.signal === null) &&
    field("Identifier") !== null &&
    (designated?.[2]?.trim().length ?? 0) > 0;
  return {
    signed: readableSignature ? true : unsigned ? false : null,
    readError:
      readableSignature || unsigned
        ? null
        : "Could not read both the code signature and its designated requirement.",
    identifier: field("Identifier"),
    format: field("Format"),
    signature: field("Signature"),
    authorities: [...text.matchAll(/^Authority=(.*)$/gm)].map((match) => match[1] ?? ""),
    teamIdentifier: field("TeamIdentifier"),
    cdHash: field("CDHash"),
    codeDirectory: /^CodeDirectory .*$/m.exec(text)?.[0] ?? null,
    designatedRequirement: designated?.[2] ?? null,
    designatedRequirementImplicit: designated ? designated[1] !== undefined : null,
  };
};

const bound = (text: string) =>
  text.length > TEXT_LIMIT
    ? `[truncated ${text.length - TEXT_LIMIT} chars]\n${text.slice(-TEXT_LIMIT)}`
    : text;
const capture = (command: string, args: string[]): Captured => {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  NodeAssert.ifError(result.error);
  return {
    command: [NodePath.basename(command), ...args].join(" "),
    exitCode: result.status,
    signal: result.signal,
    stdout: bound(result.stdout),
    stderr: bound(result.stderr),
  };
};
const run = (command: string, args: string[]) => {
  const result = capture(command, args);
  NodeAssert.equal(result.exitCode, 0, `${result.command} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const digestArchive = (file: string): Archive => {
  const sha256 = NodeCrypto.createHash("sha256");
  const sha512 = NodeCrypto.createHash("sha512");
  const chunk = new Uint8Array(4 * 1024 * 1024);
  const fd = NodeFS.openSync(file, "r");
  let size = 0;
  for (let read = NodeFS.readSync(fd, chunk); read > 0; read = NodeFS.readSync(fd, chunk)) {
    sha256.update(chunk.subarray(0, read));
    sha512.update(chunk.subarray(0, read));
    size += read;
  }
  NodeFS.closeSync(fd);
  return {
    name: NodePath.basename(file),
    size,
    sha256: sha256.digest("hex"),
    sha512: sha512.digest("base64"),
  };
};

const main = () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      "baseline-dir": { type: "string" },
      "candidate-dir": { type: "string" },
      provenance: { type: "string" },
      "output-dir": { type: "string" },
      arch: { type: "string" },
    },
  });
  const platform = HostProcess.Platform.defaultValue();
  const translated =
    platform === "darwin" &&
    capture("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"]).stdout.trim() === "1";
  const rejection = hostRejection(
    platform,
    HostProcess.Architecture.defaultValue(),
    values.arch,
    translated,
  );
  if (rejection !== null) throw new Error(rejection);
  const arch = values.arch === "arm64" ? "arm64" : "x64";
  const input = (key: "baseline-dir" | "candidate-dir" | "provenance" | "output-dir") => {
    const value = values[key];
    NodeAssert.ok(value, `Missing --${key}`);
    return NodePath.resolve(value);
  };

  const provenance = JSON.parse(NodeFS.readFileSync(input("provenance"), "utf8")) as Record<
    string,
    unknown
  >;
  NodeAssert.equal(provenance.signed, false, "The provenance must record unsigned builds");
  NodeAssert.equal(provenance.arch, arch, "The provenance arch must match --arch");
  NodeAssert.deepEqual(provenance.versions, [...VERSIONS]);
  const build = (version: string, key: "baseline-dir" | "candidate-dir") => {
    const zip = NodePath.join(input(key), `T3CodeJP-${version}-${arch}.zip`);
    NodeAssert.ok(NodeFS.lstatSync(zip, { throwIfNoEntry: false })?.isFile(), `Missing ${zip}`);
    return { version, zip, archive: digestArchive(zip) };
  };
  const candidate = build(VERSIONS[1], "candidate-dir");
  const builds = [build(VERSIONS[0], "baseline-dir"), candidate];

  const candidateDir = input("candidate-dir");
  const manifests = NodeFS.readdirSync(candidateDir).filter((name) =>
    /^latest-mac(?:-x64)?\.yml$/.test(name),
  );
  NodeAssert.equal(manifests.length, 1, "Expected one latest-mac manifest (set GITHUB_REPOSITORY)");
  const manifestPath = NodePath.join(candidateDir, manifests[0] ?? "");
  const manifestBytes = NodeFS.readFileSync(manifestPath);
  const mismatch = candidateArchiveMismatch(
    parseUpdateManifest(manifestBytes.toString("utf8"), manifestPath, "macOS"),
    candidate.version,
    candidate.archive,
  );
  if (mismatch !== null) throw new Error(mismatch);

  const output = input("output-dir");
  const existing = NodeFS.lstatSync(output, { throwIfNoEntry: false });
  NodeAssert.ok(
    existing === undefined || (existing.isDirectory() && NodeFS.readdirSync(output).length === 0),
    "The output dir must be absent or an empty real directory",
  );
  NodeFS.mkdirSync(output, { recursive: true });
  const evidence: Record<string, unknown> = {
    schema: SCHEMA,
    scope: "A1-only",
    a2: A2_NOT_RUN,
    startedAt: new Date().toISOString(),
    probeRunCommit: process.env.GITHUB_SHA ?? null,
    host: {
      arch,
      productVersion: run("/usr/bin/sw_vers", ["-productVersion"]),
      buildVersion: run("/usr/bin/sw_vers", ["-buildVersion"]),
      runnerImage: `${process.env.ImageOS ?? "unknown"} ${process.env.ImageVersion ?? ""}`.trim(),
    },
    inputs: {
      provenance,
      archives: builds.map(({ archive }) => archive),
      manifest: {
        name: manifests[0],
        sha256: NodeCrypto.createHash("sha256").update(manifestBytes).digest("hex"),
      },
    },
  };

  try {
    const bundles = builds.map(({ version, zip }) => {
      const directory = NodePath.join(output, version);
      NodeFS.mkdirSync(directory);
      run("/usr/bin/ditto", ["-x", "-k", zip, directory]);
      const apps = NodeFS.readdirSync(directory).filter((name) => name.endsWith(".app"));
      NodeAssert.equal(apps.length, 1, `Expected one app in ${directory}`);
      const app = NodePath.join(directory, apps[0] ?? "");
      const info = Plist.parse(
        run("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "--", `${app}/Contents/Info.plist`]),
      ) as Record<string, unknown>;
      NodeAssert.equal(info.CFBundleShortVersionString, version);
      NodeAssert.equal(info.CFBundleIdentifier, DESKTOP_APP_ID);
      const executableName = info.CFBundleExecutable;
      NodeAssert.ok(typeof executableName === "string" && !executableName.includes("/"));
      const archs = run("/usr/bin/lipo", ["-archs", `${app}/Contents/MacOS/${executableName}`]);
      NodeAssert.ok(archs.split(/\s+/).includes(arch === "x64" ? "x86_64" : "arm64"));
      // Strict verification failure is a fact; display/requirement read failures invalidate A1.
      const display = capture("/usr/bin/codesign", ["-d", "--verbose=4", app]);
      const requirement = capture("/usr/bin/codesign", ["-d", "-r-", app]);
      const strict = capture("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-v", app]);
      const quarantine = capture("/usr/bin/xattr", ["-p", "com.apple.quarantine", app]);
      return {
        version,
        app: NodePath.relative(output, app),
        bundleId: info.CFBundleIdentifier,
        executableArchs: archs,
        summary: {
          ...parseSigningFacts(display, requirement),
          strictVerifyExitCode: strict.exitCode,
          quarantineAttribute: quarantine.exitCode === 0 ? quarantine.stdout.trim() : null,
        },
        raw: { display, requirement, strict, quarantine },
      };
    });
    const requirements = bundles.map((entry) => entry.summary.designatedRequirement);
    evidence.a1 = {
      bundles,
      designatedRequirementsEqual: requirements.every((value) => value !== null)
        ? requirements[0] === requirements[1]
        : null,
    };
    const problems = bundles.flatMap(({ version, summary }) =>
      summary.readError === null ? [] : [`${version}: ${summary.readError}`],
    );
    evidence.verdict = problems.length === 0 ? "a1-recorded" : "probe-error";
    evidence.problems = problems;
  } catch (error) {
    evidence.verdict = "probe-error";
    evidence.problems = [error instanceof Error ? (error.stack ?? error.message) : String(error)];
  }
  evidence.finishedAt = new Date().toISOString();
  NodeFS.writeFileSync(NodePath.join(output, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(
    JSON.stringify({
      scope: "A1-only",
      verdict: evidence.verdict,
      a2: A2_NOT_RUN.status,
      problems: evidence.problems,
    }),
  );
  return evidence.verdict === "a1-recorded" ? 0 : 1;
};

if (import.meta.main) process.exitCode = main();
