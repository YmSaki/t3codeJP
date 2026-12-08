import type {
  ChromeApprovalChoice,
  ChromeExtensionPermissions,
  ChromePermissionDecision,
  ChromeSiteRule,
} from "@t3tools/contracts";

export type ChromePermissionOperation =
  | "browse"
  | "download"
  | "sensitive_submit"
  | "history"
  | "payment_or_password"
  | "raw_cdp";

export interface ChromePermissionRequest {
  readonly operation: ChromePermissionOperation;
  readonly url?: string | undefined;
  /** False for scheduled tasks or non-interactive background runs where no human can approve. */
  readonly interactive: boolean;
}

export type ChromePermissionReason =
  | "disabled"
  | "full_access"
  | "developer_mode_allowed"
  | "developer_mode_required"
  | "payment_or_password_requires_confirmation"
  | "sensitive_submit_requires_confirmation"
  | "site_rule"
  | "default_policy"
  | "history_policy"
  | "non_interactive_approval_required";

export interface ChromePermissionEvaluation {
  readonly decision: ChromePermissionDecision;
  readonly reason: ChromePermissionReason;
  readonly host?: string | undefined;
  /** Choices offered when `decision === "ask"`. Payment/password never allows persistent grants. */
  readonly allowedChoices?: ReadonlyArray<ChromeApprovalChoice> | undefined;
}

const DECISION_STRENGTH: Readonly<Record<ChromePermissionDecision, number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

export function extractHostFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.hostname ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function normalizePattern(pattern: string): string {
  const trimmed = pattern.trim().toLowerCase();
  if (trimmed.includes("://")) {
    return extractHostFromUrl(trimmed) ?? trimmed;
  }
  return trimmed.replace(/\/.*$/, "");
}

/**
 * Returns match specificity: 2 for exact host match, 1 for wildcard subdomain (`*.example.com`),
 * or 0 when the pattern does not match.
 */
function matchHostPattern(host: string, rawPattern: string): 0 | 1 | 2 {
  const pattern = normalizePattern(rawPattern);
  if (!pattern) return 0;
  if (pattern === host) return 2;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) {
      return 1;
    }
  }
  return 0;
}

function matchSiteRuleDecision(
  rules: ReadonlyArray<ChromeSiteRule>,
  host: string | undefined,
  field: "browse" | "download",
): ChromePermissionDecision | undefined {
  if (!host) return undefined;
  let bestSpecificity: 0 | 1 | 2 = 0;
  let bestDecision: ChromePermissionDecision | undefined;

  for (const rule of rules) {
    const decision = rule[field];
    if (decision === undefined) continue;
    const specificity = matchHostPattern(host, rule.pattern);
    if (specificity === 0) continue;
    if (
      specificity > bestSpecificity ||
      (specificity === bestSpecificity &&
        (bestDecision === undefined ||
          DECISION_STRENGTH[decision] > DECISION_STRENGTH[bestDecision]))
    ) {
      bestSpecificity = specificity;
      bestDecision = decision;
    }
  }
  return bestDecision;
}

function finalizeInteractiveDecision(
  decision: ChromePermissionDecision,
  reason: ChromePermissionReason,
  interactive: boolean,
  host: string | undefined,
  allowedChoices: ReadonlyArray<ChromeApprovalChoice>,
): ChromePermissionEvaluation {
  if (decision === "ask" && !interactive) {
    return {
      decision: "deny",
      reason: "non_interactive_approval_required",
      ...(host !== undefined ? { host } : {}),
    };
  }
  return {
    decision,
    reason,
    ...(host !== undefined ? { host } : {}),
    ...(decision === "ask" ? { allowedChoices } : {}),
  };
}

const FOUR_WAY_CHOICES: ReadonlyArray<ChromeApprovalChoice> = [
  "allow_once",
  "allow_site",
  "allow_all",
  "deny",
];
const TWO_WAY_CHOICES: ReadonlyArray<ChromeApprovalChoice> = ["allow_once", "deny"];

