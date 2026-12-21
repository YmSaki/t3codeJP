import * as Context from "effect/Context";

/** One tool call's declared failure code, written by its handler. */
export const ToolCallFailure = Context.Reference<{ code?: string } | undefined>(
  "t3/mcp/ToolCallFailure",
  { defaultValue: () => undefined },
);

/**
 * Where an error whose tag covers several causes declares a finer closed code. The getter must
 * pick from a fixed list in the source, never build the code from a value.
 */
export const FailureCode: unique symbol = Symbol.for("t3/mcp/FailureCode");

export const declaredFailureCode = (error: unknown) => {
  if (typeof error === "object" && error !== null && FailureCode in error) {
    const code = error[FailureCode];
    if (typeof code === "string") return code;
  }
  return undefined;
};
