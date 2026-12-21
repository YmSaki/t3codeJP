import { connectLoopbackRedirectUri, CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import { hostedAppGenerateOrigin, hostedWeb } from "@t3tools/shared/hostedApp";
import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import {
  OFFICIAL_CONNECT,
  parseDevelopmentOrigin,
  parseForkClerkHostname,
  parseForkOwnedOrigin,
} from "@t3tools/shared/productConfig";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { ServerConfig } from "../config.ts";
import type { ConnectAuthority } from "./connectAuthority.core.ts";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: string | undefined;

const CLOUD_CLI_OAUTH_LOOPBACK_PORT = 34338;
const CLOUD_CLI_OAUTH_SCOPES = CONNECT_OAUTH_SCOPES;

// Runtime overrides cross the same fork-isolation boundary as build-time settings
// (docs/internals/product-configuration.md), so they reuse its upstream checks.
function invalidValue(message: string) {
  return new Config.ConfigError(new Schema.SchemaError(new SchemaIssue.InvalidValue({ message })));
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** `vp run dev` always sets it; only then may a runtime override use a development origin. */
const DEV_SERVER_URL = "VITE_DEV_SERVER_URL";

type ParseOverride = (value: string, development: boolean) => string;

/**
 * The one rule for a public value: a blank runtime value counts as unset, so the built-in value
 * applies; with neither, the service is disabled (null). The value in effect must pass `parse`,
 * or `parseOverride` when it is a runtime value, and a failure is an error, never a fallback to
 * the built-in value.
 */
function resolvePublicValue(
  runtimeValue: string | undefined,
  fallback: string,
  parse: (value: string) => string,
  options: { readonly parseOverride?: ParseOverride; readonly development?: boolean } = {},
): string | null {
  const override = runtimeValue?.trim();
  if (override) return (options.parseOverride ?? parse)(override, options.development === true);
  return fallback ? parse(fallback) : null;
}

const parseRelayUrl = (value: string) => parseForkOwnedOrigin("T3CODE_RELAY_URL", value);

// The relay stays HTTPS: CloudLink and every client refuse a relay origin that is not.
const parseRelayOverride: ParseOverride = (value, development) =>
  development
    ? parseDevelopmentOrigin("T3CODE_RELAY_URL", value, ["https:"])
    : parseRelayUrl(value);

function parseClerkPublishableKey(value: string): string {
  parseForkClerkHostname("T3CODE_CLERK_PUBLISHABLE_KEY", value);
  return value;
}

function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);
const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);
const buildTimeRelayClientTracing = {
  tracesUrl: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__,
  ),
  tracesDataset: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__,
  ),
  tracesToken: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__,
  ),
} as const;

export function resolveRelayClientTracingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback = buildTimeRelayClientTracing,
) {
  const isEnabled = () => isRelayTracingEnabled(env);
  if (env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" && !isEnabled()) {
    return null;
  }

  const tracesUrl = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() || fallback.tracesUrl;
  const tracesDataset =
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() || fallback.tracesDataset;
  const tracesToken = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() || fallback.tracesToken;
  const normalizedTracesUrl = normalizeSecureUrl(tracesUrl);
  return normalizedTracesUrl && tracesDataset && tracesToken
    ? { destination: { tracesUrl: normalizedTracesUrl, tracesDataset, tracesToken }, isEnabled }
    : null;
}

/** Null when neither a runtime nor a built-in value is set; fails when the value in effect is invalid. */
function makePublicValueConfig(
  name: string,
  fallback: string,
  parse: (value: string) => string = (value) => value,
  parseOverride?: ParseOverride,
) {
  return Config.all({
    runtimeValue: Config.option(Config.String(name)),
    devServerUrl: Config.option(Config.String(DEV_SERVER_URL)),
  }).pipe(
    Config.mapEffect(({ runtimeValue, devServerUrl }) =>
      Effect.try({
        try: () =>
          resolvePublicValue(Option.getOrUndefined(runtimeValue), fallback, parse, {
            ...(parseOverride ? { parseOverride } : {}),
            development: Boolean(Option.getOrUndefined(devServerUrl)?.trim()),
          }),
        catch: (cause) => invalidValue(errorMessage(cause)),
      }),
    ),
  );
}

