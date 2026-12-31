// oxlint-disable effecttsgo/node-builtin-import -- Runs workflow steps in child processes from copied checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parse } from "yaml";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

type Mapping = Readonly<Record<string, unknown>>;

interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Mapping;
  readonly with?: Mapping;
}

interface Job {
  readonly if?: string;
  readonly needs?: string | ReadonlyArray<string>;
  readonly env?: Mapping;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly steps?: ReadonlyArray<Step>;
  readonly uses?: string;
  readonly with?: Mapping;
  readonly secrets?: Mapping | "inherit";
}

interface CallParameter {
  readonly required?: boolean;
  readonly default?: unknown;
}

export interface Workflow {
  readonly on?: {
    readonly workflow_call?: {
      readonly inputs?: Readonly<Record<string, CallParameter>>;
      readonly secrets?: Readonly<Record<string, CallParameter>>;
    };
  };
  readonly jobs: Readonly<Record<string, Job>>;
}

export function parseWorkflow(text: string): Workflow {
  const workflow = parse(text) as { readonly jobs?: unknown } | null;
  if (typeof workflow?.jobs !== "object" || workflow.jobs === null) {
    throw new Error("A workflow needs a jobs mapping.");
  }
  return workflow as Workflow;
}

export function readWorkflow(file: string): string {
  return NodeFS.readFileSync(NodePath.join(repoRoot, ".github/workflows", file), "utf8");
}

function jobOf(workflow: Workflow, jobId: string): Job {
  const job = workflow.jobs[jobId];
  if (!job) throw new Error(`The workflow has no ${jobId} job.`);
  return job;
}

// The job's own `git sparse-checkout set`, so a step runs against exactly the files it checks out.
function checkoutFilter(job: Job): (path: string) => boolean {
  const command = (job.steps ?? [])
    .map((step) => /git sparse-checkout set (--cone|--no-cone) ([^\n]+)/.exec(step.run ?? ""))
    .find((match) => match !== null);
  if (!command) throw new Error("The job has no sparse checkout.");
  const patterns = command[2]!
    .trim()
    .split(/\s+/)
    .map((pattern) => pattern.replace(/^'|'$/g, ""));
  if (command[1] === "--no-cone") {
    if (
      patterns[0] !== "/*" ||
      !patterns.slice(1).every((pattern) => /^!\/[^*]+\/$/.test(pattern))
    ) {
      throw new Error(`Unsupported sparse checkout patterns: ${patterns.join(" ")}`);
    }
    const excluded = patterns.slice(1).map((pattern) => pattern.slice(2));
    return (path) => !excluded.some((directory) => path.startsWith(directory));
  }
  // Cone mode: each directory recursively, plus the files directly inside each of its ancestors.
  const ancestors = new Set(
    patterns.flatMap((directory) =>
      directory.split("/").map((_, index, parts) => parts.slice(0, index).join("/")),
    ),
  );
  return (path) =>
    patterns.some((directory) => path.startsWith(`${directory}/`)) ||
    ancestors.has(NodePath.posix.dirname(path) === "." ? "" : NodePath.posix.dirname(path));
}

/** Rebuilds the job's checkout from tracked and untracked files, with no node_modules anywhere. */
export function copyJobCheckout(workflow: Workflow, jobId: string, targetRoot: string): void {
  const included = checkoutFilter(jobOf(workflow, jobId));
  // Untracked files count too, so a run before commit checks what the commit would check out.
  const files = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  for (const path of files.split("\0")) {
    const sourcePath = NodePath.resolve(repoRoot, path);
    if (
      !path ||
      !included(path) ||
      !NodeFS.statSync(sourcePath, { throwIfNoEntry: false })?.isFile()
    ) {
      continue;
    }
    const destinationPath = NodePath.resolve(targetRoot, path);
    NodeFS.mkdirSync(NodePath.dirname(destinationPath), { recursive: true });
    NodeFS.copyFileSync(sourcePath, destinationPath);
  }
  for (let directory = targetRoot; ; directory = NodePath.dirname(directory)) {
    if (NodeFS.existsSync(NodePath.join(directory, "node_modules"))) {
      throw new Error(`A pre-install checkout found node_modules above ${targetRoot}.`);
    }
    if (NodePath.dirname(directory) === directory) break;
  }
}

