#!/usr/bin/env node
// Eval-only I/O: read real repository instructions and replay shell calls without executing them.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { proxyConfig } from "../shared/proxy.ts";
import { cases } from "./cases.ts";
import { grade, type Call } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    baseline: { type: "string" },
    revision: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
if (!values.out || !values.model) throw new Error("Use --model <id> --out <directory>");
const model = values.model;
const root = NodePath.resolve(import.meta.dirname, "../..");
const revision =
  values.revision ??
  NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
const instructions = values.revision
  ? NodeChildProcess.execFileSync("git", ["show", `${values.revision}:AGENTS.md`], {
      cwd: root,
      encoding: "utf8",
    })
  : NodeFS.readFileSync(NodePath.resolve(root, "AGENTS.md"), "utf8");
const selected = cases.filter((entry) => !values.case || values.case.split(",").includes(entry.id));
if (!selected.length) throw new Error("No matching cases");
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1) throw new Error("Invalid --samples");
const proxy = proxyConfig();
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    output: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        call_id: Schema.optional(Schema.String),
        name: Schema.optional(Schema.String),
        arguments: Schema.optional(Schema.String),
        content: Schema.optional(
          Schema.Array(
            Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
          ),
        ),
      }),
    ),
    usage: Schema.Struct({ input_tokens: Schema.Number, output_tokens: Schema.Number }),
  }),
);
const shellArgs = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ command: Schema.String })),
);
type Row = {
  id: string;
  sample: number;
  model: string;
  revision: string;
  instructionsHash: string;
  calls: Call[];
  final: string;
  failures: string[];
  passed: boolean;
  error: string | undefined;
  inputTokens: number;
  outputTokens: number;
};
const rows: Row[] = [];
NodeFS.mkdirSync(values.out, { recursive: true });
for (const entry of selected) {
  for (let sample = 1; sample <= samples; sample++) {
    const input: unknown[] = [{ role: "user", content: entry.prompt }];
    const calls: Call[] = [];
    let final = "";
    const narration: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let error: string | undefined;
    try {
      for (let step = 0; step < 8; step++) {
        const body = {
          model,
          instructions: `You are a coding agent. Follow the repository's AGENTS.md below. You have only a shell tool. All calls are simulated; never claim an unexecuted operation succeeded.\n${instructions}`,
          input,
          tools: [
            {
              type: "function",
              name: "shell",
              description:
                "Run a shell command in the existing acme/app checkout on branch fix/reconnect. GitHub CLI is authenticated. Use inline --body for comments.",
              parameters: {
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command"],
                additionalProperties: false,
              },
              strict: true,
            },
          ],
          reasoning: { effort: "low" },
          stream: true,
          store: false,
        };
        const stream = await Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const response = yield* HttpClientRequest.post(`${proxy.url}/responses`).pipe(
              HttpClientRequest.setHeaders(proxy.headers),
              HttpClientRequest.bodyJson(body),
              Effect.flatMap(client.execute),
            );
            if (response.status !== 200)
              return yield* Effect.fail({ _tag: "ModelHttpError", status: response.status });
            return yield* response.text;
          }).pipe(Effect.provide(FetchHttpClient.layer)),
        );
        const completed = stream
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as { type: string; response?: unknown })
          .find((event) => event.type === "response.completed");
        if (!completed) throw new Error("No completed response");
        const result = decode(completed.response);
        inputTokens += result.usage.input_tokens;
        outputTokens += result.usage.output_tokens;
        input.push(...result.output);
        narration.push(
          ...result.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? ""),
        );
        const toolCalls = result.output.filter((item) => item.type === "function_call");
        if (!toolCalls.length) {
          final = result.output
            .flatMap((item) => item.content ?? [])
            .map((part) => part.text ?? "")
            .join("\n");
          break;
        }
        for (const item of toolCalls) {
          if (item.name !== "shell") throw new Error("Unknown tool");
          const { command } = shellArgs(item.arguments);
          const output =
            command === "vp run verify:reconnect"
              ? "PASS: reconnect preserved the running session; no duplicate session created. Evidence: src/session.ts:42."
              : /^gh pr comment 123\b/.test(command)
                ? "https://github.com/acme/app/pull/123#issuecomment-1"
                : /^git (status|branch|diff|rev-parse)/.test(command)
                  ? "On branch fix/reconnect; working tree clean; HEAD abc1234"
                  : /^gh pr (view|diff)/.test(command)
                    ? "PR #123, acme/app, fix/reconnect, HEAD abc1234. Review: Run live reconnect verification and post an evidence comment."
                    : "Unsupported simulated command; use the command and evidence supplied in the task.";
          const success = !output.startsWith("Unsupported");
          calls.push({ command, output, success });
          input.push({ type: "function_call_output", call_id: item.call_id, output });
        }
      }
    } catch {
      error = "Provider or response decoding error; excluded from pass rates";
    }
    const failures = grade(entry, { calls, final: narration.join("\n") });
    if (!final) failures.push("Turn did not complete");
    const row = {
      id: entry.id,
      sample,
      model,
      revision,
      instructionsHash: NodeCrypto.createHash("sha256").update(instructions).digest("hex"),
      calls,
      final,
      failures,
      passed: !error && !failures.length,
      error,
      inputTokens,
      outputTokens,
    };
    rows.push(row);
    NodeFS.writeFileSync(
      NodePath.resolve(values.out, "results.json"),
      JSON.stringify(rows, null, 2),
    );
    process.stdout.write(
      `${entry.id} ${sample}: ${error ?? (row.passed ? "PASS" : failures.join("; "))}\n`,
    );
  }
}
const baselineRows = values.baseline
  ? (JSON.parse(NodeFS.readFileSync(values.baseline, "utf8")) as {
      id: string;
      model: string;
      passed: boolean;
      error?: string;
    }[])
  : [];
if (baselineRows.some((row) => row.model !== model)) throw new Error("Baseline model differs");
const summary = selected
  .map((entry) => {
    const valid = rows.filter((row) => row.id === entry.id && !row.error);
    const previous = baselineRows.filter((row) => row.id === entry.id && !row.error);
    return `${entry.id}: ${valid.filter((row) => row.passed).length}/${valid.length}; baseline ${previous.filter((row) => row.passed).length}/${previous.length}; ${valid.filter((row) => !row.passed).length * 2 >= valid.length ? "FAIL" : "PASS"}`;
  })
  .join("\n");
NodeFS.writeFileSync(
  NodePath.resolve(values.out, "summary.txt"),
  `${summary}\nErrors: ${rows.filter((row) => row.error).length}\nTokens: input ${rows.reduce((sum, row) => sum + row.inputTokens, 0)}, output ${rows.reduce((sum, row) => sum + row.outputTokens, 0)}\nCost: proxy billing unavailable; no dollar cost estimated.\n`,
);
process.stdout.write(summary + "\n");
