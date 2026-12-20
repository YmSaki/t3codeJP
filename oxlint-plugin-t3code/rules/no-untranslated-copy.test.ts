import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-untranslated-copy", {
  filename: "apps/mobile/src/features/worklog/WorklogRouteScreen.tsx",
});

describe("t3code/no-untranslated-copy", () => {
  rule.invalid(
    "reports untranslated controls, accessibility labels, and errors",
    `
    <Button accessibilityLabel="Previous day">Open worklog</Button>;
    toast({ title: "Could not load worklog" });
  `,
    (output) =>
      assert.strictEqual([...output.matchAll(/t3code\(no-untranslated-copy\)/gu)].length, 3),
  );

  rule.valid(
    "allows translation calls and runtime data",
    `
    <Button accessibilityLabel={gt("Previous day")}><T>Open worklog</T></Button>;
    toast({ title: m(msg("Could not load worklog")), description: failure.message });
  `,
  );
});
