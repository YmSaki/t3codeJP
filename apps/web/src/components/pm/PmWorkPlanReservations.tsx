import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  canReserveWorkPackage,
  type PmChangeReservation,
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

const isPlanError = Schema.is(PmWorkPlanError);

export function PmWorkPlanReservations({
  environmentId,
  plan,
  onConflict,
}: {
  environmentId: EnvironmentId;
  plan: PmWorkPlan;
  onConflict: () => void;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(reservations.data?.map((row) => [row.wpId, row]));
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
            <div
              key={wp.wpId}
              className="flex items-center justify-between gap-2 border-t border-border py-2"
            >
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
              {allowed ? (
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
