import {
  SessionMonitorObservationKind,
  type SessionMonitorFinding,
  type SessionMonitorRef,
  type SessionMonitorTarget,
} from "@t3tools/contracts/sessionMonitor";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { SessionMonitorClassificationResult } from "@t3tools/provider-core/server/textGeneration";
import type { SessionMonitorRecord as ClassifierRecord } from "@t3tools/provider-core/server/textGenerationPrompts";

/** A classified session record plus the state the server can observe for it now. */
export interface SessionMonitorObservation {
  readonly ref: SessionMonitorRef;
  readonly at: string;
  readonly kind: SessionMonitorObservationKind;
  readonly targets: ReadonlyArray<SessionMonitorTarget>;
  readonly headSha: string | null;
  /** When the work the record started finished; null while it runs or when it cannot be seen. */
  readonly settledAt: string | null;
  /** False when the server cannot see this work's progress, such as a task in another environment. */
  readonly observable: boolean;
}

export type StoredObservation = Omit<SessionMonitorObservation, "settledAt" | "observable">;

export interface SessionMonitorEvaluation {
  readonly findings: ReadonlyArray<SessionMonitorFinding>;
  readonly opened: ReadonlyArray<SessionMonitorFinding>;
  readonly resolved: ReadonlyArray<SessionMonitorFinding>;
}

type Candidate = Omit<SessionMonitorFinding, "status" | "openedAt" | "resolvedAt" | "resolution">;

const sessionMonitorRefKey = (ref: SessionMonitorRef): string => {
  switch (ref.type) {
    case "message":
      return `message:${ref.messageId}`;
    case "turn_item":
      return `turn_item:${ref.turnItemId}`;
    case "subagent":
      return `subagent:${ref.subagentId}`;
  }
};

const targetKey = (target: SessionMonitorTarget) =>
  `${target.type}:${target.repository?.toLowerCase() ?? "*"}#${target.number}`;

/** A target without a repository named only its number, so it matches that number anywhere. */
const sameTarget = (left: SessionMonitorTarget, right: SessionMonitorTarget) =>
  left.type === right.type &&
  left.number === right.number &&
  (left.repository === null ||
    right.repository === null ||
    left.repository.toLowerCase() === right.repository.toLowerCase());

const sharedTargets = (left: StoredObservation, right: StoredObservation) =>
  left.targets.filter((target) => right.targets.some((other) => sameTarget(target, other)));

const before = (left: string, right: string) => Date.parse(left) < Date.parse(right);

function sameHead(left: string, right: string) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/** A review launched after a concern, on the head the concern named, before anything cleared it. */
function reviewAtConcernHead(
  observations: ReadonlyArray<SessionMonitorObservation>,
  headOf: (target: SessionMonitorTarget) => string | null,
): ReadonlyArray<Candidate> {
  const candidates: Array<Candidate> = [];
  for (const concern of observations) {
    if (concern.kind !== "concern") continue;
    const clearedAt = (shared: ReadonlyArray<SessionMonitorTarget>) =>
      observations.find(
        (other) =>
          other.kind === "concern_cleared" &&
          before(concern.at, other.at) &&
          other.targets.some((target) => shared.some((candidate) => sameTarget(target, candidate))),
      )?.at;
    const review = observations.find((other) => {
      if (other.kind !== "review_launch" || !before(concern.at, other.at)) return false;
      const shared = sharedTargets(concern, other);
      const cleared = clearedAt(shared);
      return (
        shared.length > 0 &&
        (cleared === undefined || before(other.at, cleared)) &&
        (concern.headSha === null ||
          other.headSha === null ||
          sameHead(other.headSha, concern.headSha))
      );
    });
    if (review === undefined) continue;
    const shared = sharedTargets(concern, review);
    if (clearedAt(shared) !== undefined) continue;
    const target = shared.find((candidate) => candidate.type === "pull_request") ?? shared[0]!;
    const headSha = concern.headSha ?? review.headSha;
    const current = target.type === "pull_request" ? headOf(target) : null;
    if (
      current !== null &&
      ((headSha !== null && !sameHead(current, headSha)) ||
        (review.headSha !== null && !sameHead(current, review.headSha)))
    )
      continue;
    candidates.push({
      // Concerns restated in several records on one head are one finding.
      key: `review_at_concern_head:${targetKey(target)}:${headSha ?? sessionMonitorRefKey(concern.ref)}`,
      kind: "review_at_concern_head",
      verification:
        concern.headSha !== null &&
        ((current !== null && sameHead(current, concern.headSha)) || review.headSha !== null) &&
        review.observable
          ? "verified"
          : "unverified",
      target,
      headSha,
      basis: concern.ref,
      action: review.ref,
    });
  }
  // Match more specific heads first so a short prefix cannot combine distinct full SHAs.
  return candidates.sort((a, b) => (b.headSha?.length ?? 0) - (a.headSha?.length ?? 0));
}

