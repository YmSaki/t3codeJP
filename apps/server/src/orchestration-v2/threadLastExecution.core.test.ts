import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderTurnId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import {
  nextThreadLastExecution,
  presentThreadLastExecution,
  type ProviderTurnExecutionReport,
  type StoredThreadLastExecution,
} from "./threadLastExecution.core.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

function report(
  runOrdinal: number,
  overrides: Partial<ProviderTurnExecutionReport> = {},
): ProviderTurnExecutionReport {
  return {
    providerInstanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-5.4",
    runId: RunId.make(`run-${runOrdinal}`),
    runOrdinal,
    attemptOrdinal: 1,
    providerTurnId: ProviderTurnId.make(`turn-${runOrdinal}`),
    providerTurnOrdinal: runOrdinal,
    ...overrides,
  };
}

function apply(
  stored: StoredThreadLastExecution | null,
  next: ProviderTurnExecutionReport,
): StoredThreadLastExecution | null {
  return nextThreadLastExecution(stored, next) ?? stored;
}

const imported: StoredThreadLastExecution = {
  providerInstanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  model: "claude-opus-4-1",
  source: "import",
};

describe("nextThreadLastExecution", () => {
  it("records the first started run with its reported model", () => {
    expect(nextThreadLastExecution(null, report(1))).toMatchObject({
      source: "run",
      runId: RunId.make("run-1"),
      model: "gpt-5.4",
    });
  });

  it("changes nothing when the same report is delivered again", () => {
    const stored = apply(null, report(1));
    expect(nextThreadLastExecution(stored, report(1))).toBeNull();
  });

  it("ignores an older run's late report", () => {
    const stored = apply(apply(null, report(1)), report(2, { model: "gpt-5.5" }));
    expect(nextThreadLastExecution(stored, report(1, { model: "gpt-4" }))).toBeNull();
  });

  it("does not carry the previous run's model into a newer run that reports none", () => {
    const stored = apply(null, report(1));
    expect(nextThreadLastExecution(stored, report(2, { model: undefined }))?.model).toBeNull();
  });

  it("keeps a model the same turn already reported when a later frame omits it", () => {
    const stored = apply(null, report(1));
    expect(nextThreadLastExecution(stored, report(1, { model: undefined }))).toBeNull();
    expect(apply(apply(null, report(1, { model: undefined })), report(1))?.model).toBe("gpt-5.4");
  });

  it("lets a retry attempt of the same run replace its first attempt", () => {
    const stored = apply(null, report(1));
    const retry = report(1, {
      attemptOrdinal: 2,
      providerTurnId: ProviderTurnId.make("turn-1-retry"),
      providerTurnOrdinal: 1,
      model: "gpt-5.4-mini",
    });
    expect(nextThreadLastExecution(stored, retry)?.model).toBe("gpt-5.4-mini");
    expect(nextThreadLastExecution(apply(stored, retry), report(1))).toBeNull();
  });

  it("lets any run replace an import", () => {
    expect(nextThreadLastExecution(imported, report(1, { model: undefined }))).toMatchObject({
      source: "run",
      providerInstanceId: codex,
      model: null,
    });
  });
});

describe("presentThreadLastExecution", () => {
  const stored = apply(null, report(2));

  it.each([
    ["nothing recorded", null, null, undefined],
    ["the newest started run", stored, RunId.make("run-2"), "gpt-5.4"],
    ["a newer run this column missed", stored, RunId.make("run-3"), undefined],
    ["an import with no run since", imported, null, "claude-opus-4-1"],
    ["an import followed by a run this column missed", imported, RunId.make("run-1"), undefined],
  ] as const)("presents %s", (_name, value, latestStartedRunId, model) => {
    expect(presentThreadLastExecution(value, latestStartedRunId)?.model).toBe(model);
  });

  it("puts only the wire fields on the shell", () => {
    expect(presentThreadLastExecution(stored, RunId.make("run-2"))).toEqual({
      providerInstanceId: codex,
      driver: "codex",
      model: "gpt-5.4",
      source: "run",
      runId: RunId.make("run-2"),
    });
  });
});
