// oxlint-disable effecttsgo/node-builtin-import -- uses macOS security and codesign in native smoke tests.
import * as NodeAssert from "node:assert/strict";
import { PRODUCT_SLUG } from "@t3tools/shared/productIdentity";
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
  // macOS 26.4+ hardens the login keychain, and unlock-keychain rejected its own password
  // for a smoke keychain named login.keychain-db on macos-26 runners. Use another name.
  const keychain = NodePath.join(library, "Keychains", "t3-smoke.keychain-db");
  const fixture = createSmokeKeychain(home, keychain);
  fixture.security("list-keychains", "-d", "user", "-s", keychain);
  fixture.security("default-keychain", "-d", "user", "-s", keychain);
  return fixture;
}

export function createSmokeKeychain(home: string, keychain: string) {
  const password = NodeCrypto.randomBytes(32).toString("hex");
  const security = (command: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("/usr/bin/security", [command, ...args], {
      env: { HOME: home },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`security ${command} failed: ${result.stderr}`);
  };
  security("create-keychain", "-p", password, keychain);
  security("unlock-keychain", "-p", password, keychain);
  return { keychain, password, security };
}

// Ad-hoc builds have distinct Keychain identities. CI cannot click Allow on upgrade,
// so grant just these two binaries access to one synthetic key in the disposable home.
export function seedMacUpdateKey(
  fixture: ReturnType<typeof createSmokeKeychain>,
  stateDir: string,
  binaries: readonly [string, string],
) {
  const partitions = binaries.map((binary) => {
    const signature = NodeChildProcess.spawnSync(
      "/usr/bin/codesign",
      ["-dv", "--verbose=4", binary],
      {
        encoding: "utf8",
      },
    );
    const hash = /^CDHash=([0-9a-f]+)$/m.exec(signature.stderr)?.[1];
    NodeAssert.ok(signature.status === 0 && hash, "Missing code signature for the update fixture.");
    return `cdhash:${hash}`;
  });
  const keyId = NodeCrypto.randomBytes(16).toString("hex");
  const item = ["-s", `${PRODUCT_SLUG}.secret-store`, "-a", keyId];
  const { security, keychain, password } = fixture;
  security(
    "add-generic-password",
    ...item,
    ...binaries.flatMap((binary) => ["-T", binary]),
    "-w",
    NodeCrypto.randomBytes(24).toString("base64"),
    keychain,
  );
  security(
    "set-generic-password-partition-list",
    ...item,
    "-S",
    partitions.join(","),
    "-k",
    password,
    keychain,
  );
  const directory = NodePath.join(stateDir, "secrets");
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(directory, "master-key.json"),
    JSON.stringify({ version: 1, keyId }),
    {
      flag: "wx",
      mode: 0o600,
    },
  );
}