export function evaluateChromePermission(
  permissions: ChromeExtensionPermissions,
  request: ChromePermissionRequest,
): ChromePermissionEvaluation {
  const host = extractHostFromUrl(request.url);

  if (!permissions.enabled) {
    return {
      decision: "deny",
      reason: "disabled",
      ...(host !== undefined ? { host } : {}),
    };
  }

  if (request.operation === "payment_or_password") {
    if (permissions.fullAccess && permissions.developerMode.allowPaymentAndPasswordInFullAccess) {
      return {
        decision: "allow",
        reason: "developer_mode_allowed",
        ...(host !== undefined ? { host } : {}),
      };
    }
    return finalizeInteractiveDecision(
      "ask",
      "payment_or_password_requires_confirmation",
      request.interactive,
      host,
      TWO_WAY_CHOICES,
    );
  }

  if (request.operation === "raw_cdp") {
    return permissions.developerMode.fullCdpAccess
      ? {
          decision: "allow",
          reason: "developer_mode_allowed",
          ...(host !== undefined ? { host } : {}),
        }
      : {
          decision: "deny",
          reason: "developer_mode_required",
          ...(host !== undefined ? { host } : {}),
        };
  }

  if (permissions.fullAccess) {
    return {
      decision: "allow",
      reason: "full_access",
      ...(host !== undefined ? { host } : {}),
    };
  }

  if (request.operation === "history") {
    return finalizeInteractiveDecision(
      permissions.historyAccess,
      "history_policy",
      request.interactive,
      host,
      TWO_WAY_CHOICES,
    );
  }

  if (request.operation === "sensitive_submit") {
    const browseRule = matchSiteRuleDecision(permissions.siteRules, host, "browse");
    if (browseRule === "deny") {
      return {
        decision: "deny",
        reason: "site_rule",
        ...(host !== undefined ? { host } : {}),
      };
    }
    return finalizeInteractiveDecision(
      "ask",
      "sensitive_submit_requires_confirmation",
      request.interactive,
      host,
      TWO_WAY_CHOICES,
    );
  }

  const field = request.operation === "download" ? "download" : "browse";
  const matched = matchSiteRuleDecision(permissions.siteRules, host, field);
  if (matched !== undefined) {
    return finalizeInteractiveDecision(
      matched,
      "site_rule",
      request.interactive,
      host,
      FOUR_WAY_CHOICES,
    );
  }

  return finalizeInteractiveDecision(
    permissions.defaultSitePolicy[field],
    "default_policy",
    request.interactive,
    host,
    FOUR_WAY_CHOICES,
  );
}

/** Applies a user's 4-way approval choice to the environment's Chrome extension permissions. */
export function applyChromeApprovalChoice(
  permissions: ChromeExtensionPermissions,
  input: {
    readonly choice: ChromeApprovalChoice;
    readonly operation: "browse" | "download";
    readonly host?: string | undefined;
  },
): ChromeExtensionPermissions {
  if (input.choice === "allow_once" || input.choice === "deny") {
    return permissions;
  }
  if (input.choice === "allow_all") {
    return {
      ...permissions,
      defaultSitePolicy: {
        ...permissions.defaultSitePolicy,
        [input.operation]: "allow",
      },
    };
  }
  const normalizedHost = input.host?.trim().toLowerCase();
  if (!normalizedHost) return permissions;
  const existingIndex = permissions.siteRules.findIndex(
    (rule) => normalizePattern(rule.pattern) === normalizedHost,
  );
  if (existingIndex === -1) {
    return {
      ...permissions,
      siteRules: [
        ...permissions.siteRules,
        {
          pattern: normalizedHost,
          [input.operation]: "allow",
        },
      ],
    };
  }
  return {
    ...permissions,
    siteRules: permissions.siteRules.map((rule, index) =>
      index === existingIndex ? { ...rule, [input.operation]: "allow" } : rule,
    ),
  };
}
