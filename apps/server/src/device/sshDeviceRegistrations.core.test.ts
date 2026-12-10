import { describe, expect, it } from "@effect/vitest";

import {
  activateRegistration,
  canForgetRegistrations,
  markRegistrationStopped,
  planLaunch,
  resolveRegistrations,
  reportedFailure,
  retirementBlock,
  type SshRegistration,
  type SshRegistrationTarget,
} from "./sshDeviceRegistrations.core.ts";

const now = "2026-12-08T00:00:00.000Z";
const later = "2026-12-09T00:00:00.000Z";
const target: SshRegistrationTarget = {
  target: "mac.local",
  port: null,
  root: ".t3/device",
  owner: "owner-current",
  stateDir: "/state/current",
};
const registration = (overrides: Partial<SshRegistration> = {}): SshRegistration => ({
  ...target,
  status: "active",
  updatedAt: now,
  ...overrides,
});

describe("planLaunch", () => {
  it.each([
    { name: "an empty ledger", ledger: [], plan: { _tag: "Retire", registrations: [] } },
    {
      name: "the target already recorded",
      ledger: [registration()],
      plan: { _tag: "Retire", registrations: [] },
    },
    {
      name: "a moved remote root",
      ledger: [registration({ root: ".t3/old-device" })],
      plan: { _tag: "Retire", registrations: [registration({ root: ".t3/old-device" })] },
    },
    {
      name: "a changed environment id",
      ledger: [registration({ owner: "owner-previous" })],
      plan: { _tag: "Retire", registrations: [registration({ owner: "owner-previous" })] },
    },
    {
      name: "a registration on a previous SSH destination",
      ledger: [registration({ target: "old.local", owner: "owner-previous" })],
      plan: { _tag: "Retire", registrations: [] },
    },
    {
      name: "a registration on another port of the same host",
      ledger: [registration({ port: 2222, owner: "owner-previous" })],
      plan: { _tag: "Retire", registrations: [] },
    },
    {
      name: "a changed local state directory",
      ledger: [registration({ owner: "owner-copied", stateDir: "/state/copied" })],
      plan: { _tag: "Blocked", reason: "state_dir_changed" },
    },
    {
      name: "registrations already stopped, discarded, or separated",
      ledger: [
        registration({ owner: "a", status: "stopped" }),
        registration({ owner: "b", status: "discarded" }),
        registration({ owner: "c", status: "separated", stateDir: "/state/copied" }),
      ],
      plan: { _tag: "Retire", registrations: [] },
    },
  ])("plans $name", ({ ledger, plan }) => {
    expect(planLaunch(ledger, target)).toEqual(plan);
  });
});

describe("activateRegistration", () => {
  it("records the target once and reactivates a stopped record", () => {
    const first = activateRegistration([], target, now);
    expect(first).toEqual([registration()]);
    // An unchanged ledger needs no write on every reconnect.
    expect(activateRegistration(first, target, later)).toBe(first);
    const stopped = markRegistrationStopped(first, registration(), later);
    expect(stopped).toEqual([registration({ status: "stopped", updatedAt: later })]);
    expect(activateRegistration(stopped, target, now)).toEqual([registration()]);
  });

  it("keeps registrations on other destinations active", () => {
    const previous = registration({ target: "old.local", owner: "owner-previous" });
    expect(activateRegistration([previous], target, now)).toEqual([previous, registration()]);
  });
});

describe("resolveRegistrations", () => {
  const copied = registration({ owner: "owner-copied", stateDir: "/state/copied" });
  const stuck = registration({ owner: "owner-previous" });
  const elsewhere = registration({ target: "old.local", owner: "owner-elsewhere" });

  it("adopts registrations from a previous state directory so the next launch stops them", () => {
    const adopted = resolveRegistrations([copied, elsewhere], target, "adopt", later);
    expect(adopted).toEqual([
      { ...copied, stateDir: target.stateDir, updatedAt: later },
      elsewhere,
    ]);
    expect(planLaunch(adopted, target)).toEqual({
      _tag: "Retire",
      registrations: [{ ...copied, stateDir: target.stateDir, updatedAt: later }],
    });
  });

  it("separates registrations from a previous state directory without stopping them", () => {
    const separated = resolveRegistrations([copied, stuck], target, "separate", later);
    expect(separated).toEqual([{ ...copied, status: "separated", updatedAt: later }, stuck]);
    expect(planLaunch(separated, target)).toEqual({ _tag: "Retire", registrations: [stuck] });
  });

  it("discards only stale registrations of this state directory on this destination", () => {
    const ledger = [registration(), stuck, copied, elsewhere];
    expect(resolveRegistrations(ledger, target, "discard", later)).toEqual([
      registration(),
      { ...stuck, status: "discarded", updatedAt: later },
      copied,
      elsewhere,
    ]);
  });
});

describe("retirementBlock", () => {
  it.each([
    { report: { hub: "stopped", agent: "stopped" }, block: null },
    { report: { hub: "absent", agent: "absent" }, block: null },
    { report: { locked: true }, block: "locked" },
    { report: { unmatched: true }, block: "unmatched" },
    { report: { hub: "stopped", agent: "missing_executable" }, block: "missing_executable" },
    { report: { hub: "absent", agent: "untrusted_executable" }, block: "untrusted_executable" },
    { report: { hub: "stop_failed", agent: "stopped" }, block: "stop_failed" },
    { report: { hub: "stopped", agent: "stop_failed" }, block: "stop_failed" },
  ] as const)("reads $report as $block", ({ report, block }) => {
    expect(retirementBlock(report)).toBe(block);
  });
});

describe("reportedFailure", () => {
  it.each([
    { reasons: [], reported: undefined },
    { reasons: ["untrusted_executable", "stop_failed"], reported: "untrusted_executable" },
    { reasons: ["untrusted_executable", "locked"], reported: "locked" },
  ] as const)("reports $reported for $reasons", ({ reasons, reported }) => {
    expect(reportedFailure(reasons.map((reason) => ({ reason })))?.reason).toBe(reported);
  });
});

describe("canForgetRegistrations", () => {
  it.each([
    { statuses: [], forget: true },
    { statuses: ["stopped", "stopped"], forget: true },
    { statuses: ["stopped", "active"], forget: false },
    // Separated and discarded helpers may still run; their records are the only way back.
    { statuses: ["stopped", "separated"], forget: false },
    { statuses: ["stopped", "discarded"], forget: false },
  ] as const)("forgets $statuses: $forget", ({ statuses, forget }) => {
    expect(
      canForgetRegistrations(
        statuses.map((status, index) => registration({ owner: `owner-${index}`, status })),
      ),
    ).toBe(forget);
  });
});
