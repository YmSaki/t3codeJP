# Product usage data

Product usage telemetry is off by default. With the default Settings scope, changing the telemetry
toggle updates the saved preference on every connected environment where settings have loaded and
you have permission to edit them. To opt in, turn on **Share usage telemetry** under
**Settings > General > Telemetry**. The server uses this setting unless `T3CODE_TELEMETRY_ENABLED`
overrides it. Set the variable to `true` to opt in or `false` to opt out before starting the server.
Set `DO_NOT_TRACK=1` before launch to block both product events and relay tracing, even with
an explicit opt-in. A managed policy that disables telemetry also takes precedence. On CI
runners, a saved preference alone cannot enable sharing. Only an explicit
`T3CODE_TELEMETRY_ENABLED=true` can opt in there.
When one of these, or the missing configuration below, means an environment sends differently from
the saved preference, the telemetry setting says so for that environment.

Before opting in, review each environment's destination host and the administrator's description
of who operates it, how long data is kept and who else receives it. If any selected server omits
the host or any of these details, including older servers, you cannot turn sharing on for the
group. Select an individual environment to change just its preference or to turn sharing off
when the group switch is disabled. Missing details do not cancel an existing preference or
override the server's startup configuration.

Before starting the server, set both `T3CODE_POSTHOG_KEY` and `T3CODE_POSTHOG_HOST`.
If either is unset or contains only whitespace, the server sends no product usage events,
even with the Settings toggle on or `T3CODE_TELEMETRY_ENABLED=true`.

To allow opt-in from Settings, administrators must also set the following variables before
starting the server. Update them whenever the destination or its policies change.

| Variable                     | What to disclose                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `T3CODE_TELEMETRY_OPERATOR`  | The person or organization that operates the destination and how to contact them |
| `T3CODE_TELEMETRY_RETENTION` | How long events are kept and when they are deleted                               |
| `T3CODE_TELEMETRY_TRANSFERS` | Which third parties receive events and why, or “None” if there are no transfers  |

Use one line of public text per value, up to 512 characters. All connected clients can read
these values. Keep credentials, private URLs and other secrets out of them.

When enabled and configured, the server sends product usage events to the endpoint set by
`T3CODE_POSTHOG_HOST`, associated with a hashed random identifier for the installation. To count how
many installations one person uses, the server also sends a hashed identifier for your T3 Connect
account when you are signed in to one, plus a random identifier for each device that connects. The
server creates the installation identifier and records these identifiers only while telemetry is on. Events include the provider, model, reasoning effort, permission mode, turn and request
results, duration, release channel, and token counts when available. Child-agent token counts are
reported separately from the main agent's. Model names are sent only when they appear in a provider's
public model list. Failed pull request tools can report a category such as a rate limit or
missing credentials. These categories contain no messages or repository names.

Product events do not include prompts, responses, file contents, authentication tokens, conversation IDs,
raw provider events, child-agent output, or identifiers from your provider accounts.
Agent feedback is disabled, including when you opt in to usage telemetry.

## Relay connection diagnostics

Relay connection tracing is also off by default. When enabled, the configured relay diagnostics receiver
gets connection timings and error types. The exporter removes request hosts, ports, full URLs,
query strings, log events, error messages and stack frames. It excludes custom OpenTelemetry
resource attributes configured for your own collector.

Relay tracing on the server and in the desktop app requires `T3CODE_TELEMETRY_ENABLED=true` before
startup, in addition to a configured exporter. The server can get that configuration from its build
or environment. The desktop client needs it in its build. Set `T3CODE_TELEMETRY_ENABLED=false` to
turn off relay tracing and server product events. Relay tracing also stays off when the OpenTelemetry
SDK is disabled. If both SDK flags are set, `T3CODE_OTEL_SDK_DISABLED` takes precedence over
`OTEL_SDK_DISABLED`, including when the T3 Code flag is set to `false`.