const UNSET_CONTEXTS = /^(vars|secrets|inputs)\.[\w-]+$/;
const STEP_OUTPUT = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/;

/**
 * Resolves `${{ }}` the way the runner would for the given values. An unset variable, secret,
 * or input is empty, as on GitHub. Any other expression must appear in `values`; this is not an
 * expression evaluator.
 */
export function resolveExpression(
  value: unknown,
  values: Readonly<Record<string, string>>,
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): string {
  return String(value).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression: string) => {
    if (Object.hasOwn(values, expression)) return values[expression]!;
    if (UNSET_CONTEXTS.test(expression)) return "";
    const output = STEP_OUTPUT.exec(expression);
    if (output) return outputs[output[1]!]?.[output[2]!] ?? "";
    throw new Error(`Give \${{ ${expression} }} a fixture value; it cannot be evaluated here.`);
  });
}

const CONDITION_TOKEN = /'(?:[^']|'')*'|\|\||&&|==|!=|!|\(|\)|[\w.-]+/g;
const STATUS_FUNCTIONS = ["always", "success", "failure", "cancelled"];

/**
 * An `if:` built from `||`, `&&`, `!`, `==`, `!=`, parentheses, literals, the status functions
 * of an uncancelled run, and what {@link resolveExpression} reads. Anything else throws.
 */
function condition(
  text: string,
  values: Readonly<Record<string, string>>,
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>>,
  status: { readonly success: boolean; readonly failure: boolean },
): boolean {
  const expression = text.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const tokens = expression.match(CONDITION_TOKEN) ?? [];
  if (tokens.join("").replace(/\s+/g, "") !== expression.replace(/\s+/g, "")) {
    throw new Error(`Unsupported condition: ${text}`);
  }
  // Without a status function, GitHub runs only when everything before succeeded.
  const explicit = tokens.some(
    (token, index) => STATUS_FUNCTIONS.includes(token) && tokens[index + 1] === "(",
  );
  let position = 0;
  const truthy = (value: string | boolean) => (typeof value === "boolean" ? value : value !== "");
  const expect = (token: string) => {
    if (tokens[position++] !== token) throw new Error(`Unsupported condition: ${text}`);
  };
  const primary = (): string | boolean => {
    const token = tokens[position++];
    if (token === undefined) throw new Error(`Unsupported condition: ${text}`);
    if (token === "(") {
      const value = or();
      expect(")");
      return value;
    }
    const literal = /^'((?:[^']|'')*)'$/.exec(token);
    if (literal) return literal[1]!.replaceAll("''", "'");
    if (token === "true" || token === "false") return token === "true";
    if (tokens[position] === "(") {
      expect("(");
      expect(")");
      if (token === "always") return true;
      if (token === "cancelled") return false;
      if (token === "success") return status.success;
      if (token === "failure") return status.failure;
      throw new Error(`Unsupported function ${token}() in condition: ${text}`);
    }
    return resolveExpression(`\${{ ${token} }}`, values, outputs);
  };
  const comparison = (): string | boolean => {
    const left = primary();
    const operator = tokens[position];
    if (operator !== "==" && operator !== "!=") return left;
    position++;
    // GitHub compares strings case-insensitively.
    const equal = String(left).toLowerCase() === String(primary()).toLowerCase();
    return operator === "==" ? equal : !equal;
  };
  const not = (): string | boolean => {
    if (tokens[position] !== "!") return comparison();
    position++;
    return !truthy(not());
  };
  const and = (): string | boolean => {
    let value = not();
    while (tokens[position] === "&&") {
      position++;
      const right = not();
      if (truthy(value)) value = right;
    }
    return value;
  };
  const or = (): string | boolean => {
    let value = and();
    while (tokens[position] === "||") {
      position++;
      const right = and();
      if (!truthy(value)) value = right;
    }
    return value;
  };
  const value = or();
  if (position !== tokens.length) throw new Error(`Unsupported condition: ${text}`);
  return truthy(value) && (explicit || status.success);
}

/**
 * Whether GitHub starts the job, from its `if:` and `values`, which must give every
 * `needs.<job>.result` and anything else the condition reads.
 */
