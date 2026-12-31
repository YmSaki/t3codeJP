import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";

import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "../ProjectEnrichmentService.ts";
import * as ProjectService from "../ProjectService.ts";
import * as ExtendedAgentSessionScanner from "./ExtendedAgentSessionScanner.ts";
import * as UnifiedImportService from "./UnifiedImportService.ts";
import * as UnifiedImportThreadPersister from "./UnifiedImportThreadPersister.ts";

function writeCursorVscdb(dbPath: string) {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    const stmt = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
    stmt.run(
      "composer.composerData",
      JSON.stringify({
        allComposers: [
          {
            composerId: "cursor-ses-1",
            name: "Cursor UI Polish",
            createdAt: 1735776200000,
            lastUpdatedAt: 1735776210000,
            modelConfig: { modelName: "claude-3-7-sonnet" },
            conversation: [
              {
                bubbleId: "cb-1",
                type: 1,
                text: "Polish the import modal layout",
                createdAt: 1735776201000,
              },
              {
                bubbleId: "cb-2",
                type: 2,
                text: "Aligned source badges and diagnostic counters.",
                createdAt: 1735776209000,
              },
              {
                bubbleId: "cb-empty",
                type: 2,
                text: "   ",
              },
            ],
          },
        ],
      }),
    );
  } finally {
    db.close();
  }
}

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const eventSinkLayer = EventSink.layer.pipe(Layer.provide(stores));

const orchestratorFromProjections = Layer.unwrap(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadRecords: (threadId, fields) =>
        projections
          .getThreadRecords(threadId, fields)
          .pipe(
            Effect.mapError(
              (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
            ),
          ),
    });
  }),
);

const projectLayer = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspacePaths.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "unified-import-project-" }),
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: true,
          }),
        invalidate: () => Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const persisterLayer = UnifiedImportThreadPersister.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      eventSinkLayer,
      orchestratorFromProjections,
      projectLayer,
      ThreadCommandExecutor.layer,
    ),
  ),
  Layer.provideMerge(projectLayer),
  Layer.provideMerge(stores),
);