function requirePublicValue(name: string, config: Config.Config<string | null>) {
  return config.pipe(
    Config.mapEffect((value) =>
      value === null
        ? Effect.fail(
            new Config.ConfigError(
              new ConfigProvider.SourceError({ message: `${name} is not set.` }),
            ),
          )
        : Effect.succeed(value),
    ),
  );
}

export function makeRelayUrlConfig(fallback = buildTimeRelayUrl) {
  return requirePublicValue(
    "T3CODE_RELAY_URL",
    makePublicValueConfig("T3CODE_RELAY_URL", fallback, parseRelayUrl, parseRelayOverride),
  );
}

const relayUrlConfig = makeRelayUrlConfig();

/** The relay environment links may send to; `null` while none is validly configured. */
export const resolveConfiguredRelayOrigin = Effect.gen(function* () {
  const config = yield* ServerConfig;
  if (config.officialConnectEnabled === true) return OFFICIAL_CONNECT.relayUrl;
  return yield* relayUrlConfig.pipe(Effect.orElseSucceed((): string | null => null));
});

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Build-time hosted Web origins are already fork-owned. A runtime override must be too, except
 * that local development may point it at a loopback HTTP dev server (any port, bare origin).
 */
function parseHostedAppUrl(value: string): string {
  const url = URL.parse(value);
  if (
    url?.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.href === `${url.origin}/`
  ) {
    return url.origin;
  }
  return parseForkOwnedOrigin("T3CODE_HOSTED_APP_URL", value);
}

const parseHostedAppOverride: ParseOverride = (value, development) =>
  development
    ? parseDevelopmentOrigin("T3CODE_HOSTED_APP_URL", value, ["http:", "https:"])
    : parseHostedAppUrl(value);

export const optionalHostedAppUrlConfig = makePublicValueConfig(
  "T3CODE_HOSTED_APP_URL",
  hostedAppGenerateOrigin ?? "",
  parseHostedAppUrl,
  parseHostedAppOverride,
);

export const hostedAppUrlConfig = requirePublicValue(
  "T3CODE_HOSTED_APP_URL",
  optionalHostedAppUrlConfig,
);

const defaultAgentApprovalAppUrl =
  hostedWeb.kind === "disabled"
    ? ""
    : typeof __T3CODE_BUILD_CHANNEL__ !== "undefined" && __T3CODE_BUILD_CHANNEL__ === "nightly"
      ? hostedWeb.nightly
      : hostedWeb.router;

/** Null when hosted Web is disabled; an invalid override fails rather than using the built-in app. */
export function makeAgentApprovalAppUrlConfig(fallback = defaultAgentApprovalAppUrl) {
  return makePublicValueConfig(
    "T3CODE_HOSTED_APP_URL",
    fallback,
    parseHostedAppUrl,
    parseHostedAppOverride,
  );
}

export interface CloudCliOAuthConfig {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
}

