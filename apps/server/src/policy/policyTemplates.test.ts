import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { macosProfile } from "./policyTemplates.ts";
import { windowsAdml } from "./policyTemplates.ts";
import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { PRODUCT_NAME, PRODUCT_SLUG } from "@t3tools/shared/productIdentity";
import {
  readManagedPolicy,
  type RegistryKey,
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
  WindowsRegistry,
} from "@t3tools/shared/managedPolicyFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { windowsAdmx } from "./policyTemplates.ts";

// Where upstream T3 Code's templates install; the product's must not replace or join them.
const UPSTREAM_DOMAIN = "com.t3tools.t3code";
const UPSTREAM_SUBKEY = "SOFTWARE\\Policies\\T3Tools\\T3Code";

const unrestricted: ManagedPolicyDocument = { schemaVersion: 1, organization: "Example Corp" };
const restrictive: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { telemetry: false, clients: ["desktop"] },
};

/** A machine where `files` exist, plutil prints `plutil`, and the registry holds `registry`. */
const machine = (
  files: ReadonlyArray<string>,
  plutil: string,
  registry: Readonly<Record<string, RegistryKey>>,
) =>
  Layer.mergeAll(
    NodeCrypto.layer,
    Path.layer,
    FetchHttpClient.layer,
    FileSystem.layerNoop({ exists: (path) => Effect.succeed(files.includes(path)) }),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(plutil)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      ),
    ),
    Layer.succeed(
      WindowsRegistry,
      WindowsRegistry.of({ readMachineKey: (subkey) => Effect.succeed(registry[subkey]) }),
    ),
  );

const unescapeXml = (text: string) =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

/** Parse the plist subset `macosProfile` writes. */
function parsePlist(xml: string): unknown {
  const tokens = [
    ...xml
      .slice(xml.indexOf("<plist"))
      .matchAll(/<(key|string|integer|real)>([^<]*)<\/\1>|<(\/?)(\w+)\s*\/?>/g),
  ]
    .map(([, leaf, content, close, tag]) => ({
      tag: leaf ?? tag,
      content: content ?? "",
      close: close === "/",
    }))
    .filter(({ tag }) => tag !== "plist");
  let index = 0;
  const value = (): unknown => {
    const { tag, content } = tokens[index++]!;
    switch (tag) {
      case "string":
        return unescapeXml(content);
      case "integer":
      case "real":
        return Number(content);
      case "true":
        return true;
      case "false":
        return false;
      case "array": {
        const items: Array<unknown> = [];
        while (!tokens[index]!.close) items.push(value());
        index++;
        return items;
      }
      case "dict": {
        const entries: Record<string, unknown> = {};
        while (!tokens[index]!.close) {
          const key = unescapeXml(tokens[index++]!.content);
          entries[key] = value();
        }
        index++;
        return entries;
      }
      default:
        throw new Error(`unexpected <${tag}>`);
    }
  };
  return value();
}

it.effect("installs a macOS profile, beside upstream's, where the reader loads it", () =>
  Effect.gen(function* () {
    for (const document of [unrestricted, restrictive]) {
      const generated = macosProfile(document, {
        profile: "profile-uuid",
        payload: "payload-uuid",
      });
      if (generated._tag !== "Valid") return assert.fail(generated.reason);
      const profile = parsePlist(generated.profile) as {
        readonly PayloadIdentifier: string;
        readonly PayloadContent: ReadonlyArray<Record<string, unknown> & { PayloadType: string }>;
      };
      const [payload] = profile.PayloadContent;
      if (payload === undefined) return assert.fail("the profile has no payload");
      assert.notEqual(payload.PayloadType, UPSTREAM_DOMAIN);
      assert.notInclude(profile.PayloadIdentifier, UPSTREAM_DOMAIN);
      // macOS installs the payload's keys, Payload* keys included, as the domain's preferences.
      const found = yield* readManagedPolicy("darwin").pipe(
        Effect.provide(
          machine(
            [`/Library/Managed Preferences/${payload.PayloadType}.plist`],
            JSON.stringify(payload),
            {},
          ),
        ),
      );
      assert.equal(found?.origin, "product");
      assert.deepStrictEqual(found?.document, document);
    }
  }),
);