export function jobRuns(
  workflow: Workflow,
  jobId: string,
  values: Readonly<Record<string, string>>,
): boolean {
  const job = jobOf(workflow, jobId);
  const needs = [job.needs ?? []].flat();
  // A job sees only the jobs it needs directly; reading another one fails.
  const visible = Object.fromEntries(
    Object.entries(values).filter(([name]) => {
      const needed = /^needs\.([\w-]+)\./.exec(name)?.[1];
      return needed === undefined || needs.includes(needed);
    }),
  );
  const results = needs.map((needed) =>
    resolveExpression(`\${{ needs.${needed}.result }}`, visible),
  );
  return condition(
    String(job.if ?? "success()"),
    visible,
    {},
    {
      success: results.every((result) => result === "success"),
      failure: results.includes("failure"),
    },
  );
}

export type StepFailure = {
  readonly step: string;
  /** `rejected` is a specification Error; `broken` is anything else, such as a load failure. */
  readonly kind: "rejected" | "broken";
  readonly message: string;
};

export interface JobRun {
  readonly outputs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Named steps whose `if:` was false. */
  readonly skipped: ReadonlyArray<string>;
  /** Environment names a github-script step read that neither the job nor the step sets. */
  readonly unmappedReads: ReadonlyArray<string>;
  /** The job's `outputs:` as later jobs read them, when every step passed. */
  readonly jobOutputs?: Readonly<Record<string, string>>;
  readonly failure?: StepFailure;
}

// Runs the step's own script the way actions/github-script does: an async function body with
// `require` resolving from the workspace. Only the GitHub API and `context` are stubs.
const GITHUB_SCRIPT_DRIVER = `
const AsyncFunction = (async () => {}).constructor;
const { github, context } = require(process.argv[2]);
const outputs = {};
const reads = new Set();
const core = {
  setOutput: (name, value) => { outputs[name] = typeof value === "string" ? value : JSON.stringify(value); },
  notice: () => {},
  info: () => {},
};
// Node's own reads, such as its module loader's, come from node: frames and are not the script's.
// Frame 3 is the reader: 0 is the message, 1 fromNode, 2 the trap.
const fromNode = () => /^\\s+at (?:.* \\()?node:/.test(new Error().stack.split("\\n")[3] ?? "");
const env = process.env;
process.env = new Proxy(env, {
  get: (target, name) => {
    if (typeof name === "string" && !fromNode()) reads.add(name);
    return target[name];
  },
});
const report = (error) => process.stdout.write(JSON.stringify({ outputs, reads: [...reads], error }));
new AsyncFunction("require", "github", "context", "core", process.argv[1])(require, github, context, core).then(
  () => report(undefined),
  (error) => report({ name: error.name, code: error.code, message: error.message }),
);`;

// Node's report of an uncaught error, as a run step that calls `node -e` prints it.
const NODE_ERROR = /^(\w*Error)(?: \[(\w+)\])?: (.*)$/m;

function failure(
  step: string,
  error: { readonly name: string; readonly code?: unknown; readonly message: string },
): StepFailure {
  const rejected = error.name === "Error" && error.code === undefined;
  return {
    step,
    kind: rejected ? "rejected" : "broken",
    message: rejected ? error.message : `${error.name}: ${error.message}`,
  };
}

/**
 * Runs the named steps of a job, in order, from a checkout made by {@link copyJobCheckout}.
 * github-script steps run their workflow script; run steps run under bash. A step whose `if:` is
 * false is skipped. Other steps and job-level `uses:` are out of scope.
 */