/** Work launched on a target while a check on that target, started earlier, is still running. */
function workBeforeCheck(
  observations: ReadonlyArray<SessionMonitorObservation>,
  completed: Set<string>,
): ReadonlyArray<Candidate> {
  const candidates: Array<Candidate> = [];
  for (const work of observations) {
    if (work.kind !== "work_launch") continue;
    const checks = observations.filter(
      (other) =>
        other.kind === "check" &&
        (other.settledAt === null || before(work.at, other.settledAt)) &&
        before(other.at, work.at) &&
        sharedTargets(other, work).length > 0,
    );
    const check = checks.find((item) => item.settledAt === null) ?? checks[0];
    if (check === undefined) continue;
    const target = sharedTargets(check, work)[0]!;
    const key = `work_before_check:${targetKey(target)}:${sessionMonitorRefKey(work.ref)}`;
    if (check.settledAt !== null) completed.add(key);
    candidates.push({
      key,
      kind: "work_before_check",
      verification: check.observable && work.observable ? "verified" : "unverified",
      target,
      headSha: null,
      basis: check.ref,
      action: work.ref,
    });
  }
  return candidates;
}

function resolutionOf(
  finding: SessionMonitorFinding,
  observations: ReadonlyArray<SessionMonitorObservation>,
): NonNullable<SessionMonitorFinding["resolution"]> {
  if (finding.kind === "work_before_check") return "check_completed";
  const basisKey = sessionMonitorRefKey(finding.basis);
  const concern = observations.find((other) => sessionMonitorRefKey(other.ref) === basisKey);
  const cleared =
    concern !== undefined &&
    observations.some(
      (other) =>
        other.kind === "concern_cleared" &&
        before(concern.at, other.at) &&
        sharedTargets(concern, other).length > 0,
    );
  return cleared ? "concern_cleared" : "head_moved";
}

/**
 * Findings are keyed by the evidence they go against, so repeated actions on the same evidence
 * never notify twice. A resolved finding stays resolved.
 */
export function evaluateSessionMonitor(input: {
  readonly observations: ReadonlyArray<SessionMonitorObservation>;
  /** A pull request's current head, or null when the server could not read it. */
  readonly headOf: (target: SessionMonitorTarget) => string | null;
  readonly previous: ReadonlyArray<SessionMonitorFinding>;
  readonly now: string;
}): SessionMonitorEvaluation {
  const completed = new Set<string>();
  const active = new Map<string, Candidate>();
  for (const candidate of [
    ...reviewAtConcernHead(input.observations, input.headOf),
    ...workBeforeCheck(input.observations, completed),
  ]) {
    const sha = candidate.headSha;
    if (candidate.kind === "review_at_concern_head" && sha !== null) {
      const matches = (other: Candidate) =>
        other.kind === candidate.kind &&
        targetKey(other.target) === targetKey(candidate.target) &&
        other.headSha !== null &&
        sameHead(other.headSha, sha);
      if (Array.from(active.values()).some(matches)) continue;
      // Delivery is recorded by key. Keep it even when only the other spelling survives.
      const previous = input.previous.find(matches);
      if (previous && !active.has(previous.key)) {
        // A retained abbreviation can match a new head after the finding was pinned to another.
        if (
          previous.headSha &&
          previous.headSha.length > sha.length &&
          candidate.target.type === "pull_request"
        ) {
          const current = input.headOf(candidate.target);
          if (current !== null && !sameHead(previous.headSha, current)) continue;
        }
        active.set(previous.key, { ...candidate, key: previous.key });
        continue;
      }
    }
    if (!active.has(candidate.key)) active.set(candidate.key, candidate);
  }
  const opened: Array<SessionMonitorFinding> = [];
  const resolved: Array<SessionMonitorFinding> = [];
  const findings = input.previous.map((finding) => {
    const candidate = active.get(finding.key);
    if (finding.status !== "open" || (candidate && !completed.has(finding.key))) {
      const sha = candidate?.headSha;
      return sha && finding.headSha && sha.length > finding.headSha.length
        ? { ...finding, headSha: sha }
        : finding;
    }
    const next: SessionMonitorFinding = {
      ...finding,
      status: "resolved",
      resolvedAt: input.now,
      resolution: resolutionOf(finding, input.observations),
    };
    resolved.push(next);
    return next;
  });
  const known = new Set(input.previous.map((finding) => finding.key));
  for (const candidate of active.values()) {
    if (known.has(candidate.key)) continue;
    const done = completed.has(candidate.key);
    const finding: SessionMonitorFinding = {
      ...candidate,
      status: done ? "resolved" : "open",
      openedAt: input.now,
      resolvedAt: done ? input.now : null,
      resolution: done ? "check_completed" : null,
    };
    (done ? resolved : opened).push(finding);
    findings.push(finding);
  }
  return { findings, opened, resolved };
}

