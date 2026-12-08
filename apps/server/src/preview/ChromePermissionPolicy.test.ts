import {
  DEFAULT_CHROME_EXTENSION_PERMISSIONS,
  type ChromeExtensionPermissions,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyChromeApprovalChoice, evaluateChromePermission } from "./ChromePermissionPolicy.ts";

const withPermissions = (
  overrides: Partial<ChromeExtensionPermissions>,
): ChromeExtensionPermissions => ({
  ...DEFAULT_CHROME_EXTENSION_PERMISSIONS,
  ...overrides,
});

describe("ChromePermissionPolicy", () => {
  it("denies everything when Chrome extension permissions are disabled", () => {
    const permissions = withPermissions({ enabled: false, fullAccess: true });
    expect(
      evaluateChromePermission(permissions, {
        operation: "browse",
        url: "https://github.com/YmSaki/t3codeJP",
        interactive: true,
      }),
    ).toEqual({
      decision: "deny",
      reason: "disabled",
      host: "github.com",
    });
  });

  it("asks with 4 choices by default for browsing and downloading, and denies in non-interactive runs", () => {
    const interactiveResult = evaluateChromePermission(DEFAULT_CHROME_EXTENSION_PERMISSIONS, {
      operation: "browse",
      url: "https://github.com/YmSaki/t3codeJP",
      interactive: true,
    });
    expect(interactiveResult.decision).toBe("ask");
    expect(interactiveResult.allowedChoices).toEqual([
      "allow_once",
      "allow_site",
      "allow_all",
      "deny",
    ]);

    const scheduledResult = evaluateChromePermission(DEFAULT_CHROME_EXTENSION_PERMISSIONS, {
      operation: "browse",
      url: "https://github.com/YmSaki/t3codeJP",
      interactive: false,
    });
    expect(scheduledResult).toEqual({
      decision: "deny",
      reason: "non_interactive_approval_required",
      host: "github.com",
    });
  });

  it("prefers exact host rules over wildcard rules and stricter decisions on ties", () => {
    const permissions = withPermissions({
      siteRules: [
        { pattern: "*.github.com", browse: "allow" },
        { pattern: "gist.github.com", browse: "deny" },
        { pattern: "example.com", download: "allow" },
        { pattern: "https://example.com/path", download: "deny" },
      ],
    });

    expect(
      evaluateChromePermission(permissions, {
        operation: "browse",
        url: "https://api.github.com/repos",
        interactive: true,
      }).decision,
    ).toBe("allow");

    expect(
      evaluateChromePermission(permissions, {
        operation: "browse",
        url: "https://gist.github.com/user",
        interactive: true,
      }).decision,
    ).toBe("deny");

    expect(
      evaluateChromePermission(permissions, {
        operation: "download",
        url: "https://example.com/file.zip",
        interactive: true,
      }).decision,
    ).toBe("deny");
  });

  it("allows browsing/downloads/history in full access, but still requires confirmation for payments and passwords", () => {
    const permissions = withPermissions({ fullAccess: true });

    expect(
      evaluateChromePermission(permissions, {
        operation: "browse",
        url: "https://github.com",
        interactive: false,
      }).decision,
    ).toBe("allow");

    expect(
      evaluateChromePermission(permissions, {
        operation: "history",
        interactive: false,
      }).decision,
    ).toBe("allow");

    const paymentInteractive = evaluateChromePermission(permissions, {
      operation: "payment_or_password",
      url: "https://checkout.example.com",
      interactive: true,
    });
    expect(paymentInteractive.decision).toBe("ask");
    expect(paymentInteractive.allowedChoices).toEqual(["allow_once", "deny"]);

    const paymentScheduled = evaluateChromePermission(permissions, {
      operation: "payment_or_password",
      url: "https://checkout.example.com",
      interactive: false,
    });
    expect(paymentScheduled.decision).toBe("deny");
    expect(paymentScheduled.reason).toBe("non_interactive_approval_required");
  });

  it("allows payments/passwords without confirmation only when both fullAccess and developerMode opt-in are enabled", () => {
    const devOnly = withPermissions({
      fullAccess: false,
      developerMode: { fullCdpAccess: false, allowPaymentAndPasswordInFullAccess: true },
    });
    expect(
      evaluateChromePermission(devOnly, {
        operation: "payment_or_password",
        url: "https://checkout.example.com",
        interactive: true,
      }).decision,
    ).toBe("ask");

    const both = withPermissions({
      fullAccess: true,
      developerMode: { fullCdpAccess: true, allowPaymentAndPasswordInFullAccess: true },
    });
    expect(
      evaluateChromePermission(both, {
        operation: "payment_or_password",
        url: "https://checkout.example.com",
        interactive: false,
      }).decision,
    ).toBe("allow");
    expect(
      evaluateChromePermission(both, {
        operation: "raw_cdp",
        interactive: false,
      }).decision,
    ).toBe("allow");
  });

  it("applies 4-way approval choices to siteRules and defaultSitePolicy", () => {
    const afterSite = applyChromeApprovalChoice(DEFAULT_CHROME_EXTENSION_PERMISSIONS, {
      choice: "allow_site",
      operation: "browse",
      host: "GitHub.com",
    });
    expect(afterSite.siteRules).toEqual([{ pattern: "github.com", browse: "allow" }]);

    const afterAll = applyChromeApprovalChoice(afterSite, {
      choice: "allow_all",
      operation: "download",
      host: "github.com",
    });
    expect(afterAll.defaultSitePolicy.download).toBe("allow");

    expect(
      applyChromeApprovalChoice(afterAll, {
        choice: "allow_once",
        operation: "browse",
        host: "example.com",
      }),
    ).toBe(afterAll);
  });
});