An administrator can block server product events and server and desktop relay tracing even when
`T3CODE_TELEMETRY_ENABLED=true` by setting `telemetry` to `false` in a
[managed policy](./managed-policy.md#other-capabilities).

On macOS and Linux, export `T3CODE_TELEMETRY_ENABLED` in your shell profile (for example `~/.zshrc`)
and restart the desktop app. On Windows, set it as a user environment variable and restart the app.
The built-in server waits for shell discovery to finish. It only sends diagnostics recorded after
permission is confirmed and drops queued diagnostics if permission is withdrawn.
A fallback shell cannot grant permission while the app is still looking for your login shell.
If the Windows profile cannot be read at WSL startup, that WSL server keeps sharing off.
Restart the backend after fixing the profile to apply its settings.

In a browser, including one opened by the `t3` CLI, relay tracing requires a build with tracing
configured. Only operations with an environment ID can be traced, while that environment is
actively connected and settings received on the current connection enable **Share usage telemetry**,
and the server confirms that relay tracing is allowed. Older servers that omit this confirmation
leave browser tracing off. Turning it on for one environment never traces another
environment. Disconnected or reconnecting environments and connections awaiting
live settings stay untraced, even if cached or previous settings were on. Operations without an
environment ID, such as listing linked environments, are never traced, even if every connected
environment consents. To stop browser traces for an environment, turn off its telemetry toggle
or set `T3CODE_TELEMETRY_ENABLED=false` on its server before startup.

## Mobile app diagnostics

Mobile crash and startup reporting is off by default, even when the app has a T3 Connect relay
configured. To send reports, turn on **Send crash reports** in **Settings > About T3 Code >
Diagnostics**. The app checks the saved setting before sending anything and discards
reports left from earlier launches. If reporting was already on, Android may send reports
recorded during the current launch, including startup timings measured before the setting
was loaded. When you turn reporting on for the first time or turn it back on, Android
excludes reports recorded before you did so. If discarding fails, sending stays off for that
launch.

Crash and error reports include the error message, stack trace, app version, device model, and OS
version. The app also reports startup timings, and every report carries a random ID for the install.
Reports go through the T3 Connect relay to Axiom. They do not include your threads, prompts, or
connection details, but an error message can quote a value the app was handling.

To stop sending them, turn **Send crash reports** off again.

Mobile relay connection tracing stays off even in builds with tracing configured. The current app
has no user-facing opt-in. **Send crash reports** applies only to crash, error, and startup reports.

## Agent activity for mobile notifications

When **Publish agent activity** is enabled on a host, it sends workspace and thread titles, model
names, activity status, and environment and thread identifiers to the T3 Connect relay for
[mobile notifications and live activities](./mobile-notifications.md). This is separate from
product events and relay diagnostics. The telemetry opt-out does not disable it.

To stop publishing, turn off **Publish agent activity** under **Settings > Sharing & access** on
the host. Turning off notifications on a phone controls that phone's alerts, not the host's
publishing setting.

## Export diagnostics to your own receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings > Maintenance > Diagnostics**, select an environment, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart that environment's server. The receiver must be reachable from the server's machine.
Use the receiver's final URL. T3 Code JP blocks OTLP requests to `t3.codes` and its subdomains
and does not follow redirects. A blocked endpoint disables that signal's export even if another
endpoint is saved.

**Test** sends an empty export from the server to check an endpoint before or after you save it;
saved endpoints are checked when the section opens. Checks send authentication headers only to
the signal's currently running endpoint and do not follow redirects. To check a new endpoint
that requires authentication, save it and restart the server first.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` environment variables override the saved
settings. An overridden signal shows **Set by environment** and names the variable that set it, and its
**Test** checks the running endpoint instead of the field. For endpoints saved here or set with `T3CODE_OTLP_*_URL`, set `T3CODE_OTLP_HEADERS` for
receivers that need authentication and `T3CODE_OTLP_PROTOCOL=http/protobuf` for receivers that do
not accept JSON. An endpoint set with `OTEL_EXPORTER_OTLP_*` takes its headers and protocol from
`OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_PROTOCOL` instead.
