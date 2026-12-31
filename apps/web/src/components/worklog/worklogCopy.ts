import type { WorklogEntryStatus, WorklogThreadRole } from "@t3tools/contracts/worklog";
import { msg } from "gt-react";

export const worklogRoleMessages = {
  pm: msg("PM thread"),
  worker: msg("Worker thread"),
  standard: msg("Standard thread"),
} satisfies Record<WorklogThreadRole, string>;

export const worklogStatusMessages = {
  running: msg("Running"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
} satisfies Record<WorklogEntryStatus, string>;
