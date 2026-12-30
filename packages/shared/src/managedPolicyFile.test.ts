import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ManagedPolicyDocument, ManagedPolicyRemote } from "@t3tools/contracts/managedPolicy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEFAULT_HOME_DIRECTORY } from "./productIdentity.ts";
import * as HostProcess from "./HostProcess.ts";

import {
  ManagedPolicyFileError,
  readManagedPolicy,
  type RegistryKey,
  layerWindowsRegistry,
  resolveRemotePolicy,
  signRemotePolicy,
  WindowsRegistry,
  WindowsRegistryError,
} from "./managedPolicyFile.ts";

const policy = JSON.stringify({ schemaVersion: 1, organization: "Example Corp" });

/** What a command prints and exits with. */
type Result = { readonly stdout: string; readonly exitCode: number };

/** Registry keys by full subkey, each holding values or failing to read; or one error for every read. */
type RegistryAnswer =
  | Readonly<Record<string, RegistryKey | WindowsRegistryError>>
  | WindowsRegistryError;
const isRegistryError = Schema.is(WindowsRegistryError);

// Literal, so a moved reader fails these tests. T3CodeJP's own locations come first; the shared
// ones are where released builds and upstream T3 Code read, and are inherited only without them.
const PRODUCT = {
  profile: "/Library/Managed Preferences/io.github.ymsaki.t3codejp.plist",
  subkey: "SOFTWARE\\Policies\\T3CodeJP",
  file: {
    darwin: "/Library/Application Support/T3CodeJP/policy.json",
    win32: "C:\\Program Files\\Common Files\\T3CodeJP\\policy.json",
    linux: "/etc/t3codejp/policy.json",
  },
} as const;
const SHARED = {
  profile: "/Library/Managed Preferences/com.t3tools.t3code.plist",
  subkey: "SOFTWARE\\Policies\\T3Tools\\T3Code",
  file: {
    darwin: "/Library/Application Support/T3Code/policy.json",
    win32: "C:\\Program Files\\T3Code\\policy.json",
    linux: "/etc/t3code/policy.json",
  },
} as const;
type Platform = keyof typeof PRODUCT.file;

/**
 * Files that exist (null: one that exists but cannot be read), what a command prints and exits
 * with by command name or by the profile it converts, and the registry. Every path, profile and
 * key the reader touches is pushed to `touched`.
 */
const machine = (
  files: Readonly<Record<string, string | null>>,
  commands: Readonly<Record<string, Result>>,
  registry: RegistryAnswer,
  touched: Array<string> = [],
) =>
  Layer.mergeAll(
    Layer.succeed(
      WindowsRegistry,
      WindowsRegistry.of({
        readMachineKey: (subkey) => {
          touched.push(subkey);
          if (isRegistryError(registry)) return Effect.fail(registry);
          const key = registry[subkey];
          return isRegistryError(key) ? Effect.fail(key) : Effect.succeed(key);
        },
      }),
    ),
    FileSystem.layerNoop({
      exists: (path) => {
        touched.push(path);
        return Effect.succeed(path in files);
      },
      readFileString: (path) => {
        const contents = files[path];
        return contents === null || contents === undefined
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: path,
              }),
            )
          : Effect.succeed(contents);
      },
    }),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        const { command: name, args } = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        };
        const result = commands[args.at(-1) ?? ""] ??
          commands[name] ?? { stdout: "", exitCode: 127 };
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(result.exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(result.stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    ),
    NodeCrypto.layer,
    Path.layer,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("no remote policy here")),
    ),
  );

/** A policy key at `root` holding `values`, with checkbox subkeys of `name=0|1` entries. */
const policyKey = (
  values: RegistryKey["values"],
  subkeys: Readonly<Record<string, Readonly<Record<string, number>>>> = {},
  root: string = PRODUCT.subkey,
): Readonly<Record<string, RegistryKey>> => ({
  [root]: { values, subkeys: Object.keys(subkeys) },
  ...Object.fromEntries(
    Object.entries(subkeys).map(([name, boxes]) => [
      `${root}\\${name}`,
      {
        values: Object.entries(boxes).map(([box, data]) => ({
          name: box,
          type: "REG_DWORD" as const,
          data,
        })),
        subkeys: [],
      },
    ]),
  ),
});
const text = (name: string, data: string) => ({ name, type: "REG_SZ" as const, data });
const dword = (name: string, data: number) => ({ name, type: "REG_DWORD" as const, data });

