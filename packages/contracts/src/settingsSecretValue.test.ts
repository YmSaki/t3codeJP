import { describe, expect, it } from "vite-plus/test";

import { secretReferencesIn } from "./settingsSecretValue.ts";

describe("secretReferencesIn", () => {
  it("finds references in fields, records, and provider environment lists", () => {
    const token = { provider: "personal", reference: "op://vault/github/token" };
    const host = { provider: "work", reference: "op://vault/gitlab/token" };
    const variable = { provider: "personal", reference: "op://vault/openai/key" };

    expect(
      secretReferencesIn({
        textGeneration: { apiKey: token },
        sourceControl: { tokens: { "gitlab.example.com": host, "github.com": "literal" } },
        providerInstances: {
          codex: { environment: [{ name: "OPENAI_API_KEY", value: variable }] },
        },
        secretProviders: { personal: { kind: "1password", label: "Me", config: {} } },
      }),
    ).toEqual([token, host, variable]);
  });
});
