import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  canReserveWorkPackage,
  type PmChangeReservation,
  type PmPrepareReservation,
  PmWorkPlanError,
  type PmWorkPlan,
} from "@t3tools/contracts/pm";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { pmBoardEnvironment } from "~/state/pmBoard";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useRightPanelStore } from "../../rightPanelStore";

const isPlanError = Schema.is(PmWorkPlanError);

export function PmWorkPlanReservations({
  environmentId,
  plan,
  onConflict,
  canPrepare,
}: {
  environmentId: EnvironmentId;
  plan: PmWorkPlan;
  onConflict: () => void;
  canPrepare: boolean;
}) {
  const gt = useGT();
  const { pmThreadId, planId, revision } = plan;
  const scope = { environmentId, pmThreadId, planId };
  const reservations = useEnvironmentQuery(
    pmBoardEnvironment.reservations({ environmentId, input: scope }),
  );
  const allowed = useAtomValue(pmBoardEnvironment.changeReservation.permissionAtom(environmentId));
  const change = useAtomCommand(pmBoardEnvironment.changeReservation, { reportFailure: false });
  const attempt = useRef<PmChangeReservation | null>(null);
  const mayPrepare = useAtomValue(
    pmBoardEnvironment.prepareReservation.permissionAtom(environmentId),
  );
  const prepare = useAtomCommand(pmBoardEnvironment.prepareReservation, { reportFailure: false });
  const pending = useRef<PmPrepareReservation | null>(null);
  const [draft, setDraft] = useState<{ parent: string; sha: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(reservations.data?.map((row) => [row.wpId, row]));
  const provision = async (wpId: string) => {
    const row = byId.get(wpId);
    const target = row?.target;
    const baseCommit = draft?.sha.trim().toLowerCase();
    if (
      !row ||
      !target ||
      target.preparation ||
      draft?.parent !== target.parentThreadId ||
      !baseCommit ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(baseCommit) ||
      !canPrepare ||
      !mayPrepare ||
      busy ||
      reservations.error ||
      reservations.isPending
    )
      return;
    const previous = pending.current;
    const input =
      previous &&
      previous.wpId === wpId &&
      previous.revision === revision &&
      previous.expectedVersion === row.version &&
      previous.baseCommit === baseCommit
        ? previous
        : {
            ...scope,
            wpId,
            projectId: target.projectId,
            revision,
            expectedVersion: row.version,
            baseCommit,
            commandId: CommandId.make(randomUUID()),
          };
    pending.current = input;
    setBusy(true);
    setError(null);
    const result = await prepare({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") return;
    reservations.refresh();
    const cause = squashAtomCommandFailure(result);
    if (isPlanError(cause) && cause.reason === "conflict") onConflict();
    setError(gt`Preparation not confirmed. Check the reservation before continuing.`);
  };
  const submit = async (wpId: string) => {
    if (!allowed || busy || !reservations.data || reservations.error || reservations.isPending)
      return;
    const current = byId.get(wpId);
    const expectedVersion = current?.version ?? 0;
    const prev = attempt.current;
    const input: PmChangeReservation =
      prev &&
      prev.wpId === wpId &&
      prev.expectedVersion === expectedVersion &&
      prev.revision === revision
        ? prev
        : {
            ...scope,
            revision,
            wpId,
            expectedVersion,
            commandId: CommandId.make(randomUUID()),
            action: current?.target ? "release" : "reserve",
          };
    attempt.current = input;
    setError(null);
    setBusy(true);
    const result = await change({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") return;
    const cause = squashAtomCommandFailure(result);
    reservations.refresh();
    if (isPlanError(cause) && cause.reason === "conflict") onConflict();
    setError(
      isPlanError(cause) && cause.reason === "invalid"
        ? gt`Cannot change this reservation. Check whether work has already started.`
        : gt`Reservation not confirmed. Check the latest plan and retry.`,
    );
  };
  return (
    <details className="rounded-md border border-border p-2">
      <summary className="cursor-pointer font-medium">
        {gt`Work package reservations`}
        {reservations.data && !reservations.error
          ? " · " + reservations.data.filter((row) => row.target).length
          : null}
      </summary>
      <p className="my-2 text-muted-foreground">{gt`Reserve a parent thread ID and a branch for a new worktree. This does not start work or create files.`}</p>
      {reservations.error ? (
        <p role="alert">
          {gt`Could not load reservations.`}{" "}
          <Button size="xs" variant="outline" onClick={reservations.refresh}>{gt`Retry`}</Button>
        </p>
      ) : reservations.data ? (
        plan.packages.map((wp) => {
          const target = byId.get(wp.wpId)?.target;
          if (!target && !canReserveWorkPackage(wp)) return null;
          return (
            <div key={wp.wpId} className="grid min-w-0 gap-2 border-t border-border py-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 wrap-anywhere">
                  <strong>{wp.key}</strong> {wp.title}
                  {target ? (
                    <div className="mt-1 grid gap-1 text-muted-foreground">
                      <span>
                        {gt`Reserved parent`} · {target.parentThreadId}
                      </span>
                      <code>{target.branch}</code>
                    </div>
                  ) : null}
                </div>
                {allowed && !target?.preparation ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || reservations.isPending}
                    onClick={() => void submit(wp.wpId)}
                  >
                    {target ? gt`Release reservation` : gt`Reserve`}
                  </Button>
                ) : null}
              </div>
              {target?.preparation ? (
                <div className="grid min-w-0 gap-1 wrap-anywhere">
                  <code>{target.preparation.baseCommit}</code>
                  {target.preparation.worktreePath ? (
                    <>
                      <span>{target.preparation.worktreePath}</span>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          useRightPanelStore
                            .getState()
                            .openThread(
                              { environmentId, threadId: pmThreadId },
                              target.parentThreadId,
                            )
                        }
                      >{gt`Open implementation thread`}</Button>
                    </>
                  ) : (
                    <span role="status">{gt`Preparation unconfirmed. This reservation is locked.`}</span>
                  )}
                </div>
              ) : target && mayPrepare && canPrepare && canReserveWorkPackage(wp) ? (
                <div className="grid min-w-0 gap-1.5">
                  <label className="grid gap-1">
                    {gt`Full local commit SHA`}
                    <Input
                      value={draft?.parent === target.parentThreadId ? draft.sha : ""}
                      disabled={busy}
                      onChange={(event) =>
                        setDraft({ parent: target.parentThreadId, sha: event.target.value })
                      }
                    />
                  </label>
                  <span className="text-muted-foreground">{gt`Creates a new branch, worktree and empty thread. No setup or agent will run. Once accepted, the reservation cannot be released.`}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={
                      busy ||
                      reservations.isPending ||
                      draft?.parent !== target.parentThreadId ||
                      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(draft.sha.trim())
                    }
                    onClick={() => void provision(wp.wpId)}
                  >{gt`Create worktree and thread`}</Button>
                </div>
              ) : null}
            </div>
          );
        })
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </details>
  );
}
