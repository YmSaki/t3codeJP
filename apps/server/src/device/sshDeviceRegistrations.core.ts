import type {
  SshRegistrationBlockReason,
  SshRegistrationResolution,
} from "@t3tools/contracts/device";
import * as Schema from "effect/Schema";

/**
 * A hub and daemon this environment started on an SSH host: the remote root and owner name the
 * directory that holds them, and `stateDir` is the local state directory that recorded it.
 */
export const SshRegistration = Schema.Struct({
  target: Schema.String,
  port: Schema.NullOr(Schema.Int),
  root: Schema.String,
  owner: Schema.String,
  stateDir: Schema.String,
  status: Schema.Literals(["active", "stopped", "discarded", "separated"]),
  updatedAt: Schema.String,
});
export type SshRegistration = typeof SshRegistration.Type;
export type SshRegistrationTarget = Omit<SshRegistration, "status" | "updatedAt">;

export const SshRegistrationLedger = Schema.Struct({
  registrations: Schema.Array(SshRegistration),
});

/** What the remote stop verified for one registration. */
export const SshStopReport = Schema.Union([
  Schema.Struct({ locked: Schema.Literal(true) }),
  Schema.Struct({ unmatched: Schema.Literal(true) }),
  Schema.Struct({
    hub: Schema.Literals(["stopped", "absent", "stop_failed"]),
    agent: Schema.Literals([
      "stopped",
      "absent",
      "missing_executable",
      "untrusted_executable",
      "stop_failed",
    ]),
  }),
]);
export type SshStopReport = typeof SshStopReport.Type;

export type LaunchPlan =
  | { readonly _tag: "Retire"; readonly registrations: ReadonlyArray<SshRegistration> }
  | { readonly _tag: "Blocked"; readonly reason: "state_dir_changed" };

const sameDestination = (a: SshRegistrationTarget, b: SshRegistrationTarget) =>
  a.target === b.target && a.port === b.port;
const sameRegistration = (a: SshRegistrationTarget, b: SshRegistrationTarget) =>
  sameDestination(a, b) && a.root === b.root && a.owner === b.owner;
/** Recorded registrations on this destination that may still run and are not the target. */
const earlier = (registrations: ReadonlyArray<SshRegistration>, target: SshRegistrationTarget) =>
  registrations.filter(
    (registration) =>
      registration.status === "active" &&
      sameDestination(registration, target) &&
      !sameRegistration(registration, target),
  );

/**
 * Registrations to stop before the target may start. Registrations on another destination never
 * block it. A ledger written under another state directory may be a copy whose registrations still
 * belong to the original environment, so the operator decides before anything is stopped.
 */
export const planLaunch = (
  registrations: ReadonlyArray<SshRegistration>,
  target: SshRegistrationTarget,
): LaunchPlan => {
  const pending = earlier(registrations, target);
  return pending.some((registration) => registration.stateDir !== target.stateDir)
    ? { _tag: "Blocked", reason: "state_dir_changed" }
    : { _tag: "Retire", registrations: pending };
};

export const canResolveRegistrationBlock = (
  block: SshRegistrationBlockReason | undefined,
  resolution: SshRegistrationResolution,
): boolean => {
  switch (block) {
    case "state_dir_changed":
      return resolution === "adopt" || resolution === "separate";
    case "unmatched":
    case "missing_executable":
    case "untrusted_executable":
    case "stop_failed":
      return resolution === "discard";
    case "locked":
    case undefined:
      return false;
  }
};

/** Null once both processes are verified gone or were never recorded. */
export const retirementBlock = (report: SshStopReport): SshRegistrationBlockReason | null => {
  if ("locked" in report) return "locked";
  if ("unmatched" in report) return "unmatched";
  if (report.agent === "missing_executable" || report.agent === "untrusted_executable")
    return report.agent;
  if (report.hub === "stop_failed" || report.agent === "stop_failed") return "stop_failed";
  return null;
};

/** A held lock is reported first: it clears on retry, and a discard would forget a live helper. */
export const reportedFailure = <Failure extends { readonly reason: SshRegistrationBlockReason }>(
  failures: ReadonlyArray<Failure>,
): Failure | undefined => failures.find((failure) => failure.reason === "locked") ?? failures[0];

export const activateRegistration = (
  registrations: ReadonlyArray<SshRegistration>,
  target: SshRegistrationTarget,
  now: string,
): ReadonlyArray<SshRegistration> => {
  const existing = registrations.find((registration) => sameRegistration(registration, target));
  if (existing?.status === "active" && existing.stateDir === target.stateDir) return registrations;
  const active: SshRegistration = { ...target, status: "active", updatedAt: now };
  return existing
    ? registrations.map((registration) => (registration === existing ? active : registration))
    : [...registrations, active];
};

export const markRegistrationStopped = (
  registrations: ReadonlyArray<SshRegistration>,
  stopped: SshRegistrationTarget,
  now: string,
): ReadonlyArray<SshRegistration> =>
  registrations.map((registration) =>
    sameRegistration(registration, stopped)
      ? { ...registration, status: "stopped", updatedAt: now }
      : registration,
  );

export const resolveRegistrations = (
  registrations: ReadonlyArray<SshRegistration>,
  target: SshRegistrationTarget,
  resolution: SshRegistrationResolution,
  now: string,
): ReadonlyArray<SshRegistration> => {
  const pending = new Set(earlier(registrations, target));
  return registrations.map((registration): SshRegistration => {
    if (!pending.has(registration)) return registration;
    const moved = registration.stateDir !== target.stateDir;
    switch (resolution) {
      case "adopt":
        return moved
          ? { ...registration, stateDir: target.stateDir, updatedAt: now }
          : registration;
      case "separate":
        return moved ? { ...registration, status: "separated", updatedAt: now } : registration;
      case "discard":
        return moved ? registration : { ...registration, status: "discarded", updatedAt: now };
    }
  });
};

export const canForgetRegistrations = (registrations: ReadonlyArray<SshRegistration>) =>
  registrations.every((registration) => registration.status === "stopped");
