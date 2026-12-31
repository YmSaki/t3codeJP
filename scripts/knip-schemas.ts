// oxlint-disable effecttsgo/node-builtin-import -- Knip and the TypeScript compiler host use synchronous Node paths.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { Preprocessor } from "knip";
// Knip needs the legacy compiler API, which TypeScript 7 no longer exports.
import ts from "typescript-legacy";

const schemaTypeId = "~effect/Schema/Schema";
const sourceHash = (content: string | Uint8Array) => NodeCrypto.hash("sha256", content);

// A type check takes seconds and gigabytes, and nearly every unused export is a
// schema whose declaration already says so. These forms are schemas whatever
// their arguments; any other form goes to the type checker.
const SCHEMA_VALUES = new Set(["Boolean", "Finite", "Int", "Number", "String", "Unknown"]);
const SCHEMA_CONSTRUCTORS = new Set([
  "Array",
  "Literal",
  "Literals",
  "NullOr",
  "Record",
  "Struct",
  "TaggedStruct",
  "Tuple",
  "Union",
]);
const SCHEMA_CLASSES = new Set(["Class", "TaggedClass", "TaggedError"]);
const SCHEMA_METHODS = new Set(["annotate", "check", "mapFields"]);
const SCHEMA_PIPES = new Set([
  "effect/Schema.brand",
  "effect/Schema.decodeTo",
  "effect/http-api/HttpApiSchema.asFormUrlEncoded",
]);

// Only TypeScript: a JSDoc tag can give a JavaScript declaration another type.
const sources = new Map<string, ts.SourceFile | undefined>();
const parse = (file: string) => {
  if (!sources.has(file)) {
    const text = /\.[cm]?tsx?$/.test(file) ? ts.sys.readFile(file) : undefined;
    sources.set(
      file,
      text === undefined
        ? undefined
        : ts.createSourceFile(file, text, {
            languageVersion: ts.ScriptTarget.Latest,
            jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
          }),
    );
  }
  return sources.get(file);
};

// The module a file imports as this namespace.
const namespaceModule = (source: ts.SourceFile, name: string) => {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (
      bindings &&
      ts.isNamespaceImport(bindings) &&
      bindings.name.text === name &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      return statement.moduleSpecifier.text;
    }
  }
  return undefined;
};

// `Schema.Struct` as "effect/Schema.Struct", whatever the file calls the namespace.
const namespaceMember = (source: ts.SourceFile, node: ts.Expression) =>
  ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
    ? `${namespaceModule(source, node.expression.text)}.${node.name.text}`
    : "";

const schemaMember = (source: ts.SourceFile, node: ts.Expression) => {
  const member = namespaceMember(source, node);
  return member.startsWith("effect/Schema.") ? member.slice("effect/Schema.".length) : undefined;
};

const isSchemaClass = (source: ts.SourceFile, node: ts.ClassDeclaration) => {
  // `class A extends Schema.TaggedError<A>()("A", {})`: the member is below the calls.
  let base = node.heritageClauses?.find(({ token }) => token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0]?.expression;
  while (base && ts.isCallExpression(base)) base = base.expression;
  return base !== undefined && SCHEMA_CLASSES.has(schemaMember(source, base) ?? "");
};

// `Schema.Codec<A>`. Any other annotation can hide the schema type.
const isCodecType = (source: ts.SourceFile, type: ts.TypeNode) =>
  ts.isTypeReferenceNode(type) &&
  ts.isQualifiedName(type.typeName) &&
  ts.isIdentifier(type.typeName.left) &&
  type.typeName.right.text === "Codec" &&
  namespaceModule(source, type.typeName.left.text) === "effect/Schema";

const isNamedExport = (statement: ts.VariableStatement | ts.ClassDeclaration) => {
  const kinds = statement.modifiers?.map(({ kind }) => kind) ?? [];
  return (
    kinds.includes(ts.SyntaxKind.ExportKeyword) && !kinds.includes(ts.SyntaxKind.DefaultKeyword)
  );
};

// Code that runs as the module loads can narrow the type a name has after it:
// top-level statements, and inside a declaration a function called in place, a
// comma expression or a static block.
const runsInline = (node: ts.Node): boolean => {
  if (ts.isClassStaticBlockDeclaration(node)) return true;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return true;
  }
  if (ts.isCallExpression(node)) {
    let callee: ts.Expression = node.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) return true;
  }
  return ts.forEachChild(node, runsInline) ?? false;
};
const onlyDeclares = (source: ts.SourceFile) =>
  source.statements.every(
    (statement) => ts.isVariableStatement(statement) || ts.isDeclarationStatement(statement),
  ) && !runsInline(source);

