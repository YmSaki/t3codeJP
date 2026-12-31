import { graphemePrefix } from "@t3tools/shared/graphemes";
import { formatFixed } from "../../lib/formatBytes";
import { ResourceMonitorProviderHint } from "@t3tools/contracts/resourceTelemetry";
import { type ServerProcessDiagnosticsEntry } from "@t3tools/contracts/server";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const PROVIDER_SUFFIXES = ResourceMonitorProviderHint.literals.map((provider) => ` [${provider}]`);

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${formatFixed(milliseconds, 0)} ms`;
  const digits = value >= 10_000 ? 1 : 2;
  const seconds = Number((value / 1_000).toFixed(digits));
  return `${formatFixed(seconds, Number.isInteger(seconds) ? 0 : digits)} s`;
}

export function formatProcessName(command: string): string {
  const suffix = PROVIDER_SUFFIXES.find((label) => command.endsWith(label));
  return suffix ? command.slice(0, -suffix.length) : command;
}

export function formatProcessType(
  process: Pick<ServerProcessDiagnosticsEntry, "command" | "depth">,
  resolve: MessageResolver,
): string {
  if (process.depth > 0) return resolve(msg("Subprocess"));
  if (PROVIDER_SUFFIXES.some((suffix) => process.command.endsWith(suffix)))
    return resolve(msg({ context: "process type" })`Agent`);
  return resolve(msg({ context: "process type" })`Process`);
}

export function formatShortProcessName(command: string): string {
  const name = formatProcessName(command);
  return name.length <= 42 ? name : `${graphemePrefix(name, 39)}...`;
}
