import {
  ManagedMcpServerId,
  type ManagedMcpServer,
  type ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

const isManagedMcpServerId = Schema.is(ManagedMcpServerId);

export interface ManagedMcpServerDraft {
  readonly id: string;
  readonly type: "stdio" | "http";
  readonly command: string;
  /** One argument per line, so arguments keep their spaces. */
  readonly args: string;
  readonly cwd: string;
  readonly url: string;
  /** One `Name: value` header per line. */
  readonly headers: string;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
}

export interface ManagedMcpServerDraftIssues {
  readonly id?: string;
  readonly command?: string;
  readonly url?: string;
  readonly headers?: string;
}

export const emptyManagedMcpServerDraft: ManagedMcpServerDraft = {
  id: "",
  type: "stdio",
  command: "",
  args: "",
  cwd: "",
  url: "",
  headers: "",
  environment: [],
};

export function draftFromManagedMcpServer(server: ManagedMcpServer): ManagedMcpServerDraft {
  const { transport } = server;
  return {
    ...emptyManagedMcpServerDraft,
    id: server.id,
    type: transport.type,
    environment: server.environment,
    ...(transport.type === "stdio"
      ? { command: transport.command, args: transport.args.join("\n"), cwd: transport.cwd ?? "" }
      : {
          url: transport.url,
          headers: Object.entries(transport.headers)
            .map(([name, value]) => `${name}: ${value}`)
            .join("\n"),
        }),
  };
}

const parseHeaders = (text: string): Record<string, string> | undefined => {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const separator = line.indexOf(":");
    const name = separator === -1 ? "" : line.slice(0, separator).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return undefined;
    headers[name] = line.slice(separator + 1).trim();
  }
  return headers;
};

const isHttpUrl = (value: string) => {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

/** The server to save, or what to fix. Editing keeps the id, the switch and the import source. */
export function managedMcpServerFromDraft(
  draft: ManagedMcpServerDraft,
  target: { readonly existing?: ManagedMcpServer; readonly takenIds: ReadonlySet<string> },
  messages: MessageResolver = m,
): Result.Result<ManagedMcpServer, ManagedMcpServerDraftIssues> {
  const issues: { -readonly [Key in keyof ManagedMcpServerDraftIssues]?: string } = {};
  const id = target.existing?.id ?? draft.id.trim();
  if (target.existing === undefined) {
    if (!isManagedMcpServerId(id)) {
      issues.id = messages(
        msg(
          "Use up to 24 letters, digits, - or _, starting with a letter. Its tools are listed under this name.",
        ),
      );
    } else if (target.takenIds.has(id)) {
      issues.id = messages(msg("Another server already uses this name."));
    }
  }
  const command = draft.command.trim();
  const url = draft.url.trim();
  const headers = parseHeaders(draft.headers);
  if (draft.type === "stdio" && command === "") {
    issues.command = messages(msg("Enter the command that starts the server."));
  }
  if (draft.type === "http") {
    if (!isHttpUrl(url)) issues.url = messages(msg("Enter an http:// or https:// address."));
    if (headers === undefined) {
      issues.headers = messages(msg("Write one header per line, as Name: value."));
    }
  }
  if (Object.keys(issues).length > 0) return Result.fail(issues);
  const cwd = draft.cwd.trim();
  return Result.succeed({
    id,
    enabled: target.existing?.enabled ?? true,
    transport:
      draft.type === "stdio"
        ? {
            type: "stdio",
            command,
            args: draft.args.split(/\r?\n/).filter((arg) => arg.trim() !== ""),
            ...(cwd === "" ? {} : { cwd }),
          }
        : { type: "http", url, headers: headers ?? {} },
    environment: draft.environment.filter((variable) => variable.name.trim() !== ""),
    ...(target.existing?.source === undefined ? {} : { source: target.existing.source }),
  });
}

/** What the row shows of where a server runs. */
export function describeManagedMcpTransport(server: ManagedMcpServer): string {
  const { transport } = server;
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].join(" ")
    : transport.url;
}
