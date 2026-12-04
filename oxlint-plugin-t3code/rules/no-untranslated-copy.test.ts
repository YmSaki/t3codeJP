import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-untranslated-copy", {
  filename: "apps/web/src/components/metaProject/Example.tsx",
});

describe("t3code/no-untranslated-copy", () => {
  rule.valid(
    "allows copy that goes through GT",
    `
      import { T, useGT } from "gt-react";
      function Dialog() {
        const gt = useGT();
        return <h2 title={gt("Create Meta-Project")}><T>Create Meta-Project</T></h2>;
      }
    `,
  );

  rule.invalid("reports JSX text", `const heading = <h2>Create Meta-Project</h2>;`);

  rule.invalid(
    "reports a user-facing prop",
    `const input = <input placeholder="e.g. Acme Core Platform" />;`,
  );

  rule.invalid(
    "reports a toast title",
    `toastManager.add({ type: "success", title: "Meta-project created" });`,
  );
});
