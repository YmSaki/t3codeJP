import { useAtomValue } from "@effect/atom-react";
import { selectPmWorkPlan } from "@t3tools/client-runtime/state/pmBoard";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useServerConfigs } from "~/state/entities";
import {
  PlannedMinutes,
  PmSaveWorkPlanInput,
  PmWorkPlanError,
  type PmWorkPlan,
  type PmWorkStage,
} from "@t3tools/contracts/pm";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { pmBoardEnvironment } from "~/state/pmBoard";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { PmWorkPlanReservations } from "./PmWorkPlanReservations";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

import { PmPlanReferences } from "./PmReferences";

const isPlanInput = Schema.is(PmSaveWorkPlanInput);
const isPlanError = Schema.is(PmWorkPlanError);
const isEstimate = Schema.is(Schema.NullOr(PlannedMinutes));
const stages = {
  unstarted: msg("Not started"),
  preparing: msg("Preparing"),
  implementing: msg("Implementing"),
  published: msg("PR open"),
  review: msg("In review"),
  fixing: msg("Revising"),
  merged: msg("Merged"),
  closed: msg("Closed without merge"),
} satisfies Record<PmWorkStage, string>;

type Target = { environmentId: EnvironmentId; pmThreadId: ThreadId };

export function PmWorkPlans({
  environmentId,
  pmThreadId,
  available,
}: Target & { available: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const estimates = capabilities?.pmWorklog === true;
  const [selection, select] = useState<{ planId: string; revision?: number } | null>(null);
  const [editing, edit] = useState<PmWorkPlan | null | undefined>(undefined);
  const canSave = useAtomValue(pmBoardEnvironment.saveWorkPlan.permissionAtom(environmentId));
  const plans = useEnvironmentQuery(
    available ? pmBoardEnvironment.workPlans({ environmentId, input: { pmThreadId } }) : null,
  );
  const input = selectPmWorkPlan(plans.data, selection);
  const detail = useEnvironmentQuery(
    input ? pmBoardEnvironment.workPlan({ environmentId, input }) : null,
  );
  const plan = detail.error ? null : detail.data;
  const latest = plans.data?.find((row) => row.planId === input?.planId);
  const loadError = (
    <p role="alert">
      {gt`Could not load work plans.`}{" "}
      <Button
        size="xs"
        variant="outline"
        onClick={plans.error ? plans.refresh : detail.refresh}
      >{gt`Retry`}</Button>
      {latest && input?.revision !== latest.revision ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => select({ planId: latest.planId })}
        >{gt`Latest`}</Button>
      ) : null}
    </p>
  );
  if (!available && editing === undefined) return null;
  return (
    <section
      hidden={!available}
      className={
        available
          ? "flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3 text-xs"
          : "hidden"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{gt`Work plans`}</h3>
        {canSave && editing === undefined ? (
          <Button size="xs" variant="outline" onClick={() => edit(null)}>{gt`New plan`}</Button>
        ) : null}
      </div>
      <p className="text-muted-foreground">{gt`Progress is recorded manually. Saving does not start work.`}</p>
      {editing !== undefined ? (
        <PlanEditor
          estimates={estimates}
          environmentId={environmentId}
          pmThreadId={pmThreadId}
          canSave={available && canSave}
          plan={editing}
          onConflict={plans.refresh}
          close={(saved) => {
            edit(undefined);
            if (saved) select({ planId: saved.planId });
          }}
        />
      ) : plans.error ? (
        loadError
      ) : (
        <>
          {plans.data?.length === 0 ? <p>{gt`No work plans yet.`}</p> : null}
          {plans.data?.map((row) => (
            <button
              type="button"
              key={row.planId}
              aria-pressed={row.planId === input?.planId}
              onClick={() => select({ planId: row.planId })}
              className="rounded-md border border-border px-2 py-1.5 text-left wrap-anywhere hover:bg-muted aria-pressed:border-primary/50 aria-pressed:bg-primary/5"
            >
              <span className="font-medium">{row.title}</span> · {gt`Work packages`} {row.total}
              <span className="mt-1 block text-muted-foreground">
                {row.counts.map(({ stage, count }) => m(stages[stage]) + " " + count).join(" · ")}
              </span>
            </button>
          ))}
          {detail.error ? loadError : null}
          {plan && latest ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  {gt`Revision`} {plan.revision} / {latest.revision}
                </span>
                {plan.revision > 1 ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => select({ planId: plan.planId, revision: plan.revision - 1 })}
                  >{gt`Previous`}</Button>
                ) : null}
                {plan.revision !== latest.revision ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => select({ planId: plan.planId })}
                  >{gt`Latest`}</Button>
                ) : canSave ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={plans.isPending || detail.isPending}
                    onClick={() => edit(plan)}
                  >{gt`Edit plan`}</Button>
                ) : null}
              </div>
              {plan.revision !== latest.revision ? (
                <strong>
                  {plan.title} · {plan.total}
                </strong>
              ) : null}
              {capabilities?.pmWorkReservations && plan.revision === latest.revision ? (
                <PmWorkPlanReservations
                  key={plan.planId}
                  environmentId={environmentId}
                  plan={plan}
                  canPrepare={available && capabilities.pmPrepareReservation === true}
                  onConflict={plans.refresh}
                />
              ) : null}
              {plan.packages.map((wp) => (
                <div key={wp.wpId} className="border-t border-border pt-2 wrap-anywhere">
                  <details>
                    <summary className="cursor-pointer">
                      {wp.path.length ? (
                        <span className="text-muted-foreground">{wp.path.join(" / ")} / </span>
                      ) : null}
                      <strong>{wp.key}</strong> {wp.title}
                      <span className="mt-1 block text-muted-foreground">
                        {[wp.withdrawn ? gt`Withdrawn` : m(stages[wp.stage]), wp.waiting]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </summary>
                    <div className="mt-2 grid gap-1 whitespace-pre-wrap">
                      <p>
                        {gt`Requirement`} · {wp.requirement}
                      </p>
                      {estimates ? (
                        <p>
                          {gt`Planned minutes`} · {wp.plannedMinutes ?? gt`Not estimated`}
                        </p>
                      ) : null}
                      <p>
                        {gt`Specification`} · {wp.specification}
                      </p>
                      {wp.dependencies.length ? (
                        <p>
                          {gt`Depends on`} · {wp.dependencies.join(", ")}
                        </p>
                      ) : null}
                    </div>
                  </details>
                  <PmPlanReferences values={wp.issues} />
                </div>
              ))}
            </>
          ) : null}
        </>
      )}
    </section>
  );
}

