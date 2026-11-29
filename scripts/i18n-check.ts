#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate` would write a different
// en.json or rewrite a translation, a locale catalog's keys or placeholders differ from en.json,
// or a ja value is still the English text. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type Catalog,
  missingFrom,
  placeholderMismatches,
  staleKeepEnglish,
  untranslated,
} from "./lib/i18n-catalog.ts";
import { JA_KEEP_ENGLISH } from "./lib/i18n-ja-keep-english.ts";

// Desktop only depends on gt-i18n, so the gt CLI hides `generate` there; its script adds it back.
// oxlint-disable-next-line t3code/no-global-process-runtime -- one-shot Node CLI script
const isWin32 = NodeOS.platform() === "win32";
const gtBin = NodePath.join("node_modules", ".bin", isWin32 ? "gt.cmd" : "gt");
const GENERATE: Record<string, readonly [string, ...string[]]> = {
  "apps/web": [gtBin, "generate"],
  "apps/mobile": [gtBin, "generate"],
  "apps/desktop": [process.execPath, "scripts/i18n-generate.mjs"],
};
const APPS = Object.keys(GENERATE);
// T3CodeJP ships Japanese as a supported language; other locales may still fall back to English.
const REQUIRED_TRANSLATIONS = "ja";

// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const root = NodePath.resolve(import.meta.dirname, "..");
const problems: string[] = [];
const sources: Catalog[] = [];

for (const [app, [command, ...args]] of Object.entries(GENERATE)) {
  const appDir = NodePath.join(root, app);
  const config = readJson(NodePath.join(appDir, "gt.config.json"));
  const catalogDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  const source: Catalog = readJson(NodePath.join(catalogDir, `${config.defaultLocale}.json`));
  sources.push(source);
  const catalogs = new Map<string, Catalog>(
    config.locales.map((locale: string) => [
      locale,
      readJson(NodePath.join(catalogDir, `${locale}.json`)),
    ]),
  );

  // Same scan as `vp run i18n:generate`, run against copies of the catalogs in a temp dir.
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "i18n-check-"));
  try {
    for (const locale of config.locales) {
      NodeFS.copyFileSync(
        NodePath.join(catalogDir, `${locale}.json`),
        NodePath.join(tmp, `${locale}.json`),
      );
    }
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    NodeFS.writeFileSync(
      tmpConfig,
      JSON.stringify({ ...config, files: { gt: { output: `${tmp}/[locale].json` } } }),
    );
    const gt = NodeChildProcess.spawnSync(command, [...args, "--config", tmpConfig], {
      cwd: appDir,
      encoding: "utf8",
      shell: isWin32 && command.endsWith(".cmd"),
    });
    if (gt.status !== 0) {
      problems.push(`${app}: gt generate failed\n${gt.stdout}${gt.stderr}`);
      continue;
    }
    const generated: Catalog = readJson(NodePath.join(tmp, `${config.defaultLocale}.json`));
    for (const [key, text] of Object.entries(generated)) {
      if (!Object.hasOwn(source, key)) {
        problems.push(`${app}: ${key} ${JSON.stringify(text)} is missing from en.json`);
      } else if (!same(source[key], text)) {
        problems.push(
          `${app}: en.json has ${key} ${JSON.stringify(source[key])}, source says ${JSON.stringify(text)}`,
        );
      }
    }
    for (const key of missingFrom(source, generated)) {
      problems.push(`${app}: ${key} ${JSON.stringify(source[key])} in en.json is stale`);
    }
    for (const [locale, catalog] of catalogs) {
      const regenerated: Catalog = readJson(NodePath.join(tmp, `${locale}.json`));
      for (const key of Object.keys(catalog)) {
        if (Object.hasOwn(regenerated, key) && !same(regenerated[key], catalog[key])) {
          problems.push(`${app}: gt generate rewrites ${locale}.json ${key}`);
        }
      }
    }
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }

  for (const [locale, catalog] of catalogs) {
    for (const key of missingFrom(source, catalog)) {
      problems.push(`${app}: ${locale}.json is missing ${key} ${JSON.stringify(source[key])}`);
    }
    for (const key of missingFrom(catalog, source)) {
      problems.push(`${app}: ${locale}.json has ${key}, which en.json lacks`);
    }
    for (const { key, expected, actual } of placeholderMismatches(source, catalog)) {
      problems.push(
        `${app}: ${locale}.json ${key} has placeholders [${actual}], en.json [${expected}]`,
      );
    }
    if (locale !== REQUIRED_TRANSLATIONS) continue;
    for (const key of untranslated(source, catalog, JA_KEEP_ENGLISH)) {
      problems.push(
        `${app}: ${locale}.json ${key} is still English: ${JSON.stringify(source[key])}`,
      );
    }
  }
}

for (const problem of staleKeepEnglish(sources, JA_KEEP_ENGLISH)) {
  problems.push(`scripts/lib/i18n-ja-keep-english.ts: ${problem}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog." +
      `\nA ${REQUIRED_TRANSLATIONS} value that must stay English needs a reasoned entry in scripts/lib/i18n-ja-keep-english.ts.`,
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
