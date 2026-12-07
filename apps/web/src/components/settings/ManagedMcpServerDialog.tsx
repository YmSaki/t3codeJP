import type { EnvironmentId, ManagedMcpServer } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { useState, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  draftFromManagedMcpServer,
  emptyManagedMcpServerDraft,
  managedMcpServerFromDraft,
  type ManagedMcpServerDraft,
} from "./ManagedMcpServerDialog.logic";
import { ProviderEnvironmentSection } from "./ProviderInstanceCard";

function Field(props: {
  readonly id: string;
  readonly label: ReactNode;
  readonly error?: string | undefined;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      {props.children}
      {props.error !== undefined ? (
        <p id={`${props.id}-error`} role="alert" className="text-xs text-destructive">
          {props.error}
        </p>
      ) : props.hint !== undefined ? (
        <p className="text-xs text-muted-foreground">{props.hint}</p>
      ) : null}
    </div>
  );
}

// Example syntax, the same in every language.
const HEADER_EXAMPLE = "Authorization: Bearer ${API_TOKEN}";

/** Mounted per open, so each open starts from a fresh draft. */
export function ManagedMcpServerDialog({
  onClose,
  environmentId,
  servers,
  existing,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly servers: ReadonlyArray<ManagedMcpServer>;
  readonly existing?: ManagedMcpServer;
}) {
  const messages = useMessages();
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<ManagedMcpServerDraft>(
    existing ? draftFromManagedMcpServer(existing) : emptyManagedMcpServerDraft,
  );
  const [submitted, setSubmitted] = useState(false);
  const result = managedMcpServerFromDraft(
    draft,
    {
      ...(existing === undefined ? {} : { existing }),
      takenIds: new Set(servers.map((server) => server.id)),
    },
    messages,
  );
  const issues = submitted && Result.isFailure(result) ? result.failure : {};
  const update = (patch: Partial<ManagedMcpServerDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    const saved = result.success;
    updateSettings({
      managedMcpServers: existing
        ? servers.map((server) => (server.id === existing.id ? saved : server))
        : [...servers, saved],
    });
    onClose();
  };
  const invalid = (error: string | undefined, id: string) => ({
    "aria-invalid": error !== undefined,
    "aria-describedby": error !== undefined ? `${id}-error` : undefined,
  });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt("Edit {name}", { name: existing.id }) : gt("Add an MCP server")}
          </DialogTitle>
          <DialogDescription>
            <T>
              T3 Code connects to the server on this environment and offers its tools to every
              provider.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="managed-mcp-server-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {existing === undefined ? (
              <Field id="managed-mcp-id" label={<T>Name</T>} error={issues.id}>
                <Input
                  id="managed-mcp-id"
                  placeholder="github"
                  value={draft.id}
                  onChange={(event) => update({ id: event.target.value })}
                  maxLength={24}
                  spellCheck={false}
                  autoFocus
                  {...invalid(issues.id, "managed-mcp-id")}
                />
              </Field>
            ) : null}
            <ToggleGroup
              aria-label={gt("Connection")}
              value={[draft.type]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "stdio" || value === "http") update({ type: value });
              }}
            >
              <Toggle value="stdio">
                <T>Command</T>
              </Toggle>
              <Toggle value="http">HTTP</Toggle>
            </ToggleGroup>
            {draft.type === "stdio" ? (
              <>
                <Field id="managed-mcp-command" label={<T>Command</T>} error={issues.command}>
                  <Input
                    id="managed-mcp-command"
                    placeholder="npx"
                    value={draft.command}
                    onChange={(event) => update({ command: event.target.value })}
                    spellCheck={false}
                    {...invalid(issues.command, "managed-mcp-command")}
                  />
                </Field>
                <Field
                  id="managed-mcp-args"
                  label={<T>Arguments</T>}
                  hint={<T>One argument per line.</T>}
                >
                  <Textarea
                    id="managed-mcp-args"
                    value={draft.args}
                    onChange={(event) => update({ args: event.target.value })}
                    spellCheck={false}
                    rows={3}
                  />
                </Field>
                <Field
                  id="managed-mcp-cwd"
                  label={<T>Working directory</T>}
                  hint={<T>Optional. A path on this environment.</T>}
                >
                  <Input
                    id="managed-mcp-cwd"
                    value={draft.cwd}
                    onChange={(event) => update({ cwd: event.target.value })}
                    spellCheck={false}
                  />
                </Field>
              </>
            ) : (
              <>
                <Field id="managed-mcp-url" label={<T>Address</T>} error={issues.url}>
                  <Input
                    id="managed-mcp-url"
                    placeholder="https://example.com/mcp"
                    value={draft.url}
                    onChange={(event) => update({ url: event.target.value })}
                    spellCheck={false}
                    {...invalid(issues.url, "managed-mcp-url")}
                  />
                </Field>
                <Field
                  id="managed-mcp-headers"
                  label={<T>Headers</T>}
                  error={issues.headers}
                  hint={
                    <T>
                      One per line, as Name: value. Write <Var>{"${NAME}"}</Var> to use a variable
                      below.
                    </T>
                  }
                >
                  <Textarea
                    id="managed-mcp-headers"
                    placeholder={HEADER_EXAMPLE}
                    value={draft.headers}
                    onChange={(event) => update({ headers: event.target.value })}
                    spellCheck={false}
                    rows={3}
                    {...invalid(issues.headers, "managed-mcp-headers")}
                  />
                </Field>
              </>
            )}
            <ProviderEnvironmentSection
              environment={draft.environment}
              onChange={(environment) => update({ environment })}
              environmentId={environmentId}
            />
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="managed-mcp-server-form"
            disabled={submitted && Result.isFailure(result)}
          >
            {existing ? gt("Save changes") : gt("Add server")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