const read = (
  platform: NodeJS.Platform,
  files: Parameters<typeof machine>[0],
  commands: Parameters<typeof machine>[1] = {},
  registry: RegistryAnswer = {},
) =>
  readManagedPolicy(platform).pipe(
    Effect.map((found) => found?.source),
    Effect.catchTags({
      ManagedPolicyFileError: (error) => Effect.succeed(`error: ${error.reason}`),
    }),
    Effect.provide(machine(files, commands, registry)),
  );

describe("readManagedPolicy", () => {
  it.effect("reads a macOS configuration profile, and refuses one beside a policy file", () =>
    Effect.gen(function* () {
      const plutil = { "/usr/bin/plutil": { stdout: policy, exitCode: 0 } };
      const profile = { [PRODUCT.profile]: "<binary plist>" };
      const file = { [PRODUCT.file.darwin]: policy };

      assert.equal(yield* read("darwin", profile, plutil), PRODUCT.profile);
      const plist = (contents: object) => ({
        "/usr/bin/plutil": { stdout: JSON.stringify(contents), exitCode: 0 },
      });
      const settings = JSON.parse(policy);
      // What macOS 27 writes for a manually installed profile.
      assert.equal(
        yield* read(
          "darwin",
          profile,
          plist({ ...settings, PayloadUUID: "e8c7f49b", _manualProfile: true }),
        ),
        PRODUCT.profile,
      );
      assert.equal(
        yield* read("darwin", profile, plist({ Forced: [{ mcx_preference_settings: settings }] })),
        PRODUCT.profile,
      );
      // Keys beside the wrapper, or a second entry, are refused rather than dropped or merged.
      for (const ambiguous of [
        { Forced: [{ mcx_preference_settings: settings }], limits: { telemetry: false } },
        { Forced: [{ mcx_preference_settings: settings }, { mcx_preference_settings: settings }] },
      ]) {
        assert.include(
          yield* read("darwin", profile, plist(ambiguous)),
          "does not match the policy schema",
        );
      }
      assert.equal(yield* read("darwin", file), PRODUCT.file.darwin);
      const typo = JSON.stringify({ ...settings, limits: { maxRuntimeMod: "auto" } });
      assert.include(
        yield* read("darwin", { [PRODUCT.file.darwin]: typo }),
        '["limits"]["maxRuntimeMod"]',
      );
      assert.isUndefined(yield* read("darwin", {}));
      assert.include(
        yield* read("darwin", { ...profile, ...file }, plutil),
        "deploy the policy one way",
      );
      // A profile plutil cannot convert fails closed rather than reading as no policy.
      assert.include(
        yield* read("darwin", profile, { "/usr/bin/plutil": { stdout: "", exitCode: 1 } }),
        "cannot be read",
      );
    }),
  );

  it.effect(
    "reads a Policy value of JSON from the registry, and treats only an absent key as none",
    () =>
      Effect.gen(function* () {
        const file = { [PRODUCT.file.win32]: policy };
        const win32 = (files: Readonly<Record<string, string>>, registry: RegistryAnswer) =>
          read("win32", files, {}, registry);
        const json = policyKey([text("Policy", policy)]);

        assert.equal(yield* win32({}, json), `HKLM\\${PRODUCT.subkey}`);
        assert.isUndefined(yield* win32({}, {}));
        assert.equal(yield* win32(file, {}), PRODUCT.file.win32);
        assert.include(yield* win32(file, json), "deploy the policy one way");
        // A read that fails, here access denied, is not read as no policy, file or not.
        for (const files of [{}, file]) {
          assert.include(
            yield* win32(files, new WindowsRegistryError({ code: 5 })),
            "the registry cannot be read (Windows error 5)",
          );
        }
        assert.include(
          yield* win32({}, new WindowsRegistryError({})),
          "cannot load its registry reader; reinstall T3 Code",
        );
        assert.include(
          yield* win32({}, policyKey([{ name: "Policy", type: "other" }])),
          "its Policy value is not a string (REG_SZ)",
        );
        assert.include(
          yield* win32({}, policyKey([text("Policy", "{ not json")])),
          "does not match the policy schema",
        );
        for (const both of [
          policyKey([text("Policy", policy), text("Organization", "Example")]),
          policyKey([text("Policy", policy)], { Clients: { desktop: 1 } }),
        ]) {
          assert.include(yield* win32({}, both), "both a Policy value and Group Policy settings");
        }
        // Not Configured clears a list policy's values but can leave its empty subkey behind.
        assert.equal(
          yield* win32({}, policyKey([text("Policy", policy)], { Clients: {} })),
          `HKLM\\${PRODUCT.subkey}`,
        );
      }),
  );

  it.effect("builds the policy from the values the Group Policy template writes", () =>
    Effect.gen(function* () {
      const organization = text("Organization", "Société 日本 ✓");
      const document = (registry: RegistryAnswer) =>
        readManagedPolicy("win32", ["codex", "claudeAgent"]).pipe(
          Effect.map((found): unknown => found?.document),
          Effect.catchTags({
            ManagedPolicyFileError: (error) => Effect.succeed(`error: ${error.reason}`),
          }),
          Effect.provide(machine({}, {}, registry)),
        );

      assert.deepStrictEqual(
        yield* document(
          policyKey(
            [
              organization,
              text("SupportUrl", ""),
              // Registry names ignore case.
              text("maxRuntimeMode", "auto-accept-edits"),
              dword("Telemetry", 0),
              text("Settings", '{"enableAgentBrowserAccess": {"value": false, "locked": true}}'),
              text("UpdatesMode", "off"),
              dword("AllowNightly", 1),
              dword("Updates", 1),
              dword("Clients", 1),
              dword("AllowedDrivers", 1),
            ],
            // Registry names ignore case, so a subkey written in other case still counts.
            {
              clients: { Desktop: 1, "LOCAL-BROWSER": 1, REMOTE: 1 },
              AllowedDrivers: { Codex: 1, CLAUDEAGENT: 1, UnknownDriver: 1 },
            },
          ),
        ),
        {
          schemaVersion: 1,
          organization: "Société 日本 ✓",
          settings: { enableAgentBrowserAccess: { value: false, locked: true } },
          limits: {
            maxRuntimeMode: "auto-accept-edits",
            telemetry: false,
            updates: { mode: "off", allowNightly: true },
            clients: ["desktop", "local-browser", "remote"],
            providers: { allowedDrivers: ["codex", "claudeAgent", "UnknownDriver"] },
          },
        },
      );

      // Disabling a policy leaves each checkbox's falseValue behind; it restricts nothing.
      const disabledGroups = {
        Clients: { desktop: 0, "local-browser": 0, remote: 0 },
        AllowedDrivers: { codex: 0, claudeAgent: 0 },
      };
      assert.deepStrictEqual(
        yield* document(
          policyKey(
            [
              organization,
              dword("Clients", 0),
              dword("AllowedDrivers", 0),
              dword("Updates", 0),
              dword("AllowNightly", 0),
              dword("Telemetry", 0),
            ],
            disabledGroups,
          ),
        ),
        { schemaVersion: 1, organization: "Société 日本 ✓", limits: { telemetry: false } },
      );
      // With nothing else configured, that is no policy rather than one missing Organization.
      assert.isUndefined(
        yield* document(
          policyKey([dword("AllowedDrivers", 0)], {
            AllowedDrivers: disabledGroups.AllowedDrivers,
          }),
        ),
      );
      assert.isUndefined(yield* document(policyKey([])));

      // Anything the template does not write fails closed rather than being ignored.
      for (const [registry, reason] of [
        [policyKey([organization, dword("Telemetry", 2)]), "DWORD of 0 or 1"],
        [policyKey([organization, text("MaxMode", "auto")]), "not a T3 Code policy value"],
        [policyKey([organization], { Other: { x: 1 } }), "Other is not a T3 Code policy key"],
        [
          {
            ...policyKey([organization, dword("Clients", 1)], { Clients: { desktop: 1 } }),
            [`${PRODUCT.subkey}\\Clients`]: { values: [dword("desktop", 1)], subkeys: ["Nested"] },
          },
          "Clients\\Nested is not a T3 Code policy key",
        ],
        [policyKey([organization, text("Settings", "{")]), "not valid JSON"],
        [policyKey([organization, dword("Clients", 2)]), "DWORD of 0 or 1"],
        [
          policyKey([organization, dword("Clients", 1)], { Clients: { UnknownClient: 1 } }),
          "does not match the policy schema",
        ],
        [
          policyKey([organization, dword("Clients", 1)], { Clients: { desktop: 0 } }),
          "does not match the policy schema",
        ],
        [policyKey([dword("Organization", 1)]), "Organization must be a string"],
        // REG_EXPAND_SZ would fill in the reading user's variables.
        [policyKey([{ name: "Organization", type: "other" }]), "Organization must be a string"],
        [
          policyKey([text("MaxRuntimeMode", "auto-accept-edits")]),
          "set the Organization policy whenever another T3 Code policy is set",
        ],
      ] as const) {
        assert.include(yield* document(registry), reason);
      }
    }),
  );

  it.effect(
    "applies a valid product policy alone, inherits the shared one only without it, and never falls back from a product policy it cannot use",
    () =>
      Effect.gen(function* () {
        const productDoc = { schemaVersion: 1, organization: "Product Corp" };
        const sharedDoc = {
          schemaVersion: 1,
          organization: "Shared Corp",
          limits: { telemetry: false, maxRuntimeMode: "approval-required" },
        };
        type Source = "none" | "valid" | "invalid";
        type Setup = {
          readonly files: Record<string, string | null>;
          readonly commands: Record<string, Result>;
          readonly registry: Record<string, RegistryKey | WindowsRegistryError>;
        };
        const json = (source: Source, document: object) =>
          source === "valid" ? JSON.stringify(document) : "{ not json";

        /** Each OS's sources: a policy file everywhere, and the native policy where there is one. */
        const deploy = (
          platform: Platform,
          native: boolean,
          location: typeof PRODUCT | typeof SHARED,
          source: Source,
          document: object,
          setup: Setup,
        ) => {
          if (source === "none") return;
          if (!native) {
            setup.files[location.file[platform]] = json(source, document);
          } else if (platform === "darwin") {
            setup.files[location.profile] = "<binary plist>";
            setup.commands[location.profile] =
              source === "valid"
                ? { stdout: JSON.stringify(document), exitCode: 0 }
                : { stdout: "", exitCode: 1 };
          } else {
            setup.registry[location.subkey] = {
              values: [text("Policy", json(source, document))],
              subkeys: [],
            };
          }
        };
        const run = (setup: Setup, platform: Platform, touched: Array<string> = []) =>
          readManagedPolicy(platform).pipe(
            Effect.map((found) =>
              found === undefined
                ? "none"
                : `${found.origin} ${found.source} ${(found.document as { organization: string }).organization}`,
            ),
            Effect.catchTags({
              ManagedPolicyFileError: (error) => Effect.succeed(`error at ${error.path}`),
            }),
            Effect.provide(machine(setup.files, setup.commands, setup.registry, touched)),
          );
        const sharedTouched = (touched: ReadonlyArray<string>, platform: Platform) =>
          touched.some(
            (entry) =>
              entry === SHARED.profile ||
              entry === SHARED.file[platform] ||
              entry.startsWith(SHARED.subkey),
          );

        const productSource = (platform: Platform, native: boolean) =>
          !native
            ? PRODUCT.file[platform]
            : platform === "darwin"
              ? PRODUCT.profile
              : `HKLM\\${PRODUCT.subkey}`;
        const sharedSource = (platform: Platform, native: boolean) =>
          !native
            ? SHARED.file[platform]
            : platform === "darwin"
              ? SHARED.profile
              : `HKLM\\${SHARED.subkey}`;

        const cases: ReadonlyArray<readonly [Platform, boolean]> = [
          ["darwin", true],
          ["darwin", false],
          ["win32", true],
          ["win32", false],
          ["linux", false],
        ];
        for (const [platform, native] of cases) {
          const sources: ReadonlyArray<Source> = ["none", "valid", "invalid"];
          for (const product of sources) {
            for (const shared of sources) {
              const setup: Setup = { files: {}, commands: {}, registry: {} };
              deploy(platform, native, PRODUCT, product, productDoc, setup);
              deploy(platform, native, SHARED, shared, sharedDoc, setup);
              const touched: Array<string> = [];
              const expected =
                product === "valid"
                  ? `product ${productSource(platform, native)} Product Corp`
                  : product === "invalid"
                    ? `error at ${productSource(platform, native)}`
                    : shared === "valid"
                      ? `shared ${sharedSource(platform, native)} Shared Corp`
                      : shared === "invalid"
                        ? `error at ${sharedSource(platform, native)}`
                        : "none";
              const label = `${platform} ${native ? "native" : "file"}: product ${product}, shared ${shared}`;
              assert.equal(yield* run(setup, platform, touched), expected, label);
              // A product policy, usable or not, settles it: the shared location is never read.
              assert.equal(sharedTouched(touched, platform), product === "none", label);
            }
          }
        }

        const organizationOnly = text("Organization", "Product Corp");
        const inherits = `shared HKLM\\${SHARED.subkey} Shared Corp`;
        const shared = {
          [SHARED.subkey]: { values: [text("Policy", JSON.stringify(sharedDoc))], subkeys: [] },
        };
        const win32 = (registry: Setup["registry"], files: Setup["files"] = {}) =>
          run({ files, commands: {}, registry: { ...shared, ...registry } }, "win32");
        // An empty product key, or one holding only policies set to Disabled, is no product policy.
        assert.equal(yield* win32(policyKey([])), inherits);
        assert.equal(
          yield* win32(policyKey([dword("Clients", 0)], { Clients: { desktop: 0, remote: 0 } })),
          inherits,
        );
        // A product key or file that cannot be read stops startup rather than inheriting.
        assert.equal(
          yield* win32({ [PRODUCT.subkey]: new WindowsRegistryError({ code: 5 }) }),
          `error at HKLM\\${PRODUCT.subkey}`,
        );
        assert.equal(
          yield* win32({}, { [PRODUCT.file.win32]: null }),
          `error at ${PRODUCT.file.win32}`,
        );
        assert.equal(
          yield* win32(policyKey([organizationOnly, dword("Telemetry", 2)])),
          `error at HKLM\\${PRODUCT.subkey}`,
        );
        // A product policy with no limits frees this app from a restrictive shared policy.
        const unrestricted = yield* readManagedPolicy("win32").pipe(
          Effect.map((found) => found?.document),
          Effect.provide(machine({}, {}, { ...shared, ...policyKey([organizationOnly]) })),
        );
        assert.deepStrictEqual(unrestricted, { schemaVersion: 1, organization: "Product Corp" });
        // And a product policy file stricter than the shared one is applied as is.
        const strict = {
          schemaVersion: 1,
          organization: "Product Corp",
          limits: { telemetry: false },
        } as const;
        const lenient = JSON.stringify({ schemaVersion: 1, organization: "Shared Corp" });
        const touched: Array<string> = [];
        const stricter = yield* readManagedPolicy("win32").pipe(
          Effect.provide(
            machine(
              { [PRODUCT.file.win32]: JSON.stringify(strict), [SHARED.file.win32]: lenient },
              {},
              { [SHARED.subkey]: { values: [text("Policy", lenient)], subkeys: [] } },
              touched,
            ),
          ),
        );
        assert.deepStrictEqual(stricter, {
          origin: "product",
          source: PRODUCT.file.win32,
          document: strict,
        });
        assert.isFalse(sharedTouched(touched, "win32"));
      }),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "lists registry values and subkeys through the Win32 API",
    () =>
      Effect.gen(function* () {
        const registry = yield* WindowsRegistry;
        const version = yield* registry.readMachineKey(
          "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
        );
        const value = (name: string) => version?.values.find((entry) => entry.name === name);
        const product = value("ProductName");
        assert.match(product?.type === "REG_SZ" ? product.data : "", /Windows/);
        assert.equal(value("CurrentMajorVersionNumber")?.type, "REG_DWORD");
        assert.isUndefined(yield* registry.readMachineKey("SOFTWARE\\T3CodeNoSuchKey"));
        const windows = yield* registry.readMachineKey(
          "SOFTWARE\\Microsoft\\Windows\\CurrentVersion",
        );
        // REG_EXPAND_SZ, which would otherwise expand the user's variables.
        assert.equal(
          windows?.values.find((entry) => entry.name === "ProgramFilesPath")?.type,
          "other",
        );
        const parent = yield* registry.readMachineKey("SOFTWARE\\Microsoft\\Windows NT");
        assert.isTrue(parent?.subkeys.includes("CurrentVersion"));
      }).pipe(Effect.provide(layerWindowsRegistry(() => import("ffi-rs")))),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("resolveRemotePolicy", (it) => {
  const url = "https://it.example/t3.jwt";
  const strict: ManagedPolicyDocument = {
    schemaVersion: 1,
    organization: "Example Corp",
    limits: { telemetry: false },
  };
  const unenforceable: ManagedPolicyDocument = { ...strict, supportUrl: "newer" };

  it.effect("applies only a policy signed for its URL, and blocks without one by default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-policy-" });
      const keyPair = Effect.gen(function* () {
        const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
        return {
          publicKey: yield* Jwk.importPublic(pair.publicKey, "EdDSA").pipe(
            Effect.flatMap((key) => Jwk.exportSpki(key, { format: "pem" })),
          ),
          privateKey: yield* Jwk.importPrivate(pair.privateKey, "EdDSA").pipe(
            Effect.flatMap((key) => Jwk.exportPkcs8(key, { format: "pem" })),
          ),
        };
      });
      const admin = yield* keyPair;
      const next = yield* keyPair;
      const user = yield* keyPair;
      const sign = ({ privateKey }: typeof admin, document = strict, signedUrl = url) =>
        signRemotePolicy({ document, url: signedUrl, privateKey }).pipe(Effect.map(Redacted.value));
      /** What applies when `url` serves `body`, or cannot be reached. */
      const resolve = (
        body: string | undefined,
        required = false,
        asServer = true,
        installed = true,
        publicKeys: ManagedPolicyRemote["publicKeys"] = [admin.publicKey, next.publicKey],
        endpoint = url,
      ) => {
        const pointer: ManagedPolicyDocument = {
          schemaVersion: 1,
          organization: "Example Corp",
          remote: { url: endpoint, publicKeys, ...(required ? {} : { required }) },
        };
        return resolveRemotePolicy(
          { source: "profile", document: pointer },
          asServer
            ? (document) =>
                document.supportUrl === undefined
                  ? Effect.void
                  : Effect.fail(new ManagedPolicyFileError({ path: url, reason: "unknown" }))
            : undefined,
          installed,
        ).pipe(
          Effect.map((found) => (found.document === pointer ? "unrestricted" : found.document)),
          Effect.catchTags({ ManagedPolicyFileError: () => Effect.succeed("refused") }),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(body ?? "", { status: body === undefined ? 503 : 200 }),
                ),
              ),
            ),
          ),
        );
      };
      assert.equal(
        yield* resolve(undefined, false, true, true, undefined, "https://policy.t3.codes./app.jwt"),
        "refused",
      );
      const unusable = [
        undefined,
        "<html>Sign in to the network</html>",
        yield* sign(user),
        yield* sign(admin, strict, "https://it.example/laxer.jwt"),
        yield* sign(admin, unenforceable),
        (yield* sign(admin)) + " ".repeat(1024 * 1024),
      ];

      for (const body of unusable) {
        assert.equal(yield* resolve(body), "unrestricted");
        assert.equal(yield* resolve(body, true), "refused");
      }

      assert.deepEqual(yield* resolve(yield* sign(admin)), strict);
      // The desktop app cannot check settings, so its copy stays apart from the server's.
      assert.deepEqual(
        yield* resolve(yield* sign(admin, unenforceable), false, false),
        unenforceable,
      );
      assert.deepEqual(yield* resolve(undefined, true, false), unenforceable);
      // `t3 policy check` on a draft leaves the installed policy's copy alone.
      const draft: ManagedPolicyDocument = { ...strict, limits: { telemetry: true } };
      assert.deepEqual(yield* resolve(yield* sign(admin, draft), false, true, false), draft);
      for (const body of unusable) {
        assert.deepEqual(yield* resolve(body), strict);
        assert.deepEqual(yield* resolve(body, true), strict);
        assert.equal(yield* resolve(body, false, true, false), "refused");
      }
      assert.deepEqual(yield* resolve(yield* sign(next, draft), true), draft);

      const t3Home = path.join(home, DEFAULT_HOME_DIRECTORY);
      for (const name of yield* fs.readDirectory(t3Home)) {
        yield* fs.writeFileString(path.join(t3Home, name), yield* sign(user));
      }
      assert.equal(yield* resolve(undefined), "unrestricted");
      assert.equal(yield* resolve(undefined, true), "refused");

      // A mistyped key leaves the others working, and with none left startup stops unless told not to.
      const signed = yield* sign(admin);
      const resolveWith = (required: boolean, ...keys: ManagedPolicyRemote["publicKeys"]) =>
        resolve(signed, required, true, true, keys);
      assert.deepEqual(yield* resolveWith(true, "not a key", admin.publicKey), strict);
      assert.equal(yield* resolveWith(false, "not a key"), "unrestricted");
      assert.equal(yield* resolveWith(true, "not a key"), "refused");
    }).pipe(Effect.scoped),
  );
});
