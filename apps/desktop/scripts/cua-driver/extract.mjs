import * as NodePath from "node:path";

export function cuaDriverExtractionCommand({ file, files }, host, systemRoot) {
  if (host === "linux" && file.endsWith(".zip")) return ["unzip", file, ...files];

  // Windows' own bsdtar reads zip; a GNU tar earlier on PATH (Git Bash) does not.
  const tar =
    host === "win32"
      ? NodePath.win32.join(systemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  return [tar, "-xf", file, ...files];
}
