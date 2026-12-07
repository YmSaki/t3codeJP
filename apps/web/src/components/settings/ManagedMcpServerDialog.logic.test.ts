import { ProviderInstanceId, type ManagedMcpServer } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  draftFromManagedMcpServer,
  emptyManagedMcpServerDraft,
  managedMcpServerFromDraft,
} from "./ManagedMcpServerDialog.logic";

describe("managedMcpServerFromDraft", () => {
  it("builds a command server with one argument per line and drops unnamed variables", () => {
    const result = managedMcpServerFromDraft(
      {
        ...emptyManagedMcpServerDraft,
        id: " files ",
        command: "npx",
        args: "-y\n@scope/server files\n\n",
        environment: [
          { name: "API_KEY", value: "key", sensitive: true },
          { name: " ", value: "", sensitive: false },
        ],
      },
      { takenIds: new Set() },
    );
    expect(result).toEqual(
      Result.succeed({
        id: "files",
        enabled: true,
        transport: { type: "stdio", command: "npx", args: ["-y", "@scope/server files"] },
        environment: [{ name: "API_KEY", value: "key", sensitive: true }],
      }),
    );
  });

  it("reports a bad or taken name, a bad address and a malformed header", () => {
    const issues = (id: string, taken: ReadonlyArray<string>) =>
      managedMcpServerFromDraft(
        {
          ...emptyManagedMcpServerDraft,
          id,
          type: "http",
          url: "ftp://example.com",
          headers: "Authorization: Bearer ${TOKEN}\nno separator",
        },
        { takenIds: new Set(taken) },
      );
    const invalidName = issues("1password", []);
    const takenName = issues("docs", ["docs"]);
    expect(Result.isFailure(invalidName) && Object.keys(invalidName.failure).toSorted()).toEqual([
      "headers",
      "id",
      "url",
    ]);
    expect(Result.isFailure(takenName) && takenName.failure.id).toBe(
      "Another server already uses this name.",
    );
  });

  it("keeps the name, switch and import source when editing, and round-trips headers", () => {
    const existing: ManagedMcpServer = {
      id: "docs",
      enabled: false,
      transport: {
        type: "http",
        url: "https://docs.example/mcp",
        headers: { Authorization: "Bearer ${TOKEN}" },
      },
      environment: [],
      source: { providerInstanceId: ProviderInstanceId.make("codex"), name: "docs" },
    };
    const draft = draftFromManagedMcpServer(existing);
    expect(draft.headers).toBe("Authorization: Bearer ${TOKEN}");
    expect(
      managedMcpServerFromDraft(
        { ...draft, id: "renamed" },
        { existing, takenIds: new Set(["docs"]) },
      ),
    ).toEqual(Result.succeed(existing));
  });
});
