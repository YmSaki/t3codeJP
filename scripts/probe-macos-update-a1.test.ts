import { assert, describe, it } from "@effect/vitest";

import { parseUpdateManifest } from "./lib/update-manifest.ts";
import {
  candidateArchiveMismatch,
  hostRejection,
  parseSigningFacts,
} from "./probe-macos-update-a1.ts";

const transcript = (exitCode: number, stdout: string, stderr: string) => ({
  command: "codesign",
  exitCode,
  signal: null,
  stdout,
  stderr,
});

describe("probe-macos-update-a1", () => {
  it("rejects hosts that cannot read native macOS signatures", () => {
    const cases: Array<[Parameters<typeof hostRejection>, RegExp | null]> = [
      [["win32", "x64", "x64", false], /only on macOS/],
      [["darwin", "arm64", undefined, false], /--arch/],
      [["darwin", "arm64", "ia32", false], /--arch/],
      [["darwin", "x64", "x64", true], /Rosetta/],
      [["darwin", "arm64", "x64", false], /native x64 host/],
      [["darwin", "arm64", "arm64", false], null],
      [["darwin", "x64", "x64", false], null],
    ];
    for (const [args, expected] of cases) {
      const rejection = hostRejection(...args);
      if (expected === null) assert.isNull(rejection, args.join(" "));
      else assert.match(rejection ?? "", expected, args.join(" "));
    }
  });

  it("binds the candidate archive to its update manifest", () => {
    const manifest = parseUpdateManifest(
      `version: 1.0.1
files:
  - url: T3CodeJP-1.0.1-arm64.zip
    sha512: zipsha
    size: 42
  - url: T3CodeJP-1.0.1-arm64.dmg
    sha512: dmgsha
    size: 43
path: T3CodeJP-1.0.1-arm64.zip
sha512: zipsha
releaseDate: '2026-12-01T00:00:00.000Z'
`,
      "latest-mac.yml",
      "macOS",
    );
    const archive = { name: "T3CodeJP-1.0.1-arm64.zip", size: 42, sha256: "", sha512: "zipsha" };
    assert.isNull(candidateArchiveMismatch(manifest, "1.0.1", archive));
    assert.match(candidateArchiveMismatch(manifest, "1.0.0", archive) ?? "", /not 1\.0\.0/);
    assert.match(
      candidateArchiveMismatch(manifest, "1.0.1", { ...archive, sha512: "dmgsha" }) ?? "",
      /sha512/,
    );
    assert.match(
      candidateArchiveMismatch(manifest, "1.0.1", { ...archive, size: 43 }) ?? "",
      /size/,
    );
    assert.match(
      candidateArchiveMismatch(manifest, "1.0.1", { ...archive, name: "T3CodeJP-1.0.1-x64.zip" }) ??
        "",
      /does not list/,
    );
  });

  // Synthetic transcripts shaped after codesign's documented output, not captured on a Mac.
  it("distinguishes unsigned bundles from unreadable signing information", () => {
    const unsigned = "/o/1.0.0/T3CodeJP.app: code object is not signed at all\n";
    const signedDisplay = transcript(0, "", "Identifier=io.github.ymsaki.t3codejp\n");
    const unreadable: Array<Parameters<typeof parseSigningFacts>> = [
      [transcript(1, "", "Permission denied"), transcript(1, "", "Permission denied")],
      [
        { ...transcript(1, "", unsigned), exitCode: null, signal: "SIGTERM" },
        transcript(1, "", unsigned),
      ],
      [signedDisplay, transcript(1, "", "Internal error")],
      [signedDisplay, { ...transcript(1, "", ""), exitCode: null, signal: "SIGKILL" }],
      [signedDisplay, transcript(0, "", "")],
      [transcript(1, "", unsigned), transcript(1, "", "Permission denied")],
    ];
    for (const [display, requirement] of unreadable) {
      const facts = parseSigningFacts(display, requirement);
      assert.isNull(facts.signed);
      assert.isNotNull(facts.readError);
    }
    assert.deepStrictEqual(
      parseSigningFacts(transcript(1, "", unsigned), transcript(1, "", unsigned)),
      {
        signed: false,
        readError: null,
        identifier: null,
        format: null,
        signature: null,
        authorities: [],
        teamIdentifier: null,
        cdHash: null,
        codeDirectory: null,
        designatedRequirement: null,
        designatedRequirementImplicit: null,
      },
    );
  });

  it("reads an ad-hoc signature's commented cdhash requirement as implicit", () => {
    const facts = parseSigningFacts(
      transcript(
        0,
        "",
        [
          "Executable=/o/1.0.1/T3CodeJP.app/Contents/MacOS/T3CodeJP",
          "Identifier=io.github.ymsaki.t3codejp",
          "Format=app bundle with Mach-O thin (arm64)",
          "CodeDirectory v=20400 size=500 flags=0x20002(adhoc,linker-signed) hashes=10+0 location=embedded",
          "Signature=adhoc",
          "TeamIdentifier=not set",
          "CDHash=0123abcd",
        ].join("\n"),
      ),
      transcript(
        0,
        '# designated => cdhash H"0123abcd"\n',
        "Executable=/o/1.0.1/T3CodeJP.app/Contents/MacOS/T3CodeJP\n",
      ),
    );
    assert.strictEqual(facts.signed, true);
    assert.isNull(facts.readError);
    assert.strictEqual(facts.signature, "adhoc");
    assert.deepStrictEqual(facts.authorities, []);
    assert.match(facts.codeDirectory ?? "", /^CodeDirectory v=20400 .*adhoc/);
    assert.strictEqual(facts.designatedRequirement, 'cdhash H"0123abcd"');
    assert.strictEqual(facts.designatedRequirementImplicit, true);
  });

  it("reads an identity signature's authorities and explicit requirement", () => {
    const facts = parseSigningFacts(
      transcript(
        0,
        "",
        [
          "Identifier=io.github.ymsaki.t3codejp",
          "Authority=Developer ID Application: Example (TEAM123456)",
          "Authority=Developer ID Certification Authority",
          "Authority=Apple Root CA",
          "TeamIdentifier=TEAM123456",
        ].join("\n"),
      ),
      transcript(
        0,
        'designated => identifier "io.github.ymsaki.t3codejp" and anchor apple generic and certificate leaf[subject.OU] = TEAM123456\n',
        "",
      ),
    );
    assert.strictEqual(facts.signed, true);
    assert.isNull(facts.readError);
    assert.deepStrictEqual(facts.authorities, [
      "Developer ID Application: Example (TEAM123456)",
      "Developer ID Certification Authority",
      "Apple Root CA",
    ]);
    assert.strictEqual(facts.teamIdentifier, "TEAM123456");
    assert.match(
      facts.designatedRequirement ?? "",
      /^identifier "io\.github\.ymsaki\.t3codejp" and/,
    );
    assert.strictEqual(facts.designatedRequirementImplicit, false);
  });
});