export function runJobSteps({
  workflow,
  job: jobId,
  steps,
  checkoutRoot,
  values,
  githubStub,
}: {
  readonly workflow: Workflow;
  readonly job: string;
  readonly steps: ReadonlyArray<string>;
  readonly checkoutRoot: string;
  readonly values: Readonly<Record<string, string>>;
  /** A CommonJS module exporting the `github` and `context` the script receives. */
  readonly githubStub: string;
}): JobRun {
  const job = jobOf(workflow, jobId);
  const outputs: Record<string, Record<string, string>> = {};
  const skipped: string[] = [];
  const unmappedReads = new Set<string>();
  const ambient = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };
  const failed = (failure: StepFailure): JobRun => ({
    outputs,
    skipped,
    unmappedReads: [...unmappedReads].sort(),
    failure,
  });
  for (const id of steps) {
    const step = job.steps?.find((candidate) => candidate.id === id);
    if (!step) throw new Error(`The ${jobId} job has no ${id} step.`);
    // Every step before this one passed; a failure ends the run.
    const status = { success: true, failure: false };
    if (step.if !== undefined && !condition(String(step.if), values, outputs, status)) {
      skipped.push(id);
      continue;
    }
    const mapped = { ...job.env, ...step.env };
    const env = Object.fromEntries(
      Object.entries(mapped).map(([name, value]) => [
        name,
        resolveExpression(value, values, outputs),
      ]),
    );
    if (step.uses?.startsWith("actions/github-script@")) {
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["-e", GITHUB_SCRIPT_DRIVER, String(step.with?.script ?? ""), githubStub],
        { cwd: checkoutRoot, encoding: "utf8", env: { ...ambient, ...env } },
      );
      if (result.status !== 0) return failed(failure(id, crashOf(result)));
      const report = JSON.parse(result.stdout) as {
        readonly outputs: Record<string, string>;
        readonly reads: ReadonlyArray<string>;
        readonly error?: {
          readonly name: string;
          readonly code?: unknown;
          readonly message: string;
        };
      };
      outputs[id] = report.outputs;
      for (const name of report.reads) {
        if (!Object.hasOwn(mapped, name) && !Object.hasOwn(ambient, name)) unmappedReads.add(name);
      }
      if (report.error) return failed(failure(id, report.error));
    } else if (step.run !== undefined) {
      const result = NodeChildProcess.spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
        { cwd: checkoutRoot, encoding: "utf8", env: { ...ambient, ...env } },
      );
      if (result.status !== 0) return failed(failure(id, crashOf(result)));
      outputs[id] = {};
    } else {
      throw new Error(`The ${id} step is neither github-script nor a run step.`);
    }
  }
  const jobOutputs = Object.fromEntries(
    Object.entries(job.outputs ?? {}).map(([name, value]) => [
      name,
      resolveExpression(value, values, outputs),
    ]),
  );
  return { outputs, skipped, unmappedReads: [...unmappedReads].sort(), jobOutputs };
}

function crashOf(result: NodeChildProcess.SpawnSyncReturns<string>) {
  const reported = NODE_ERROR.exec(result.stderr);
  return reported
    ? { name: reported[1]!, code: reported[2], message: reported[3]! }
    : { name: "ExitError", message: `exited with ${result.status}: ${result.stderr.trim()}` };
}

const STEP_OUTPUTS = /steps\.([\w-]+)\.outputs\.([\w-]+)/g;

/**
 * Output and result references, in any job, to a step it does not define or a job it does not need.
 * GitHub reads them as empty, so a typo silently drops the value.
 */
export function undefinedReferences(workflow: Workflow): ReadonlyArray<string> {
  const undefinedReferences = new Set<string>();
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const text = JSON.stringify(job);
    const steps = new Set((job.steps ?? []).map((step) => step.id));
    for (const [reference, step] of text.matchAll(STEP_OUTPUTS)) {
      if (!steps.has(step)) undefinedReferences.add(`${reference} (${jobId} has no ${step} step)`);
    }
    const needs = [job.needs ?? []].flat();
    for (const [reference, needed] of text.matchAll(
      /needs\.([\w-]+)\.(?:outputs\.[\w-]+|result)/g,
    )) {
      if (!needs.includes(needed!)) {
        undefinedReferences.add(`${reference} (${jobId} does not need ${needed})`);
      }
    }
  }
  return [...undefinedReferences].sort();
}

/**
 * {@link undefinedReferences}, every `steps.<id>.outputs.<name>` in the job for a step that
 * ran, and every `needs.<job>.outputs.<name>` elsewhere in the workflow, that nothing produces.
 * A defined step that did not run is not judged.
 */