/** The newest `keep` observations, plus any an open finding rests on so it is not resolved early. */
export function keptObservations(
  observations: ReadonlyArray<StoredObservation>,
  findings: ReadonlyArray<SessionMonitorFinding>,
  keep: number,
): ReadonlyArray<StoredObservation> {
  const evidence = new Set(
    findings.flatMap((finding) =>
      finding.status === "open"
        ? [sessionMonitorRefKey(finding.basis), sessionMonitorRefKey(finding.action)]
        : [],
    ),
  );
  const cut = Math.max(0, observations.length - keep);
  return observations.filter(
    (observation, index) => index >= cut || evidence.has(sessionMonitorRefKey(observation.ref)),
  );
}

/** Pull requests whose head a review finding depends on, so the shell reads only those. */
export function headTargets(
  observations: ReadonlyArray<StoredObservation>,
  findings: ReadonlyArray<SessionMonitorFinding>,
): ReadonlyArray<SessionMonitorTarget> {
  const targets = new Map<string, SessionMonitorTarget>();
  for (const finding of findings) {
    if (finding.status === "open" && finding.target.type === "pull_request") {
      targets.set(targetKey(finding.target), finding.target);
    }
  }
  for (const concern of observations) {
    if (concern.kind !== "concern") continue;
    const reviewed = observations.some(
      (other) =>
        other.kind === "review_launch" &&
        before(concern.at, other.at) &&
        sharedTargets(concern, other).length > 0,
    );
    if (!reviewed) continue;
    for (const target of concern.targets) {
      if (target.type === "pull_request") targets.set(targetKey(target), target);
    }
  }
  return [...targets.values()];
}

export { sameTarget as sessionMonitorSameTarget };

export interface SessionMonitorSourceRecord extends ClassifierRecord {
  readonly ref: SessionMonitorRef;
  readonly at: string;
}

type MonitoredRecords = Pick<
  OrchestrationV2ThreadProjection,
  "messages" | "turnItems" | "subagents"
>;