const testLayer = UnifiedImportService.layer.pipe(
  Layer.provideMerge(ExtendedAgentSessionScanner.layer()),
  Layer.provideMerge(persisterLayer),
  Layer.provideMerge(eventSinkLayer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

describe("UnifiedImportService (6-source integration)", () => {
  it.effect(
    "scans all 6 local AI sources, imports selected sessions, synthesizes rules and handoff, and tracks diagnostics and duplicates",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* UnifiedImportService.UnifiedImportService;
        const projects = yield* ProjectService.ProjectService;

        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-unified-import-" });
        const workspaceRoot = path.join(tempRoot, "t3-project");
        yield* fs.makeDirectory(path.join(workspaceRoot, ".cursor", "rules"), { recursive: true });

        yield* fs.writeFileString(
          path.join(workspaceRoot, "AGENTS.md"),
          "# Architecture\n\nFunctional core, imperative shell.",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "CLAUDE.md"),
          "# Architecture\n\nFunctional core, imperative shell.",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, ".cursor", "rules", "testing.mdc"),
          [
            "---",
            "description: Vitest Effect rules",
            "globs: ['**/*.test.ts']",
            "alwaysApply: false",
            "---",
            "Use it.effect and TestClock instead of wall-clock waits.",
          ].join("\n"),
        );

        const claudeDir = path.join(tempRoot, "claude");
        yield* fs.makeDirectory(claudeDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(claudeDir, "claude-ses-1.jsonl"),
          [
            "{corrupt-claude-line",
            JSON.stringify({
              type: "user",
              sessionId: "claude-ses-1",
              cwd: workspaceRoot,
              timestamp: "2025-01-02T00:00:01.000Z",
              message: { role: "user", content: "Design MetaProject schema" },
            }),
            JSON.stringify({
              type: "assistant",
              timestamp: "2025-01-02T00:00:05.000Z",
              aiTitle: "MetaProject Schema Design",
              message: {
                role: "assistant",
                model: "claude-sonnet-4",
                content: "Defined MetaProject and member roles.",
              },
            }),
          ].join("\n"),
        );

        const codexDir = path.join(tempRoot, "codex");
        yield* fs.makeDirectory(codexDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(codexDir, "rollout-codex-1.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              payload: { id: "codex-ses-1", cwd: `${workspaceRoot}/` },
            }),
            JSON.stringify({
              type: "event_msg",
              timestamp: "2025-01-02T00:01:00.000Z",
              payload: { type: "user_message", message: "Implement Oxlint no-io rule" },
            }),
            JSON.stringify({
              type: "response_item",
              timestamp: "2025-01-02T00:01:10.000Z",
              payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Enforced no-io-in-functional-core." }],
              },
            }),
          ].join("\n"),
        );

        const piDir = path.join(tempRoot, "pi");
        yield* fs.makeDirectory(piDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(piDir, "pi-ses-1.jsonl"),
          [
            JSON.stringify({ type: "session", id: "pi-ses-1", cwd: workspaceRoot }),
            JSON.stringify({ type: "session_info", name: "Pi Worklog Calendar" }),
            JSON.stringify({
              type: "message",
              id: "p1",
              parentId: null,
              timestamp: "2025-01-02T00:02:00.000Z",
              message: { role: "user", content: "Generate RFC 5545 iCal feed" },
            }),
            JSON.stringify({
              type: "message",
              id: "p2",
              parentId: "p1",
              timestamp: "2025-01-02T00:02:10.000Z",
              message: {
                role: "assistant",
                model: "pi-fast",
                content: "Added 75-octet UTF-8 line folding.",
              },
            }),
          ].join("\n"),
        );

        const cursorDir = path.join(tempRoot, "cursor", "ws-1");
        yield* fs.makeDirectory(cursorDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(cursorDir, "workspace.json"),
          JSON.stringify({ folder: workspaceRoot }),
        );
        writeCursorVscdb(path.join(cursorDir, "state.vscdb"));

        const opencodeDir = path.join(tempRoot, "opencode");
        yield* fs.makeDirectory(opencodeDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(opencodeDir, "opencode-ses-1.json"),
          JSON.stringify({
            info: {
              id: "opencode-ses-1",
              directory: workspaceRoot,
              title: "OpenCode RepoMonitor",
              model: "anthropic/claude-sonnet-4",
              time: { created: 1735776300000, updated: 1735776320000 },
            },
            messages: [
              {
                id: "oc-m1",
                role: "user",
                text: "Add cooldown guard to RepoMonitor",
                time: { created: 1735776301000 },
              },
              {
                id: "oc-m2",
                role: "assistant",
                text: "Implemented deterministic dedupeKey and hourly rate limit.",
                time: { created: 1735776315000 },
              },
            ],
          }),
        );

        const antigravityDir = path.join(tempRoot, "antigravity", "ag-ses-1");
        yield* fs.makeDirectory(antigravityDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(antigravityDir, "metadata.json"),
          JSON.stringify({
            conversationId: "ag-ses-1",
            workspacePath: workspaceRoot,
            title: "Antigravity Artifact Bridge",
            model: "gemini-2.5-pro",
          }),
        );
        yield* fs.writeFileString(
          path.join(antigravityDir, "transcript.jsonl"),
          [
            JSON.stringify({
              step_index: 1,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              created_at: "2025-01-02T00:06:00.000Z",
              content: "<USER_REQUEST>Build sandboxed artifact bridge</USER_REQUEST>",
            }),
            JSON.stringify({
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              created_at: "2025-01-02T00:06:10.000Z",
              content: "Added userActivation check and 16 KiB state cap.",
            }),
          ].join("\n"),
        );

        const roots: ExtendedAgentSessionScanner.ExtendedScannerRoots = {
          claudeDir,
          codexDir,
          piDir,
          cursorWorkspaceStorageDir: path.join(tempRoot, "cursor"),
          opencodeStorageDir: opencodeDir,
          antigravityDir: path.join(tempRoot, "antigravity"),
        };

        const scanResult = yield* service.scanAll({ roots });
        expect(scanResult.candidates).toHaveLength(1);
        const candidate = scanResult.candidates[0];
        expect(candidate?.sources).toEqual([
          "claudeAgent",
          "codex",
          "pi",
          "cursor",
          "opencode",
          "antigravity",
        ]);
        expect(candidate?.threadCount).toBe(6);
        expect(candidate?.messageCount).toBe(12);
        expect(candidate?.ruleFileCount).toBe(2);
        expect(candidate?.alreadyImported).toBe(false);
        expect(scanResult.diagnosticsSummary.skippedCount).toBeGreaterThanOrEqual(2);

        const importSelected = service.importSelected(
          { workspaceRoot, includeRules: true, generateHandoff: true },
          { roots },
        );
        const emptyImport = yield* service.importSelected(
          { workspaceRoot, sessionIds: ["missing-session"] },
          { roots },
        );
        expect(emptyImport.importedCount).toBe(0);
        expect(emptyImport.instructionsMd).toBeNull();
        expect(Option.isNone(yield* projects.getByWorkspaceRoot(workspaceRoot))).toBe(true);

        const [firstImport, concurrentImport] = yield* Effect.all(
          [importSelected, importSelected],
          {
            concurrency: 2,
          },
        );
        const [importResult, duplicateResult] =
          firstImport.importedCount > 0
            ? [firstImport, concurrentImport]
            : [concurrentImport, firstImport];
        const project = Option.getOrThrow(yield* projects.getByWorkspaceRoot(workspaceRoot));

        expect(project.title).toBe("t3-project");
        expect((yield* projects.listShells()).map((shell) => shell.id)).toEqual([project.id]);
        expect(duplicateResult.importedCount).toBe(0);
        expect(duplicateResult.duplicateCount).toBe(6);
        expect(duplicateResult.skippedCount).toBe(0);
        expect(duplicateResult.existingThreads).toEqual(
          importResult.threads.map(({ threadId, title }) => ({ threadId, title })),
        );
        expect(importResult.importedCount).toBe(6);
        expect(importResult.skippedCount).toBe(0);
        expect(importResult.duplicateCount).toBe(0);
        expect(importResult.threads).toHaveLength(6);
        expect(importResult.threads.map((t) => t.source)).toEqual([
          "claudeAgent",
          "codex",
          "pi",
          "cursor",
          "opencode",
          "antigravity",
        ]);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        for (const thread of importResult.threads) {
          expect(thread.threadId).toBe(`import-unified:${thread.source}:${thread.sessionId}`);
          expect(thread.messages).toHaveLength(2);
          expect(thread.handoffSummary).toContain(thread.sessionId);
          const persisted = yield* projections.getThreadRecords(thread.threadId, [
            "messages",
            "turnItems",
          ]);
          expect(persisted.thread.projectId).toBe(project.id);
          expect(persisted.thread.historyOrigin).toBe("v1_import");
          const shell = yield* projections.getThreadShell(thread.threadId);
          // What the transcript recorded, not the next-turn default the thread starts with.
          expect(shell?.lastExecution).toEqual({
            providerInstanceId: thread.source,
            driver: thread.source,
            model: thread.model,
            source: "import",
          });
          if (thread.source === "codex") {
            expect(thread.model).toBeNull();
            expect(persisted.thread.modelSelection.model).toBe(
              DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("codex")] ?? DEFAULT_MODEL,
            );
            expect(shell?.latestRunId).toBeNull();
          }
          expect(persisted.messages.map((m) => `${m.role}:${m.text}`)).toEqual(
            thread.messages.map((m) => `${m.role}:${m.text}`),
          );
          expect(persisted.turnItems.find((item) => item.type === "system_notice")).toMatchObject({
            message: thread.handoffSummary,
          });
        }

        expect(importResult.instructionsMd).toContain("## AGENTS.md");
        expect(importResult.instructionsMd).toContain("> Merged from: `AGENTS.md`, `CLAUDE.md`");
        expect(importResult.instructionsMd).toContain(
          "## .cursor/rules/testing.mdc: Vitest Effect rules",
        );

        expect(importResult.handoffMarkdown).toContain("# Context Handoff:");
        expect(importResult.handoffMarkdown).toContain("[claudeAgent] MetaProject Schema Design");
        expect(importResult.handoffMarkdown).toContain("[antigravity] Antigravity Artifact Bridge");

        const reasonMap = new Map(
          importResult.diagnosticsSummary.byReason.map((r) => [r.reason, r.count]),
        );
        expect(reasonMap.get("invalid_jsonl_line")).toBe(1);
        expect(reasonMap.get("empty_message")).toBe(1);
        expect(reasonMap.get("duplicate_rule")).toBe(1);

        const scanAfterImport = yield* service.scanAll({ roots });
        expect(scanAfterImport.candidates[0]?.alreadyImported).toBe(true);

        const shellsBefore = yield* Effect.forEach(importResult.threads, (thread) =>
          projections.getThreadShell(thread.threadId),
        );
        const duplicateImport = yield* service.importSelected({ workspaceRoot }, { roots });
        expect(duplicateImport.importedCount).toBe(0);
        expect(duplicateImport.duplicateCount).toBe(6);
        expect(
          (yield* Effect.forEach(importResult.threads, (thread) =>
            projections.getThreadShell(thread.threadId),
          )).map((shell) => shell?.lastExecution),
        ).toEqual(shellsBefore.map((shell) => shell?.lastExecution));
        const codexThreadId = ThreadId.make("import-unified:codex:codex-ses-1");
        const recentCodexThreadId = ThreadId.make("import:codex:codex-ses-1");
        const forcedCopy = yield* service.importSelected(
          { workspaceRoot, sources: ["codex"], forceReimport: true },
          { roots },
        );
        const copiedCodexThreadId = ThreadId.make("import-unified:codex:codex-ses-1:2");
        expect(forcedCopy.threads[0]?.threadId).toBe(copiedCodexThreadId);
        const originalCodex = yield* projections.getThreadRecords(codexThreadId, ["messages"]);
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("recent-codex-import:created"),
              type: "thread.created",
              threadId: recentCodexThreadId,
              occurredAt: originalCodex.thread.createdAt,
              payload: {
                ...originalCodex.thread,
                id: recentCodexThreadId,
                lineage: { ...originalCodex.thread.lineage, rootThreadId: recentCodexThreadId },
              },
            },
          ],
        });
        const desktopTitle = "Codex で付けた名前 📝";
        {
          using db = new NodeSqlite.DatabaseSync(path.join(codexDir, "state_5.sqlite"));
          db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT)");
          db.prepare("INSERT INTO threads VALUES (?, ?)").run("codex-ses-1", desktopTitle);
        }
        const secondImport = yield* service.importSelected({ workspaceRoot }, { roots });
        expect(secondImport.importedCount).toBe(0);
        expect(secondImport.duplicateCount).toBe(6);
        const renamedCodex = yield* projections.getThreadRecords(codexThreadId, ["messages"]);
        expect(renamedCodex.thread).toEqual({ ...originalCodex.thread, title: desktopTitle });
        expect(renamedCodex.messages).toEqual(originalCodex.messages);
        const renamedRecentCodex = yield* projections.getThreadRecords(recentCodexThreadId, []);
        expect(renamedRecentCodex.thread.title).toBe(desktopTitle);
        const renamedCopy = yield* projections.getThreadRecords(copiedCodexThreadId, []);
        expect(renamedCopy.thread.title).toBe(desktopTitle);

        const localTitle = "T3CodeJP で付けた名前";
        yield* sink.write({
          events: [
            {
              id: EventId.make("codex-import:manual-rename"),
              type: "thread.metadata-updated",
              threadId: codexThreadId,
              occurredAt: renamedCodex.thread.updatedAt,
              payload: { ...renamedCodex.thread, title: localTitle, titleRenamed: true },
            },
          ],
        });
        yield* service.importSelected({ workspaceRoot, sources: ["codex"] }, { roots });
        const manuallyRenamed = yield* projections.getThreadRecords(codexThreadId, []);
        expect(manuallyRenamed.thread.title).toBe(localTitle);
        {
          using db = new NodeSqlite.DatabaseSync(path.join(codexDir, "state_5.sqlite"));
          db.prepare("UPDATE threads SET name = NULL WHERE id = ?").run("codex-ses-1");
        }
        yield* service.importSelected({ workspaceRoot, sources: ["codex"] }, { roots });
        const copyWithoutSavedName = yield* projections.getThreadRecords(copiedCodexThreadId, []);
        expect(copyWithoutSavedName.thread.title).toBe(desktopTitle);

        const selectiveReimport = yield* service.importSelected(
          {
            workspaceRoot,
            sources: ["cursor", "antigravity"],
            sessionIds: ["ag-ses-1"],
            forceReimport: true,
          },
          { roots },
        );
        expect(selectiveReimport.importedCount).toBe(1);
        expect(selectiveReimport.threads[0]?.sessionId).toBe("ag-ses-1");
        expect(selectiveReimport.threads[0]?.threadId).toBe(
          "import-unified:antigravity:ag-ses-1:2",
        );

        const codexTranscript = yield* fs.readFileString(
          path.join(codexDir, "rollout-codex-1.jsonl"),
        );
        yield* fs.writeFileString(path.join(codexDir, "copied-rollout.jsonl"), codexTranscript);
        yield* fs.writeFileString(
          path.join(codexDir, "distinct-rollout.jsonl"),
          codexTranscript.replace('"codex-ses-1"', '"codex-ses-2"'),
        );
        const sameMessages = yield* service.importSelected(
          { workspaceRoot, sources: ["codex"] },
          { roots },
        );
        expect(sameMessages.threads.map((thread) => thread.sessionId)).toEqual(["codex-ses-2"]);
        expect(sameMessages.existingThreads).toEqual([
          { threadId: "import-unified:codex:codex-ses-1", title: "Implement Oxlint no-io rule" },
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails an import instead of reporting threads it could not save", () =>
    Effect.gen(function* () {
      const service = yield* UnifiedImportService.UnifiedImportService;
      const error = yield* Effect.flip(
        service.importSelected({ workspaceRoot: "/workspace/none" }),
      );
      expect(error.operation).toBe("import");
    }).pipe(
      Effect.provide(
        UnifiedImportService.layer.pipe(
          Layer.provideMerge(ExtendedAgentSessionScanner.layer()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