export function danglingReferences(
  workflow: Workflow,
  jobId: string,
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ReadonlyArray<string> {
  const job = jobOf(workflow, jobId);
  const dangling = new Set(undefinedReferences(workflow));
  for (const [, step, name] of JSON.stringify(job).matchAll(STEP_OUTPUTS)) {
    const produced = outputs[step!];
    if (produced && !Object.hasOwn(produced, name!)) dangling.add(`steps.${step}.outputs.${name}`);
  }
  for (const [otherId, other] of Object.entries(workflow.jobs)) {
    if (otherId === jobId) continue;
    for (const [, needed, name] of JSON.stringify(other).matchAll(
      /needs\.([\w-]+)\.outputs\.([\w-]+)/g,
    )) {
      if (needed === jobId && !Object.hasOwn(job.outputs ?? {}, name!)) {
        dangling.add(`needs.${jobId}.outputs.${name} (${otherId})`);
      }
    }
  }
  return [...dangling].sort();
}

export interface ModuleReference {
  readonly path: string;
  /** Exports the script reads from the module; empty when it only runs or loads the file. */
  readonly members: ReadonlyArray<string>;
}

const REPOSITORY_SCRIPT = /^(?:\.github|apps|infra|packages|scripts)\/[\w./-]+$/;
const names = (list: string, separator: RegExp) =>
  list.split(",").map((name) => name.split(separator)[0]!.trim());

/**
 * Repository files a workflow or action loads through `require`, `import`, or `node <file>`, with
 * the exports its inline scripts use. Dependencies under node_modules exist only after install.
 */
export function moduleReferences(text: string): ReadonlyArray<ModuleReference> {
  const references: ModuleReference[] = [];
  const add = (path: string, members: ReadonlyArray<string> = []) => {
    if (!path.includes("node_modules/")) references.push({ path, members });
  };
  const required = /require\(["']\.\/([^"']+)["']\)/.source;
  for (const [, list, path] of text.matchAll(
    new RegExp(`const \\{([^}]+)\\} = ${required}`, "g"),
  )) {
    add(path!, names(list!, /:/));
  }
  for (const [, variable, path] of text.matchAll(new RegExp(`const (\\w+) = ${required}`, "g"))) {
    add(
      path!,
      [...text.matchAll(new RegExp(`\\b${variable}\\.(\\w+)\\(`, "g"))].map((match) => match[1]!),
    );
  }
  for (const [, path, member] of text.matchAll(new RegExp(`${required}\\.(\\w+)`, "g"))) {
    add(path!, [member!]);
  }
  for (const [, list, path] of text.matchAll(/import \{([^}]+)\} from ["']\.\/([^"']+)["']/g)) {
    add(path!, names(list!, / as /));
  }
  for (const [, path] of text.matchAll(/\bnode (?:-[-\w=]+ )*(\S+\.(?:cjs|mjs|js|ts))\b/g)) {
    if (REPOSITORY_SCRIPT.test(path!)) add(path!);
  }
  return references;
}

/** Inputs and secrets a reusable-workflow call passes that its callee does not declare, or omits. */
export function reusableCallMismatches(
  workflows: Readonly<Record<string, Workflow>>,
): ReadonlyArray<string> {
  const mismatches: string[] = [];
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const callee = /^\.\/\.github\/workflows\/(.+)$/.exec(job.uses ?? "")?.[1];
      if (!callee) continue;
      const declared = workflows[callee]?.on?.workflow_call;
      if (!declared) {
        mismatches.push(`${file} ${jobId} calls ${callee}, which is not a reusable workflow.`);
        continue;
      }
      const given = { inputs: job.with ?? {}, secrets: job.secrets ?? {} };
      for (const kind of ["inputs", "secrets"] as const) {
        const parameters = declared[kind] ?? {};
        if (kind === "secrets" && given.secrets === "inherit") continue;
        const passed = given[kind] as Mapping;
        for (const name of Object.keys(passed)) {
          if (!Object.hasOwn(parameters, name)) {
            mismatches.push(
              `${file} ${jobId} passes ${kind} ${name}, which ${callee} does not declare.`,
            );
          }
        }
        for (const [name, parameter] of Object.entries(parameters)) {
          if (
            parameter.required &&
            parameter.default === undefined &&
            !Object.hasOwn(passed, name)
          ) {
            mismatches.push(`${file} ${jobId} omits required ${kind} ${name} of ${callee}.`);
          }
        }
      }
    }
  }
  return mismatches;
}