const iso = (value: DateTime.Utc) => DateTime.formatIso(value);
const FORGE_COMMAND = /(^|[\s;&|(])(gh|glab)\s/;
const SETTLED_SUBAGENT = new Set(["completed", "failed", "cancelled", "interrupted"]);
const SETTLED_TURN_ITEM = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** Every record the monitor can classify, oldest first. Its own notices are left out. */
export function sessionMonitorSourceRecords(
  projection: MonitoredRecords,
): ReadonlyArray<SessionMonitorSourceRecord> {
  const records: Array<SessionMonitorSourceRecord> = [];
  for (const message of projection.messages) {
    if (message.streaming || message.role === "system" || message.text.trim() === "") continue;
    if (message.notification?.source.kind === "session_monitor") continue;
    records.push({
      id: `message:${message.id}`,
      ref: { type: "message", messageId: message.id },
      at: iso(message.createdAt),
      source:
        message.notification !== undefined || message.delegatedCompletion !== undefined
          ? "report"
          : message.role,
      text: message.text,
    });
  }
  for (const task of projection.subagents) {
    const ref: SessionMonitorRef = {
      type: "subagent",
      subagentId: task.id,
      childThreadId: task.remoteChild?.threadId ?? task.childThreadId,
    };
    records.push({
      id: `subagent:${task.id}`,
      ref,
      at: iso(task.startedAt ?? task.updatedAt),
      source: "task",
      text: [task.title, task.prompt].filter((part) => part !== null && part !== "").join("\n"),
    });
    if (task.result !== null && task.result.trim() !== "" && SETTLED_SUBAGENT.has(task.status)) {
      records.push({
        id: `subagent-result:${task.id}`,
        ref,
        at: iso(task.completedAt ?? task.updatedAt),
        source: "report",
        text: task.result,
      });
    }
  }
  for (const item of projection.turnItems) {
    if (item.type === "dynamic_tool" && item.toolName !== null) {
      records.push({
        id: `turn_item:${item.id}`,
        ref: { type: "turn_item", turnItemId: item.id },
        at: iso(item.startedAt ?? item.updatedAt),
        source: "tool",
        text: `${item.toolName} ${JSON.stringify(item.input ?? null)}`,
      });
    } else if (item.type === "command_execution" && FORGE_COMMAND.test(item.input)) {
      records.push({
        id: `turn_item:${item.id}`,
        ref: { type: "turn_item", turnItemId: item.id },
        at: iso(item.startedAt ?? item.updatedAt),
        source: "command",
        text: item.input,
      });
    }
  }
  return records.toSorted((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** Which records the monitor has classified: all up to a time, then a short list of ids. */
export interface ClassificationCursor {
  readonly classifiedThrough: string | null;
  readonly classifiedRecords: ReadonlyArray<{ readonly id: string; readonly at: string }>;
}

/**
 * Records still to classify, oldest first. Before anything was classified, only the newest
 * `initial` count, so a concern raised just before the monitor started counts.
 */
export function unclassifiedRecords(
  sources: ReadonlyArray<SessionMonitorSourceRecord>,
  cursor: ClassificationCursor,
  initial: number,
): {
  readonly skipped: ReadonlyArray<SessionMonitorSourceRecord>;
  readonly pending: ReadonlyArray<SessionMonitorSourceRecord>;
} {
  const ids = new Set(cursor.classifiedRecords.map((entry) => entry.id));
  const through = cursor.classifiedThrough;
  const pending = sources.filter(
    (source) => (through === null || before(through, source.at)) && !ids.has(source.id),
  );
  const first = through === null && cursor.classifiedRecords.length === 0;
  let cut = first ? Math.max(0, pending.length - initial) : 0;
  // The skip becomes a time mark, so records sharing the boundary time are kept together.
  while (cut > 0 && pending[cut - 1]!.at === pending[cut]!.at) cut -= 1;
  return { skipped: pending.slice(0, cut), pending: pending.slice(cut) };
}

/** Adds classified records, folding the oldest ids into the time mark past `keep` ids. */
export function markClassified(
  cursor: ClassificationCursor,
  skipped: ReadonlyArray<SessionMonitorSourceRecord>,
  classified: ReadonlyArray<SessionMonitorSourceRecord>,
  keep: number,
): ClassificationCursor {
  let through = skipped.at(-1)?.at ?? cursor.classifiedThrough;
  let entries = [
    ...cursor.classifiedRecords,
    ...classified.map(({ id, at }) => ({ id, at })),
  ].toSorted((left, right) => Date.parse(left.at) - Date.parse(right.at));
  const folded = entries.slice(0, Math.max(0, entries.length - keep)).at(-1)?.at;
  if (folded !== undefined && (through === null || before(through, folded))) through = folded;
  entries = entries.filter((entry) => through === null || before(through, entry.at));
  return { classifiedThrough: through, classifiedRecords: entries };
}

/** The progress the thread shows now for each observation's record. */
export function withProgress(
  projection: MonitoredRecords,
  observations: ReadonlyArray<StoredObservation>,
): ReadonlyArray<SessionMonitorObservation> {
  return observations.map((observation) => {
    const ref = observation.ref;
    switch (ref.type) {
      case "message":
        return { ...observation, settledAt: observation.at, observable: true };
      case "subagent": {
        const task = projection.subagents.find((candidate) => candidate.id === ref.subagentId);
        return {
          ...observation,
          settledAt:
            task !== undefined && SETTLED_SUBAGENT.has(task.status)
              ? iso(task.completedAt ?? task.updatedAt)
              : null,
          observable: task !== undefined && task.remoteChild === undefined,
        };
      }
      case "turn_item": {
        const item = projection.turnItems.find((candidate) => candidate.id === ref.turnItemId);
        return {
          ...observation,
          settledAt:
            item !== undefined && SETTLED_TURN_ITEM.has(item.status)
              ? iso(item.completedAt ?? item.updatedAt)
              : null,
          observable: item !== undefined,
        };
      }
    }
  });
}

const isKind = Schema.is(SessionMonitorObservationKind);
const HEAD_SHA = /^[0-9a-f]{7,40}$/i;
/** owner/name, or a nested group path; notices quote it, so free text from a record never fits. */
const REPOSITORY = /^(?=.{3,200}$)[\w.-]+(\/[\w.-]+){1,4}$/;

/** Keeps the classifier's observations that name a record it was given and a valid target. */
export function acceptClassification(
  records: ReadonlyArray<SessionMonitorSourceRecord>,
  result: SessionMonitorClassificationResult,
): ReadonlyArray<StoredObservation> {
  const byId = new Map(records.map((record) => [record.id, record]));
  return result.observations.flatMap((observation) => {
    const record = byId.get(observation.record);
    if (record === undefined || !isKind(observation.kind)) return [];
    const targets = observation.targets.flatMap((target): ReadonlyArray<SessionMonitorTarget> => {
      const repository = target.repository?.trim() || null;
      return (target.type === "pull_request" || target.type === "issue") &&
        Number.isInteger(target.number) &&
        target.number >= 1 &&
        (repository === null || REPOSITORY.test(repository))
        ? [{ type: target.type, repository, number: target.number }]
        : [];
    });
    if (targets.length === 0) return [];
    const headSha = observation.headSha?.trim() ?? null;
    return [
      {
        ref: record.ref,
        at: record.at,
        kind: observation.kind,
        targets,
        headSha: headSha !== null && HEAD_SHA.test(headSha) ? headSha.toLowerCase() : null,
      },
    ];
  });
}

const targetLabel = (target: SessionMonitorTarget) =>
  `${target.type === "pull_request" ? "pull request" : "issue"} ${target.repository ?? ""}#${target.number}`;

const refLabel = (ref: SessionMonitorRef) => {
  switch (ref.type) {
    case "message":
      return `message ${ref.messageId}`;
    case "turn_item":
      return `tool call ${ref.turnItemId}`;
    case "subagent":
      return `delegated task ${ref.subagentId}${ref.childThreadId === null ? "" : ` (thread ${ref.childThreadId})`}`;
  }
};

/** The notice the monitored agent reads, built from the finding's typed fields only. */
export function findingNotice(finding: SessionMonitorFinding): {
  readonly summary: string;
  readonly text: string;
} {
  const target = targetLabel(finding.target);
  if (finding.kind === "review_at_concern_head") {
    return {
      summary: `Review on ${target} started at a head with an open concern`,
      text: [
        `Session monitor (observes only): a review of ${target} started at head ${finding.headSha ?? "(unknown)"} while a concern reported on that head is still open.`,
        `Concern: ${refLabel(finding.basis)}. Review: ${refLabel(finding.action)}.`,
        "Check that the fix is pushed before the review goes on.",
        ...(finding.verification === "unverified"
          ? ["Unverified: the monitor could not confirm the current head."]
          : []),
      ].join(" "),
    };
  }
  return {
    summary: `Work on ${target} started before its check finished`,
    text: [
      `Session monitor (observes only): work on ${target} started before the check for existing work on it finished.`,
      `Check: ${refLabel(finding.basis)}. Work: ${refLabel(finding.action)}.`,
      "Read the check's result before this work goes on.",
      ...(finding.verification === "unverified"
        ? ["Unverified: the monitor cannot see that check's progress."]
        : []),
    ].join(" "),
  };
}
