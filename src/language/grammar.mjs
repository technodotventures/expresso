export const fieldTypes = new Set(["string", "integer", "boolean", "secret", "any"]);
export const comparisons = new Set(["==", "!=", "<", "<=", ">", ">="]);
export const maxRecordDepth = 64;

/** @param {unknown} value @returns {value is number} */
export function isInteger(value) {
  // JSON round trips turn -0 into a distinct provider identity, +0.
  return Number.isSafeInteger(value) && !Object.is(value, -0);
}

/** @param {unknown} value @returns {value is string} */
export function isIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isPath(value) {
  return typeof value === "string" && value.split(".").every(isIdentifier);
}

/** @param {unknown} value @returns {value is string} */
export function isNonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isRecord(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