// A class can override or merge the methods it inherits, so calls on one are the
// type checker's to read.
type SchemaKind = "class" | "value" | undefined;

// Reads which exports are schemas from syntax, resolving imports as the project
// does. Undefined means "not certain": the type checker decides.
const makeSchemaReader = (options: ts.CompilerOptions) => {
  // Answers each question once. A name that leads back to itself stays undefined.
  const answers = new Map<string, SchemaKind>();
  const once = (key: string, answer: () => SchemaKind) => {
    if (answers.has(key)) return answers.get(key);
    answers.set(key, undefined);
    const result = answer();
    answers.set(key, result);
    return result;
  };

  const cache = ts.createModuleResolutionCache(
    ts.sys.getCurrentDirectory(),
    (name) => name,
    options,
  );
  const resolve = (specifier: string, { fileName }: ts.SourceFile) =>
    ts.resolveModuleName(
      specifier,
      fileName,
      options,
      ts.sys,
      cache,
      undefined,
      ts.getImpliedNodeFormatForFile(fileName, undefined, ts.sys, options),
    ).resolvedModule?.resolvedFileName;
  const resolveModule = (specifier: ts.Expression, source: ts.SourceFile) =>
    ts.isStringLiteral(specifier) ? resolve(specifier.text, source) : undefined;
  // `paths` can point effect/Schema at another module.
  const usesEffect = (source: ts.SourceFile) =>
    resolve("effect/Schema", source)?.includes("/node_modules/effect/") ?? false;

  const declares = new Map<ts.SourceFile, boolean>();
  const declaresOnly = (source: ts.SourceFile) => {
    const result = declares.get(source) ?? onlyDeclares(source);
    declares.set(source, result);
    return result;
  };

  const readExpression = (source: ts.SourceFile, node: ts.Expression): SchemaKind => {
    if (ts.isIdentifier(node)) {
      return declaresOnly(source) ? readBinding(source, node.text) : undefined;
    }
    const value = schemaMember(source, node);
    if (value !== undefined) return SCHEMA_VALUES.has(value) ? "value" : undefined;
    // An explicit type argument can replace the inferred schema type.
    if (!ts.isCallExpression(node) || node.typeArguments) return undefined;
    const constructor = schemaMember(source, node.expression);
    if (constructor !== undefined) {
      return SCHEMA_CONSTRUCTORS.has(constructor) ? "value" : undefined;
    }
    if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
    const method = node.expression.name.text;
    const keepsSchema =
      method === "pipe"
        ? node.arguments.every(
            (step) =>
              ts.isCallExpression(step) &&
              SCHEMA_PIPES.has(namespaceMember(source, step.expression)),
          )
        : SCHEMA_METHODS.has(method);
    return keepsSchema && readExpression(source, node.expression.expression) === "value"
      ? "value"
      : undefined;
  };

  // A name declared in or imported by this module. With `exported`, only a
  // declaration exported under that name counts: `export *` can supply another
  // module's value under the name of a private one.
  const readBinding = (source: ts.SourceFile, name: string, exported = false): SchemaKind =>
    once(`${source.fileName}\0${name}\0${exported}`, () => {
      for (const statement of source.statements) {
        if (ts.isVariableStatement(statement)) {
          const found = statement.declarationList.declarations.find(
            (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
          );
          if (!found) continue;
          if (exported && !isNamedExport(statement)) return undefined;
          if (found.type) return isCodecType(source, found.type) ? "value" : undefined;
          return found.initializer && readExpression(source, found.initializer);
        }
        if (ts.isClassDeclaration(statement) && statement.name?.text === name) {
          if (exported && !isNamedExport(statement)) return undefined;
          return isSchemaClass(source, statement) ? "class" : undefined;
        }
        if (ts.isImportDeclaration(statement) && !exported) {
          const bindings = statement.importClause?.namedBindings;
          const found =
            bindings && ts.isNamedImports(bindings)
              ? bindings.elements.find((element) => element.name.text === name)
              : undefined;
          if (!found) continue;
          return readExport(
            resolveModule(statement.moduleSpecifier, source),
            (found.propertyName ?? found.name).text,
          );
        }
      }
      return undefined;
    });

  // A module's export, following named re-exports.
  const readExport = (file: string | undefined, name: string): SchemaKind => {
    const source = file === undefined ? undefined : parse(file);
    if (!source || !usesEffect(source)) return undefined;
    return once(`${source.fileName}\0${name}`, () => {
      for (const statement of source.statements) {
        if (!ts.isExportDeclaration(statement)) continue;
        if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
        const found = statement.exportClause.elements.find((element) => element.name.text === name);
        if (!found) continue;
        const original = (found.propertyName ?? found.name).text;
        return statement.moduleSpecifier
          ? readExport(resolveModule(statement.moduleSpecifier, source), original)
          : readBinding(source, original);
      }
      return readBinding(source, name, true);
    });
  };

  return (file: string, name: string) => readExport(file, name) !== undefined;
};

// One tsconfig's files, each with the export names its issues mention. Only
// those names are checked: inferring the type of every export cost seconds.
interface Project {
  readonly cwd: string;
  readonly configPath: string | undefined;
  readonly files: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
}

// Each tsconfig needs its own program. The programs share parsed and bound
// files (Effect's and Node's declarations) through one registry, as the
// language service does. Without it, building 17 programs took about 13 s.
const registry = ts.createDocumentRegistry();

// Repo-relative with "/" on every platform.
const repoPath = (cwd: string, file: string) =>
  NodePath.relative(cwd, NodePath.resolve(cwd, file)).split(NodePath.sep).join("/");

const compilerOptions = (config: ts.ParsedCommandLine | undefined): ts.CompilerOptions => ({
  module: ts.ModuleKind.NodeNext,
  allowJs: true,
  ...config?.options,
  noEmit: true,
});

// A tsconfig's options without listing its files, which takes most of the time.
const readOptions = (configPath: string | undefined) =>
  compilerOptions(
    configPath
      ? ts.getParsedCommandLineOfConfigFile(
          configPath,
          {},
          { ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => {} },
        )
      : undefined,
  );

// Returns each file with those of its names that are Effect schemas, and every
// file outside node_modules that the type check loaded to decide it.
function findSchemas({ cwd, configPath, files }: Project) {
  const config = configPath
    ? ts.getParsedCommandLineOfConfigFile(
        configPath,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
          },
        },
      )
    : undefined;
  if (config?.errors.length) {
    throw new Error(
      config.errors
        .map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
        .join("\n"),
    );
  }
  const options = compilerOptions(config);
  const host = ts.createCompilerHost(options);
  const key = registry.getKeyForCompilationSettings(options);
  host.getSourceFile = (fileName, languageVersionOrOptions) => {
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    return registry.acquireDocumentWithKey(
      fileName,
      ts.sys.resolvePath(fileName) as ts.Path,
      options,
      key,
      ts.ScriptSnapshot.fromString(text),
      // The registry is private to a single worker run.
      "1",
      undefined,
      languageVersionOrOptions,
    );
  };
  const program = ts.createProgram(
    files.map(([file]) => NodePath.resolve(cwd, file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  // A save after parsing must not bind an old verdict to the new contents on disk.
  const sources = Object.fromEntries(
    program
      .getSourceFiles()
      .filter((source) => !source.fileName.includes("/node_modules/"))
      .map((source) => [repoPath(cwd, source.fileName), sourceHash(source.text)]),
  );
  const checked = files.flatMap(([filePath, names]) => {
    const source = program.getSourceFile(NodePath.resolve(cwd, filePath));
    const module = source && checker.getSymbolAtLocation(source);
    if (!source || !module) return [];
    const schemas = checker
      .getExportsOfModule(module)
      .filter((symbol) => names.includes(symbol.name))
      .flatMap((symbol) => {
        const exported =
          symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        const target =
          exported.flags & ts.SymbolFlags.Value
            ? exported
            : checker.resolveName(symbol.name, source, ts.SymbolFlags.Value, false);
        if (!target) return [];
        const type = checker.getTypeOfSymbolAtLocation(target, target.valueDeclaration ?? source);
        const marker = type.getProperty(schemaTypeId);
        if (!marker) return [];
        const markerType = checker.getTypeOfSymbolAtLocation(marker, source);
        return markerType.isStringLiteral() && markerType.value === schemaTypeId
          ? [symbol.name]
          : [];
      });
    return [[filePath, schemas] as const];
  });
  return { sources, files: checked };
}

// The preprocessor loads this file again as each worker.
if (!NodeWorkerThreads.isMainThread) {
  const projects: ReadonlyArray<Project> = NodeWorkerThreads.workerData;
  NodeWorkerThreads.parentPort?.postMessage(projects.map(findSchemas));
}

// Three workers measured fastest. Each one parses Effect again, so more
// workers cost more than they save.
const WORKERS = Math.min(3, NodeOS.availableParallelism());

// knip-check.ts passes these; plain `knip` passes none and runs uncached.
const PreprocessorOptions = Schema.Struct({
  // Unused exports are reported in these workspaces only.
  exportWorkspaces: Schema.optional(Schema.Array(Schema.String)),
  // Where schema verdicts are kept between runs.
  verdicts: Schema.optional(Schema.String),
});
const decodeOptions = Schema.decodeUnknownEffect(Schema.fromJsonString(PreprocessorOptions));

// One type check's verdicts: whether each export name it was asked about is a
// schema, with the hash of every file it loaded. They hold while those files
// are unchanged; knip-check.ts discards the cache when resolution, a tsconfig
// or an installed package changes.
const Verdicts = Schema.Array(
  Schema.Struct({
    sources: Schema.Record(Schema.String, Schema.String),
    files: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
  }),
);
const VerdictsJson = Schema.fromJsonString(Verdicts);
const decodeVerdicts = Schema.decodeUnknownEffect(VerdictsJson);
const encodeVerdicts = Schema.encodeEffect(VerdictsJson);

const EXPORT_CATEGORIES = [
  "exports",
  "nsExports",
  "types",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
] as const;

const checkProjects = (
  cwd: string,
  projects: Map<string | undefined, Map<string, Set<string>>>,
) => {
  // Deal the projects out largest first so the workers get similar shares.
  const shares = Array.from({ length: WORKERS }, (): Array<Project> => []);
  [...projects]
    .sort(([, a], [, b]) => b.size - a.size)
    .forEach(([configPath, files], index) => {
      shares[index % WORKERS]!.push({
        cwd,
        configPath,
        files: [...files].map(([file, names]) => [file, [...names]]),
      });
    });
  const workers = shares
    .filter((share) => share.length > 0)
    .map((share) => new NodeWorkerThreads.Worker(new URL(import.meta.url), { workerData: share }));
  return Promise.all(
    workers.map(
      (worker) =>
        new Promise<Array<ReturnType<typeof findSchemas>>>((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
          worker.once("exit", (code) => {
            if (code !== 0) reject(new Error(`knip-schemas worker exited with code ${code}`));
          });
        }),
    ),
  )
    .then((results) => results.flat())
    .catch(async (error: unknown) => {
      // knip only sets an exit code on a failed preprocessor, so stop the
      // siblings or the failed run waits for their work.
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
      throw error;
    });
};

// Drops unused-export issues whose every symbol is an Effect schema.
const dropSchemas = Effect.fn("knipSchemas.dropSchemas")(function* (
  options: Parameters<Preprocessor>[0],
) {
  const fs = yield* FileSystem.FileSystem;
  sources.clear();
  const { exportWorkspaces, verdicts: verdictsPath } = options.preprocessorOptions
    ? yield* decodeOptions(options.preprocessorOptions)
    : {};

  if (exportWorkspaces) {
    for (const category of EXPORT_CATEGORIES) {
      for (const [filePath, issues] of Object.entries(options.issues[category])) {
        const file = repoPath(options.cwd, filePath);
        if (exportWorkspaces.some((dir) => file.startsWith(`${dir}/`))) continue;
        options.counters[category] -= Object.keys(issues).length;
        delete options.issues[category][filePath];
      }
    }
  }

  const categories = ["exports", "nsExports", "duplicates"] as const;
  const projects = new Map<string | undefined, Map<string, Set<string>>>();
  for (const category of categories) {
    for (const [filePath, issues] of Object.entries(options.issues[category])) {
      if (Object.keys(issues).length === 0) continue;
      const configPath = ts.findConfigFile(
        NodePath.dirname(NodePath.resolve(options.cwd, filePath)),
        ts.sys.fileExists,
      );
      const files = projects.get(configPath) ?? new Map<string, Set<string>>();
      const names = files.get(filePath) ?? new Set<string>();
      for (const issue of Object.values(issues)) {
        for (const { symbol } of issue.symbols ?? [{ symbol: issue.symbol }]) names.add(symbol);
      }
      files.set(filePath, names);
      projects.set(configPath, files);
    }
  }

  const schemas = new Map<string, Set<string>>();
  for (const [configPath, files] of projects) {
    const isSchemaExport = makeSchemaReader(readOptions(configPath));
    for (const [filePath, names] of files) {
      const source = NodePath.resolve(options.cwd, filePath);
      const found = new Set([...names].filter((name) => isSchemaExport(source, name)));
      schemas.set(filePath, found);
      for (const name of found) names.delete(name);
      if (names.size === 0) files.delete(filePath);
    }
    if (files.size === 0) projects.delete(configPath);
  }
  // An unreadable or malformed cache is the same as none.
  const stored = verdictsPath
    ? yield* fs.readFileString(verdictsPath).pipe(
        Effect.flatMap(decodeVerdicts),
        Effect.orElseSucceed(() => []),
      )
    : [];
  const hashes = new Map<string, string>();
  yield* Effect.forEach(
    new Set(stored.flatMap((verdict) => Object.keys(verdict.sources))),
    (file) =>
      fs.readFile(NodePath.resolve(options.cwd, file)).pipe(
        Effect.map((bytes) => hashes.set(file, sourceHash(bytes))),
        Effect.ignore,
      ),
    { concurrency: 32, discard: true },
  );
  const kept = stored
    .filter((verdict) =>
      Object.entries(verdict.sources).every(([file, hash]) => hashes.get(file) === hash),
    )
    .map((verdict) => ({ sources: verdict.sources, files: { ...verdict.files } }));

  for (const [configPath, files] of projects) {
    for (const [filePath, names] of files) {
      const key = repoPath(options.cwd, filePath);
      const known = kept.find(
        (verdict) =>
          Object.hasOwn(verdict.files, key) &&
          [...names].every((name) => Object.hasOwn(verdict.files[key]!, name)),
      )?.files[key];
      if (!known) continue;
      for (const name of names) if (known[name]) schemas.get(filePath)?.add(name);
      files.delete(filePath);
    }
    if (files.size === 0) projects.delete(configPath);
  }

  if (projects.size > 0) {
    const asked = new Map([...projects.values()].flatMap((files) => [...files]));
    const results = yield* Effect.promise(() => checkProjects(options.cwd, projects));
    for (const result of results) {
      const files: Record<string, Record<string, boolean>> = {};
      for (const [filePath, found] of result.files) {
        for (const name of found) schemas.get(filePath)?.add(name);
        const key = repoPath(options.cwd, filePath);
        // The new verdict replaces whatever an older check recorded for this file.
        for (const verdict of kept) delete verdict.files[key];
        const names = [...(asked.get(filePath) ?? [])];
        files[key] = Object.fromEntries(names.map((name) => [name, found.includes(name)]));
      }
      kept.push({ sources: result.sources, files });
    }
  }
  if (verdictsPath && (projects.size > 0 || kept.length !== stored.length)) {
    // Renamed into place so a concurrent run never reads half a file. The
    // cache only saves time, so failing to write it must not fail the check.
    yield* Effect.gen(function* () {
      const directory = NodePath.dirname(verdictsPath);
      yield* fs.makeDirectory(directory, { recursive: true });
      const temp = NodePath.join(yield* fs.makeTempDirectoryScoped({ directory }), "schemas.json");
      yield* fs.writeFileString(
        temp,
        yield* encodeVerdicts(kept.filter((verdict) => Object.keys(verdict.files).length > 0)),
      );
      yield* fs.rename(temp, verdictsPath);
    }).pipe(Effect.scoped, Effect.ignore);
  }

  for (const [filePath, names] of schemas) {
    for (const category of categories) {
      const issues = options.issues[category][filePath];
      if (!issues) continue;
      for (const [key, issue] of Object.entries(issues)) {
        const symbols = issue.symbols ?? [{ symbol: issue.symbol }];
        if (symbols.length > 0 && symbols.every(({ symbol }) => names.has(symbol))) {
          delete issues[key];
          options.counters[category]--;
        }
      }
      if (Object.keys(issues).length === 0) delete options.issues[category][filePath];
    }
  }
  return options;
});

const preprocess = (options: Parameters<Preprocessor>[0]) =>
  Effect.runPromise(dropSchemas(options).pipe(Effect.provide(NodeServices.layer)));

export default preprocess;
