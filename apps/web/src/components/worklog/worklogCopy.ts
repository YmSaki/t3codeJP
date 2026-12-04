import type { WorklogThreadRole } from "@t3tools/contracts";
import { msg } from "gt-react";

export const worklogRoleMessages = {
  pm: msg("PM thread"),
  worker: msg("Worker thread"),
  standard: msg("Standard thread"),
} satisfies Record<WorklogThreadRole, string>;