it.effect("installs Group Policy, beside upstream's, where the reader builds the policy", () =>
  Effect.gen(function* () {
    const admx = windowsAdmx();
    assert.include(
      admx,
      `<target prefix="${PRODUCT_SLUG}" namespace="${PRODUCT_NAME}.Policies" />`,
    );
    assert.include(windowsAdml(), `<displayName>${PRODUCT_NAME}</displayName>`);
    assert.notInclude(admx, UPSTREAM_SUBKEY);
    for (const name of [
      ...Object.keys(WINDOWS_POLICY_VALUES),
      ...Object.keys(WINDOWS_POLICY_GROUPS),
    ]) {
      assert.include(admx, `valueName="${name}"`);
    }

    // What Group Policy writes for each policy and checkbox: the template's key and value name.
    const policyKey = (name: string) =>
      new RegExp(`<policy name="${name}"[^>]* key="([^"]+)"`).exec(admx)?.[1] ?? "";
    const checkboxKey = (list: keyof typeof WINDOWS_POLICY_LISTS, box: string) =>
      new RegExp(`<boolean id="${list}_${box}" key="([^"]+)" valueName="${box}"`).exec(admx)?.[1] ??
      "";
    const read = (registry: Record<string, RegistryKey>) =>
      readManagedPolicy("win32").pipe(Effect.provide(machine([], "", registry)));
    const text = (name: string, data: string) => ({ name, type: "REG_SZ" as const, data });
    const dword = (name: string, data: number) => ({ name, type: "REG_DWORD" as const, data });

    // Organization enabled with the support URL left blank, and nothing else configured.
    const organization = policyKey("Organization");
    const plain = yield* read({
      [organization]: {
        values: [text("Organization", "Example Corp"), text("SupportUrl", "")],
        subkeys: [],
      },
    });
    assert.equal(plain?.origin, "product");
    assert.deepStrictEqual(plain?.document, unrestricted);

    // Usage data Disabled, and only the desktop app allowed.
    assert.equal(policyKey("Telemetry"), organization);
    assert.equal(policyKey("Clients"), organization);
    const clients = checkboxKey("Clients", "desktop");
    assert.equal(checkboxKey("Clients", "remote"), clients);
    const limited = yield* read({
      [organization]: {
        values: [text("Organization", "Example Corp"), dword("Telemetry", 0), dword("Clients", 1)],
        subkeys: [clients.slice(organization.length + 1)],
      },
      [clients]: {
        values: [dword("desktop", 1), dword("local-browser", 0), dword("remote", 0)],
        subkeys: [],
      },
    });
    assert.deepStrictEqual(limited?.document, restrictive);
  }),
);

// Shipped Group Policy registry keys: renaming or removing one breaks deployed GPOs.
it("keeps shipped Windows Group Policy registry names intact", () => {
  assert.includeMembers(Object.keys(WINDOWS_POLICY_VALUES), [
    "Organization",
    "SupportUrl",
    "Settings",
    "MaxRuntimeMode",
    "Connect",
    "WebhookTasks",
    "Telemetry",
    "BrowserCookieImport",
    "PreviewTunnel",
    "WorktreeLayoutCommands",
    "LinkedEnvironments",
    "ProviderInstances",
    "UpdatesMode",
    "UpdatesFeedUrl",
    "AllowNightly",
  ]);
  assert.includeMembers(Object.keys(WINDOWS_POLICY_LISTS), ["Clients", "AllowedDrivers"]);
  assert.includeMembers(Object.keys(WINDOWS_POLICY_GROUPS), [
    "Clients",
    "AllowedDrivers",
    "Updates",
  ]);
});
