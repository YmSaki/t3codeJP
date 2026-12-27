import {
  T3_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type T3ProjectFile,
} from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | Promise<T3ProjectFile | null> {
  const atom = getProjectFileQueryAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME);
  const parse = (result: ProjectReadFileResult | null) => {
    const data = resolveProjectFileQueryData(
      environmentId,
      workspaceRoot,
      T3_PROJECT_FILE_NAME,
      result,
    );
    if (data === null || data.exists === false || data.truncated) return null;
    return parseT3ProjectFile(data.contents);
  };
  const cached = appAtomRegistry.get(atom);
  if (cached._tag === "Success" && !cached.waiting) return parse(cached.value);
  return executeAtomQuery(appAtomRegistry, atom, {
    reportDefect: false,
    reportFailure: false,
  }).then((result) => parse(result._tag === "Success" ? result.value : null));
}