export function makeCloudCliOAuthConfig({
  clerkPublishableKeyFallback = buildTimeClerkPublishableKey,
  clerkCliOAuthClientIdFallback = buildTimeClerkCliOAuthClientId,
}: {
  readonly clerkPublishableKeyFallback?: string;
  readonly clerkCliOAuthClientIdFallback?: string;
} = {}) {
  return Config.all({
    clerkPublishableKey: requirePublicValue(
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      makePublicValueConfig(
        "T3CODE_CLERK_PUBLISHABLE_KEY",
        clerkPublishableKeyFallback,
        parseClerkPublishableKey,
      ),
    ),
    clientId: requirePublicValue(
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      makePublicValueConfig("T3CODE_CLERK_CLI_OAUTH_CLIENT_ID", clerkCliOAuthClientIdFallback),
    ),
  }).pipe(
    Config.mapEffect(({ clerkPublishableKey, clientId }) =>
      Effect.try({
        try: () => clerkFrontendApiUrlFromPublishableKey(clerkPublishableKey),
        catch: (cause) =>
          new Config.ConfigError(
            new ConfigProvider.SourceError({
              message:
                cause instanceof Error
                  ? cause.message
                  : "Failed to derive Clerk Frontend API URL from the publishable key.",
              cause,
            }),
          ),
      }).pipe(
        Effect.map(
          (clerkFrontendApiUrl) =>
            ({
              issuer: clerkFrontendApiUrl,
              tokenEndpoint: `${clerkFrontendApiUrl}/oauth/token`,
              deviceAuthorizationEndpoint: `${clerkFrontendApiUrl}/oauth/device_authorization`,
              clientId,
              loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
              redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
              scopes: CLOUD_CLI_OAUTH_SCOPES,
            }) satisfies CloudCliOAuthConfig,
        ),
      ),
    ),
  );
}

const { issuer, cliClientId: clientId, relayUrl: relayOrigin } = OFFICIAL_CONNECT;
export const desktopDeviceAuthority = Config.succeed({
  oauth: {
    issuer,
    clientId,
    tokenEndpoint: `${issuer}/oauth/token`,
    deviceAuthorizationEndpoint: `${issuer}/oauth/device_authorization`,
    loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
    redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
    scopes: CLOUD_CLI_OAUTH_SCOPES,
  } satisfies CloudCliOAuthConfig,
  authority: { issuer, clientId, relayOrigin } satisfies ConnectAuthority,
});

export const cloudCliOAuthConfig = makeCloudCliOAuthConfig();

/** The current Connect authority: where a CLI credential may be refreshed and sent. */
export const cloudCliAuthorityConfig = Config.all({
  oauth: cloudCliOAuthConfig,
  relayOrigin: relayUrlConfig,
}).pipe(
  Config.map(({ oauth, relayOrigin }) => ({
    oauth,
    authority: {
      issuer: oauth.issuer,
      clientId: oauth.clientId,
      relayOrigin,
    } satisfies ConnectAuthority,
  })),
);

type CloudPublicConfigStatus =
  | { readonly _tag: "configured" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "invalid"; readonly message: string };

/** Resolves Connect availability with the same rule as the configs above. */
export function resolveCloudPublicConfigStatus(
  env: Readonly<Record<string, string | undefined>>,
  fallback = {
    relayUrl: buildTimeRelayUrl,
    clerkPublishableKey: buildTimeClerkPublishableKey,
    clerkCliOAuthClientId: buildTimeClerkCliOAuthClientId,
  },
): CloudPublicConfigStatus {
  try {
    const values = [
      resolvePublicValue(env.T3CODE_RELAY_URL, fallback.relayUrl, parseRelayUrl, {
        parseOverride: parseRelayOverride,
        development: Boolean(env[DEV_SERVER_URL]?.trim()),
      }),
      resolvePublicValue(
        env.T3CODE_CLERK_PUBLISHABLE_KEY,
        fallback.clerkPublishableKey,
        parseClerkPublishableKey,
      ),
      resolvePublicValue(
        env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
        fallback.clerkCliOAuthClientId,
        (value) => value,
      ),
    ];
    return { _tag: values.includes(null) ? "disabled" : "configured" };
  } catch (cause) {
    return { _tag: "invalid", message: errorMessage(cause) };
  }
}

export const cloudPublicConfigStatus = resolveCloudPublicConfigStatus(process.env);

export const canUseDesktopDeviceAuth =
  cloudPublicConfigStatus._tag === "disabled" &&
  ![
    buildTimeRelayUrl,
    buildTimeClerkPublishableKey,
    buildTimeClerkCliOAuthClientId,
    process.env.T3CODE_RELAY_URL,
    process.env.T3CODE_CLERK_PUBLISHABLE_KEY,
    process.env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
  ].some((value) => value?.trim());

export const hasCloudPublicConfig = cloudPublicConfigStatus._tag === "configured";