function PlanEditor({
  estimates,
  environmentId,
  pmThreadId,
  plan,
  close,
  onConflict,
  canSave,
}: Target & {
  estimates: boolean;
  canSave: boolean;
  onConflict: () => void;
  plan: PmWorkPlan | null;
  close: (saved?: PmWorkPlan) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(pmBoardEnvironment.saveWorkPlan, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState(() =>
    Array.from({ length: plan?.packages.length ?? 1 }, (_, i) => i),
  );
  const nextRow = useRef(rows.length);
  const attempt = useRef<{ body: string; id: CommandId } | null>(null);
  const submit = async (form: HTMLFormElement) => {
    if (busy || !canSave) return;
    const fields = new FormData(form);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    const list = (name: string, separator = ",") =>
      value(name)
        .split(separator)
        .map((item) => item.trim())
        .filter(Boolean);
    const minutes = (i: number) =>
      value("minutes" + i) === "" ? null : Number(value("minutes" + i));
    if (estimates && rows.some((i) => !isEstimate(minutes(i)))) {
      setError(gt`Enter a positive whole number of minutes or leave blank.`);
      return;
    }
    const draft = {
      pmThreadId,
      planId: plan?.planId ?? null,
      expectedRevision: plan?.revision ?? 0,
      title: value("title"),
      packages: rows.map((i) => ({
        wpId: plan?.packages[i]?.wpId ?? null,
        key: value("key" + i),
        title: value("title" + i),
        path: list("path" + i, "/"),
        requirement: value("requirement" + i),
        specification: value("specification" + i),
        dependencies: list("dependencies" + i),
        issues: list("issues" + i),
        stage: value("stage" + i),
        ...(estimates ? { plannedMinutes: minutes(i) } : {}),
        waiting: value("waiting" + i) || null,
        withdrawn: fields.has("withdrawn" + i),
      })),
    };
    const body = JSON.stringify(draft);
    if (attempt.current?.body !== body)
      attempt.current = { body, id: CommandId.make(randomUUID()) };
    const input: unknown = { ...draft, commandId: attempt.current.id };
    const invalid = gt`Check the required fields, package keys and stages.`;
    if (!isPlanInput(input)) {
      setError(invalid);
      return;
    }
    setBusy(true);
    const result = await save({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      close(result.value);
      return;
    }
    const cause = squashAtomCommandFailure(result);
    const reason = isPlanError(cause) ? cause.reason : null;
    if (reason === "conflict") onConflict();
    setError(
      reason === "conflict"
        ? gt`The plan changed. Cancel and reopen the latest revision.`
        : reason === "dependency"
          ? gt`Check for missing, withdrawn or circular dependencies.`
          : reason === "invalid"
            ? invalid
            : gt`Could not save the plan. Retry or check your access.`,
    );
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget);
      }}
    >
      <fieldset disabled={busy || !canSave} className="grid min-w-0 gap-2">
        <label>
          {gt`Plan name`}
          <Input name="title" required defaultValue={plan?.title} />
        </label>
        {rows.map((i) => {
          const wp = plan?.packages[i];
          return (
            <fieldset key={i} className="grid min-w-0 gap-2 rounded-md border border-border p-2">
              <label>
                {gt`Package key`}
                <Input
                  required
                  name={"key" + i}
                  pattern="[^,]+"
                  maxLength={128}
                  readOnly={!!wp}
                  defaultValue={wp?.key}
                />
              </label>
              <label>
                {gt`Title`}
                <Input required name={"title" + i} defaultValue={wp?.title} />
              </label>
              {estimates ? (
                <label>
                  {gt`Planned minutes`}
                  <Input
                    type="number"
                    min={1}
                    step={1}
                    name={"minutes" + i}
                    placeholder={gt`Not estimated`}
                    defaultValue={wp?.plannedMinutes ?? ""}
                  />
                </label>
              ) : null}
              <label>
                {gt`Group path`}
                <Input placeholder="A / B" name={"path" + i} defaultValue={wp?.path.join(" / ")} />
              </label>
              <label>
                {gt`Requirement`}
                <Input required name={"requirement" + i} defaultValue={wp?.requirement} />
              </label>
              <label>
                {gt`Specification`}
                <Input required name={"specification" + i} defaultValue={wp?.specification} />
              </label>
              <label>
                {gt`Depends on`}
                <Input
                  placeholder="1, 2"
                  name={"dependencies" + i}
                  defaultValue={wp?.dependencies.join(", ")}
                />
              </label>
              <label>
                {gt`Issues and pull requests`}
                <Input
                  placeholder={gt`Full URLs or plain references`}
                  name={"issues" + i}
                  defaultValue={wp?.issues.join(", ")}
                />
              </label>
              <label>
                {gt`Stage`}{" "}
                <select
                  name={"stage" + i}
                  defaultValue={wp?.stage ?? "unstarted"}
                  className="rounded border border-border bg-background p-1"
                >
                  {Object.entries(stages).map(([stage, label]) => (
                    <option key={stage} value={stage}>
                      {m(label)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {gt`Waiting for`}
                <Input name={"waiting" + i} defaultValue={wp?.waiting ?? ""} />
              </label>
              {wp ? (
                <label>
                  <input type="checkbox" name={"withdrawn" + i} defaultChecked={wp.withdrawn} />{" "}
                  {gt`Withdrawn`}
                </label>
              ) : rows.length > 1 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setRows(rows.filter((id) => id !== i))}
                >{gt`Remove`}</Button>
              ) : null}
            </fieldset>
          );
        })}
      </fieldset>
      <div className="sticky bottom-0 z-10 grid gap-2 border-t border-border bg-background py-2">
        {!canSave ? (
          <p role="status">{gt`Read-only`}</p>
        ) : error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !canSave || rows.length >= 256}
            onClick={() => setRows([...rows, nextRow.current++])}
          >{gt`Add work package`}</Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => close()}
          >{gt`Cancel`}</Button>
          <Button type="submit" size="xs" disabled={busy || !canSave}>{gt`Save`}</Button>
        </div>
      </div>
    </form>
  );
}
