import { describe, expect, it } from "vite-plus/test";

import {
  parseForkClerkHostname,
  parseForkOwnedOrigin,
  resolveDesktopUpdateRepository,
  resolveProductConfig,
  UPSTREAM_LINK_COMPATIBILITY_ORIGINS,
} from "./productConfig.ts";

const forkKey = `pk_live_${btoa("accounts.fork.example.test$")}`;
const web = {
  T3CODE_WEB_ROUTER_URL: "https://app.fork.example.test",
  T3CODE_WEB_LATEST_DOMAIN: "latest.fork.example.test",
  T3CODE_WEB_NIGHTLY_DOMAIN: "nightly.fork.example.test",
};
const connect = {
  T3CODE_CLERK_PUBLISHABLE_KEY: forkKey,
  T3CODE_CLERK_JWT_TEMPLATE: "template",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
  T3CODE_RELAY_URL: "https://relay.fork.example.test",
};
const label63 = "a".repeat(63);
const name253 = [label63, label63, label63, "d".repeat(61)].join(".");
const name254 = [label63, label63, label63, "d".repeat(62)].join(".");
// Lowercases to an ASCII "k", so it must be rejected before lowercasing.
const KELVIN_SIGN = String.fromCodePoint(0x212a);

describe("resolveDesktopUpdateRepository", () => {
  it("prefers the explicit update repository and otherwise uses the CI repository", () => {
    expect(
      resolveDesktopUpdateRepository({
        GITHUB_REPOSITORY: "pingdotgg/t3code",
        T3CODE_DESKTOP_UPDATE_REPOSITORY: " fork/releases ",
      }),
    ).toEqual({ owner: "fork", name: "releases" });
    expect(resolveDesktopUpdateRepository({ GITHUB_REPOSITORY: "fork/ci-repo" })).toEqual({
      owner: "fork",
      name: "ci-repo",
    });
    expect(resolveDesktopUpdateRepository({})).toBeNull();
  });

  it.each([
    "",
    "  ",
    "owner/repo/extra",
    "owner#notes/repo",
    "owner/repo?tab=notes",
    "owner/..",
    "Pingdotgg/T3Code",
  ])(
    "rejects an invalid explicit repository even when the CI repository is valid: %j",
    (repository) => {
      expect(() =>
        resolveDesktopUpdateRepository({
          T3CODE_DESKTOP_UPDATE_REPOSITORY: repository,
          GITHUB_REPOSITORY: "fork/ci-repo",
        }),
      ).toThrow("T3CODE_DESKTOP_UPDATE_REPOSITORY");
    },
  );

  it("rejects an upstream CI repository when there is no explicit override", () => {
    expect(() => resolveDesktopUpdateRepository({ GITHUB_REPOSITORY: "pingdotgg/t3code" })).toThrow(
      "GITHUB_REPOSITORY",
    );
  });
});

