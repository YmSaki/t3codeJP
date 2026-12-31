import {
  RelayAuthInvalidError,
  RelayEnvironmentLinkUnavailableError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { resolveMarkedText } from "../errors/translatable.ts";
import { relayProtectedErrorText } from "./errorPresentation.ts";

describe("relayProtectedErrorText", () => {
  it.each([
    {
      provisioningStage: "ensure-tunnel",
      expected:
        "Relay cannot provision the managed endpoint (managed_endpoint_provisioning_failed). Failed stage: ensure-tunnel.",
    },
    {
      provisioningStage: undefined,
      expected:
        "Relay cannot provision the managed endpoint (managed_endpoint_provisioning_failed).",
    },
  ])(
    "presents provisioning failures with stage $provisioningStage",
    ({ provisioningStage, expected }) => {
      const error = new RelayEnvironmentLinkUnavailableError({
        code: "environment_link_unavailable",
        reason: "managed_endpoint_provisioning_failed",
        ...(provisioningStage === undefined ? {} : { provisioningStage }),
        traceId: "trace-1",
      });

      expect(resolveMarkedText(relayProtectedErrorText(error))).toBe(expected);
    },
  );

  it("presents clock skew as one possible cause when the relay omits the reason", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toContain("clock skew");
  });

  it("keeps the clock hint for a relay that confirms a time-window failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "time_window",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toContain("automatic date and time");
  });

  it("does not blame the clock when the relay identifies another proof failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "key_mismatch",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toContain("trace ID");
  });
});
