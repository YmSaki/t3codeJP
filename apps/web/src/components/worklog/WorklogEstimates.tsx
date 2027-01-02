import { useAtomValue } from "@effect/atom-react";
import { worklogComparisonRows, worklogRunIds } from "@t3tools/client-runtime/state/worklog";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { PmWorklogTarget } from "@t3tools/contracts/pm";
import type { WorklogCoreEntry } from "@t3tools/shared/worklogGrouping.core";
import { useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { worklogEnvironment } from "~/state/worklog";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly direct: boolean;
  readonly entries: ReadonlyArray<WorklogCoreEntry>;
  readonly timeZone: string;
}

export function WorklogEstimates(props: Props) {
  const gt = useGT();
  const config = useServerConfigs().get(props.environmentId);
  const runIds = worklogRunIds(props.entries);
  if (!runIds.length) return null;
  if (!props.direct || !config?.environment.capabilities.pmWorklog) {
    return <p className="text-xs text-muted-foreground">{gt`Estimate unavailable`}</p>;
  }
  return <Comparisons {...props} runIds={runIds} />;
}

function Comparisons({
  environmentId,
  entries,
  timeZone,
  runIds,
}: Props & { readonly runIds: RunId[] }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const canEdit = useAtomValue(worklogEnvironment.link.permissionAtom(environmentId));
  const save = useAtomCommand(worklogEnvironment.link);
  const [editing, setEditing] = useState<RunId | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const query = useEnvironmentQuery(
    worklogEnvironment.comparisons({
      environmentId,
      input: { environmentId, runIds, includeChoices: canEdit && editing !== null },
    }),
  );
  const snapshot = query.isSuccess ? query.data : null;
  const time = new Intl.DateTimeFormat(locale || "en", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  const choices = snapshot?.choices ?? [];
  const choiceLabel = (p: (typeof choices)[number]) =>
    `${p.pmTitle} · ${p.planTitle} · ${p.key} ${p.title}`;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const p of choices) {
    const label = choiceLabel(p);
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  async function update(
    runId: RunId,
    expectedVersion: number,
    wp: PmWorklogTarget | null,
    unlink: boolean,
  ) {
    setSaving(true);
    setFailed(false);
    const result = await save({
      environmentId,
      input: {
        environmentId,
        runId,
        expectedVersion,
        target: wp
          ? { pmThreadId: wp.pmThreadId, planId: wp.planId, wpId: wp.wpId, revision: wp.revision }
          : null,
        unlink,
      },
    });
    setSaving(false);
    if (result._tag === "Success") setEditing(null);
    else {
      setFailed(true);
      query.refresh();
    }
  }
  return (
    <section className="space-y-2 text-sm">
      <h3 className="text-xs font-medium text-muted-foreground">{gt`Work package`}</h3>
      {failed && (
        <p role="alert">{gt`Could not save the link. Check the latest plan and try again.`}</p>
      )}
      {runIds.map((runId) => {
        const run = snapshot?.runs.find((r) => r.runId === runId);
        const wp = run?.wp;
        const entry = entries.find((e) => e.runId === runId && e.source === "t3_run")!;
        return (
          <div key={runId} className="space-y-2 rounded-md border px-3 py-2">
            {runIds.length > 1 && (
              <div className="text-xs text-muted-foreground">
                {time.format(Date.parse(entry.startedAt))} · {entry.title} · {runId}
              </div>
            )}
            {!run ? (
              <p>{query.isPending ? gt`Loading…` : gt`Estimate unavailable`}</p>
            ) : wp ? (
              <>
                {wp === "ownerDeleted" ? (
                  <p>{gt`Linked to a deleted PM thread`}</p>
                ) : (
                  <>
                    <p className="font-medium break-words">
                      {wp.pmTitle} · {wp.planTitle} · {wp.key} {wp.title}
                    </p>
                    {worklogComparisonRows(wp, m).map((row) => (
                      <div key={row.label} className="flex justify-between gap-2 tabular-nums">
                        <span className="text-muted-foreground">{row.label}</span>
                        <span>{row.value}</span>
                      </div>
                    ))}
                  </>
                )}
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() =>
                      void update(runId, run.version, wp === "ownerDeleted" ? null : wp, true)
                    }
                  >{gt`Unlink run`}</Button>
                )}
              </>
            ) : (
              <>
                <p>{gt`No work package linked`}</p>
                {canEdit &&
                  (editing !== runId ? (
                    <Button
                      disabled={saving}
                      size="sm"
                      variant="outline"
                      onClick={() => setEditing(runId)}
                    >{gt`Link run`}</Button>
                  ) : (
                    <div className="space-y-1">
                      {choices.length ? (
                        <Select
                          value={null}
                          disabled={saving}
                          onValueChange={(value) => {
                            const selected = choices.find((p) => packageKey(p) === value);
                            if (selected) void update(runId, run.version, selected, false);
                          }}
                        >
                          <SelectTrigger className="w-full" size="sm">
                            <SelectValue placeholder={gt`Choose a work package`} />
                          </SelectTrigger>
                          <SelectPopup>
                            {choices.map((p) => (
                              <SelectItem key={packageKey(p)} value={packageKey(p)}>
                                {choiceLabel(p)}{" "}
                                {duplicates.has(choiceLabel(p))
                                  ? `(${p.pmThreadId} / ${p.planId})`
                                  : ""}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      ) : (
                        <p>{gt`No work packages available`}</p>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => setEditing(null)}
                      >{gt`Cancel`}</Button>
                    </div>
                  ))}
              </>
            )}
          </div>
        );
      })}
    </section>
  );
}

const packageKey = (p: PmWorklogTarget) =>
  JSON.stringify([p.pmThreadId, p.planId, p.wpId, p.revision]);
