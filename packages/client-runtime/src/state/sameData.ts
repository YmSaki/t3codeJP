import * as Equal from "effect/Equal";

// Compare decoded data without validating each branch of a schema union again.
export function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameData(left[index], right[index])) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.prototype && prototype !== null) {
    return Equal.isEqual(left) && Equal.equals(left, right);
  }
  if (Object.getPrototypeOf(right) !== prototype) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key in leftRecord) {
    if (!sameData(leftRecord[key], Object.hasOwn(rightRecord, key) ? rightRecord[key] : undefined))
      return false;
  }
  for (const key in rightRecord) {
    if (rightRecord[key] !== undefined && !Object.hasOwn(leftRecord, key)) return false;
  }
  return true;
}
