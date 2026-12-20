# Product configuration

> For maintainers. Authoritative ownership and isolation rules for T3CodeJP product identity, release configuration, runtime settings, and secrets. See [Domain model](./domain-model.md#product-and-distribution-domain) for the conceptual model behind these categories.

## Sources of truth

> Each fact has one authoritative definition, one owner, and explicit resolution rules. This does not require one configuration file.

Derive platform-specific settings (GitHub Releases, Electron builders, Expo/EAS profiles) from the T3CodeJP product domain model rather than defining domain behavior from platform configs. Separate configuration into four ownership categories so public product metadata, release trust boundaries, runtime preferences, and credentials never mix:

1. **Product identity** — Public metadata identifying the product and isolating its local state.
2. **Release and deployment** — Distribution targets, update feeds, hosted endpoints, channels, and signing policy.
3. **Runtime configuration** — Client, environment, and project settings resolved at runtime.
4. **Secrets** — Credentials injected at CI or runtime boundaries.

## Resolution owner

[productConfig.ts](../../packages/shared/src/productConfig.ts) resolves the raw inputs into one validated `ProductConfig` per build or release: hosted Web, Connect, mobile release identity, and link policy. Web, Desktop, CLI, Mobile, and release workflows derive from that result and never re-validate it.

- T3CodeJP builds only its own distribution. `T3CODE_DISTRIBUTION` may be unset or `fork`; any other value, `upstream` included, fails the build.
- An unconfigured optional service is `disabled`, never an upstream default. Partial, malformed, or upstream-owned values fail the build, including a `T3CODE_MOBILE_UPDATES_ENABLED` other than unset, `0`, or `1`.
- Connect and hosted Web are independent. Only an operation that needs hosted Web requires it at its own boundary: a release that deploys hosted Web, the hosted Web deployment, and CLI sign-in.
- Every external-service hostname (hosted Web, relay, the Clerk host in the publishable key, the mobile Clerk domain, passkey RP domains, and relay DNS zones) follows one rule in `productConfig.ts`: a canonical DNS name of two or more labels outside upstream hosts, with each label at most 63 bytes and the name at most 253. IP addresses in any notation, single-label names, and trailing dots fail; private DNS names and IDN A-labels (`xn--`) pass. Origin settings are URL-normalized first, so Unicode names become A-labels. Bare hostname settings are trimmed, must be ASCII before they are lowercased (some non-ASCII characters lowercase to ASCII), and are never IDN-converted. The rule checks syntax only; it does not make a host trusted for credentials.
- Links separate generation from acceptance: `links.generate` is null without a hosted Web, and `links.accept` is the only place the upstream compatibility origins appear, so pasted upstream links still open. Provider-auth return targets use `links.authReturn`, which excludes them.
- An unbuilt source tree resolves the empty configuration: no hosted Web, no Connect, upstream links accepted only.
- Release preflights in [scripts/release](../../scripts/release) run before dependencies are installed, so they may import only `node:*` built-ins and relative files. [Workflow verification](./workflow-verification.md) runs them from each workflow's sparse checkout.

### Desktop opt-in

The desktop preference for official Connect defaults to off, including for older settings
files. A desktop without a configured Connect deployment may select the fixed public
authentication and relay pair in `productConfig.ts` after an explicit restart. The renderer
reads the preference through desktop IPC and the bundled server receives it in the private
bootstrap. A configured private deployment takes precedence. Only the desktop bootstrap session may start device authorization. The server uses
the CLI device flow with a separate credential bound to the official issuer, client
and relay. The embedded Clerk SDK stays disabled for this flow. No other product identity or hosted Web setting
changes. Build and runtime overrides still reject upstream destinations.

### Runtime overrides

The server also accepts `T3CODE_RELAY_URL`, `T3CODE_HOSTED_APP_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY`, and `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` at runtime ([publicConfig.ts](../../apps/server/src/cloud/publicConfig.ts)). The origins and the Clerk key cross the same isolation boundary as build-time values, so they reuse the shared checks and reject upstream hosts and upstream or malformed Clerk keys. The CLI client ID is opaque and is used only with the validated publishable key. `T3CODE_HOSTED_APP_URL` must be a fork-owned HTTPS origin, with one exception for local development: a bare `http:` origin whose normalized host is `localhost`, `127.0.0.1`, or `[::1]`, on any port. While `VITE_DEV_SERVER_URL` is set, which `vp run dev` always does, both runtime origins may instead name any host, IP address, or port, such as a tailnet or LAN machine (`parseDevelopmentOrigin`): `T3CODE_HOSTED_APP_URL` over HTTP or HTTPS, and `T3CODE_RELAY_URL` over HTTPS only, because CloudLink and every client refuse a relay that is not HTTPS. Upstream hosts, credentials, and paths still fail. Neither exception applies to build-time values. Released builds use `*.ts.net` names for Tailscale, the only names Tailscale issues certificates for.

An empty or whitespace-only override counts as unset, so the built-in value applies, and with neither the service is disabled. Any other value that fails the checks is a configuration error, never a fallback to the built-in value, and unrelated features keep working. Connect stays off: the server logs why at startup, and its CLI commands name the invalid setting. MCP approval through the Connect tunnel shows an error page instead of redirecting, while approval on the environment's own page still works. Paths with a built-in alternative that is not another hosted destination log a warning and use it: Codex sign-in returns to the caller instead of the invalid origin, and outside MCP clients get in-app thread links. The configs and the Connect availability check share one resolver in `publicConfig.ts`, so they cannot disagree.

## Product identity

- Shared product identity (product name, slug, desktop app ID, default home directory, URL schemes, and privacy policy URL) is owned by [productIdentity.ts](../../packages/shared/src/productIdentity.ts).
- Generated platform manifests and build outputs (Electron, Expo, installers) are derived artifacts, never a second source of truth. Verify parity with the source definition in build or unit tests.
- Never infer product identity, update targets, or isolation boundaries from UI display labels or Git repository names.

## Release and deployment

- Distribution targets, update channels, hosted Web/relay endpoints, and signing requirements must be defined and validated at the build or release workflow boundary.
- Production and public release paths must fail closed: if required signing credentials, notarization, or verification inputs are missing, stop the build or publish step rather than silently downgrading to unsigned artifacts.
- Unsigned or local development modes are permitted only when explicitly selected by mode or flag.

## Runtime configuration

- Ownership of client, environment, and project settings follows [Settings ownership](./overview.md#settings-ownership).
- Read environment variables, CLI flags, and config files once at the process startup or build boundary, validate them into typed values, and pass those values inward.
- Consumers inside core, services, or UI must not read raw environment variables or invent local fallback precedence.

## Secrets

- Inject signing keys, API tokens, and signed mirror URLs (including query-parameter credentials) strictly from CI or runtime environment boundaries.
- Never embed secrets in public product definitions, client bundles, diagnostic error messages, or failure logs.

## Fork isolation and resolution

- Keep T3CodeJP isolated from upstream T3 Code across data directories, app IDs, update feeds, and auth/connect endpoints except for the explicit desktop opt-in above.
- When required fork configuration is missing or unreachable, reject the boundary-crossing operation; never silently fall back to upstream endpoints or data locations.
- When an optional capability (such as Connect, hosted Web, or OTA updates) is intentionally unconfigured, represent and handle it as an explicitly disabled valid state.
- Absorb product differences at configuration resolution boundaries or adapters rather than spreading `isFork` checks through core logic or client components.
