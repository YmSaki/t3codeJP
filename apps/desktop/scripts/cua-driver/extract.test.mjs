import { assert, describe, it } from "vite-plus/test";

import { cuaDriverExtractionCommand } from "./extract.mjs";

describe("Cua Driver archive extraction", () => {
  const zip = { file: "windows.zip", files: ["cua-driver.exe", "cua-driver-uia.exe"] };

  it("extracts only the requested ZIP entries on Linux where GNU tar cannot read ZIP", () => {
    assert.deepEqual(cuaDriverExtractionCommand(zip, "linux"), ["unzip", zip.file, ...zip.files]);
  });

  it("keeps the system bsdtar on Windows even when Git Bash is on PATH", () => {
    assert.deepEqual(cuaDriverExtractionCommand(zip, "win32", "D:\\Windows"), [
      "D:\\Windows\\System32\\tar.exe",
      "-xf",
      zip.file,
      ...zip.files,
    ]);
  });

  it("keeps tar for the macOS archive on Linux", () => {
    const archive = { file: "darwin.tar.gz", files: ["cua-driver"] };
    assert.deepEqual(cuaDriverExtractionCommand(archive, "linux"), [
      "tar",
      "-xf",
      archive.file,
      ...archive.files,
    ]);
  });
});