describe("resolveProductConfig", () => {
  it.each([{}, { T3CODE_DISTRIBUTION: "" }, { T3CODE_DISTRIBUTION: "fork" }])(
    "resolves %j to T3CodeJP with every optional service disabled, never upstream",
    (env) => {
      const config = resolveProductConfig(env);
      expect(config.distribution).toBe("fork");
      expect(config.hostedWeb).toEqual({ kind: "disabled" });
      expect(config.connect).toEqual({ kind: "disabled" });
      expect(config.links).toEqual({
        generate: null,
        accept: UPSTREAM_LINK_COMPATIBILITY_ORIGINS,
        authReturn: [],
      });
      expect(config.mobile).toMatchObject({ projectId: undefined, updatesEnabled: false });
    },
  );

  it.each(["upstream", "other"])("rejects T3CODE_DISTRIBUTION=%s", (distribution) => {
    expect(() => resolveProductConfig({ T3CODE_DISTRIBUTION: distribution })).toThrow(
      "T3CODE_DISTRIBUTION must be unset or fork",
    );
  });

  it("generates fork links only and accepts upstream links as compatibility", () => {
    const config = resolveProductConfig(web);
    expect(config.links.generate).toBe("https://app.fork.example.test");
    expect(config.links.authReturn).toEqual([
      "https://app.fork.example.test",
      "https://latest.fork.example.test",
      "https://nightly.fork.example.test",
    ]);
    expect(config.links.accept).toEqual([
      ...config.links.authReturn,
      ...UPSTREAM_LINK_COMPATIBILITY_ORIGINS,
    ]);
  });

  it.each([
    [{ T3CODE_WEB_ROUTER_URL: web.T3CODE_WEB_ROUTER_URL }, "all three"],
    [{ ...web, T3CODE_WEB_ROUTER_URL: "https://app.t3.codes" }, "fork-owned"],
    [{ ...web, T3CODE_WEB_LATEST_DOMAIN: "latest.t3.codes" }, "fork-owned"],
    [{ ...web, T3CODE_WEB_NIGHTLY_DOMAIN: "latest.fork.example.test" }, "distinct"],
    [{ ...web, T3CODE_WEB_ROUTER_URL: "http://app.fork.example.test" }, "HTTPS"],
  ])("rejects invalid hosted Web settings %#", (settings, message) => {
    expect(() => resolveProductConfig(settings)).toThrow(message);
  });

  it("enables Connect only when complete and fork-owned, independently of hosted Web", () => {
    const config = resolveProductConfig(connect);
    expect(config.hostedWeb).toEqual({ kind: "disabled" });
    expect(config.connect).toMatchObject({
      kind: "enabled",
      relayUrl: "https://relay.fork.example.test",
    });
    expect(() => resolveProductConfig({ ...connect, T3CODE_RELAY_URL: "" })).toThrow("all four");
    expect(() =>
      resolveProductConfig({
        ...connect,
        T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("clerk.t3.codes$")}`,
      }),
    ).toThrow("fork-owned Clerk");
    expect(() =>
      resolveProductConfig({ ...connect, T3CODE_RELAY_URL: "https://relay.t3.codes" }),
    ).toThrow("fork-owned");
    for (const domains of [
      "app.t3.codes",
      "accounts.fork.example.test,127.0.0.1",
      "0x7f.0x1",
      "passkeys",
      "accounts.fork.example.test,",
      `${KELVIN_SIGN}eys.fork.example.test`,
    ]) {
      expect(() =>
        resolveProductConfig({ ...connect, T3CODE_CLERK_PASSKEY_RP_DOMAINS: domains }),
      ).toThrow("fork-owned domains");
    }
    expect(
      resolveProductConfig({
        ...connect,
        T3CODE_CLERK_PASSKEY_RP_DOMAINS: " Accounts.Fork.example.test, xn--r8jz45g.corp.internal ",
      }).connect.kind,
    ).toBe("enabled");
  });

  it("rejects upstream mobile identities and invalid update switches", () => {
    const project = "11111111-2222-4333-8444-555555555555";
    expect(
      resolveProductConfig({ T3CODE_MOBILE_EAS_OWNER: "me", T3CODE_MOBILE_EAS_PROJECT_ID: project })
        .mobile,
    ).toMatchObject({ owner: "me", projectId: project, updatesEnabled: true });
    expect(
      resolveProductConfig({
        T3CODE_MOBILE_EAS_OWNER: "me",
        T3CODE_MOBILE_EAS_PROJECT_ID: project,
        T3CODE_MOBILE_UPDATES_ENABLED: "0",
      }).mobile.updatesEnabled,
    ).toBe(false);
    for (const [settings, message] of [
      [{ T3CODE_MOBILE_EAS_OWNER: "me" }, "Set both"],
      [
        { T3CODE_MOBILE_EAS_OWNER: "pingdotgg", T3CODE_MOBILE_EAS_PROJECT_ID: project },
        "own Expo account",
      ],
      [{ T3CODE_MOBILE_EAS_OWNER: "me", T3CODE_MOBILE_EAS_PROJECT_ID: "not-a-uuid" }, "UUID"],
      [{ T3CODE_MOBILE_UPDATES_ENABLED: "1" }, "require a fork EAS project"],
      [{ T3CODE_MOBILE_UPDATES_ENABLED: "false" }, "must be unset, 0, or 1"],
      [{ T3CODE_MOBILE_UPDATES_ENABLED: "no" }, "must be unset, 0, or 1"],
      [{ T3CODE_MOBILE_APPLE_TEAM_ID: "ARK85ZXQ4Z" }, "Apple team ID"],
      [{ T3CODE_MOBILE_CLERK_DOMAIN: "clerk.t3.codes" }, "fork-owned hostname"],
      [{ T3CODE_MOBILE_CLERK_DOMAIN: "10.0.0.5" }, "fork-owned hostname"],
      [{ T3CODE_MOBILE_CLERK_DOMAIN: "0x7f.0x1" }, "fork-owned hostname"],
      [{ T3CODE_MOBILE_CLERK_DOMAIN: "my-clerk" }, "fork-owned hostname"],
      [{ T3CODE_MOBILE_CLERK_DOMAIN: "clerk.fork.example.test." }, "fork-owned hostname"],
      [
        { T3CODE_MOBILE_CLERK_DOMAIN: `${KELVIN_SIGN}lerk.fork.example.test` },
        "fork-owned hostname",
      ],
    ] as const) {
      expect(() => resolveProductConfig(settings)).toThrow(message);
    }
    expect(
      resolveProductConfig({ T3CODE_MOBILE_CLERK_DOMAIN: "Clerk.XN--R8JZ45G.example" }).mobile
        .clerkDomain,
    ).toBe("clerk.xn--r8jz45g.example");
  });
});

describe("fork trust-boundary primitives", () => {
  it.each([
    ["https://relay.t3.codes", "a fork-owned HTTPS domain"],
    ["https://T3.Codes.", "a fork-owned HTTPS domain"],
    ["https://relay.example.test:8443", "an HTTPS domain"],
    ["https://relay.example.test/path", "an HTTPS domain"],
    ["https://user:pw@relay.example.test", "an HTTPS domain"],
    ["http://relay.example.test", "an HTTPS domain"],
    ["https://127.0.0.1", "an HTTPS domain"],
    ["https://203.0.113.7", "an HTTPS domain"],
    ["https://2130706433", "an HTTPS domain"],
    ["https://0x7f.0x1", "an HTTPS domain"],
    ["https://[::1]", "an HTTPS domain"],
    ["https://[2001:db8::1]", "an HTTPS domain"],
    ["https://my-relay", "an HTTPS domain"],
    ["https://relay.example.test.", "an HTTPS domain"],
    [`https://${"a".repeat(64)}.example.test`, "an HTTPS domain"],
    [`https://${name254}`, "an HTTPS domain"],
  ])("rejects %s as a fork-owned origin", (input, message) => {
    expect(() => parseForkOwnedOrigin("NAME", input)).toThrow(`NAME must be ${message} origin.`);
  });

  it.each([
    `pk_live_${btoa("clerk.t3.codes$")}`,
    `pk_live_${btoa("127.0.0.1$")}`,
    `pk_live_${btoa("clerk$")}`,
    `pk_live_${btoa("accounts.fork.example.test.$")}`,
    "pk_live_not-base64!",
    "sk_live_abc",
    "",
  ])("rejects %j as a fork Clerk publishable key", (key) => {
    expect(() => parseForkClerkHostname("KEY", key)).toThrow(
      "KEY must be from the fork-owned Clerk instance.",
    );
  });

  it("parses fork-owned values", () => {
    for (const [input, origin] of [
      ["https://Relay.Example.test/", "https://relay.example.test"],
      ["https://relay.corp.internal", "https://relay.corp.internal"],
      ["https://xn--r8jz45g.example", "https://xn--r8jz45g.example"],
      ["https://例え.example", "https://xn--r8jz45g.example"],
      [`https://${name253}`, `https://${name253}`],
    ] as const) {
      expect(parseForkOwnedOrigin("NAME", input)).toBe(origin);
    }
    expect(parseForkClerkHostname("KEY", forkKey)).toBe("accounts.fork.example.test");
    expect(parseForkClerkHostname("KEY", `pk_test_${btoa("Clerk.Fork.example.test$")}`)).toBe(
      "clerk.fork.example.test",
    );
  });
});
