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

/** @param {unknown} value @param {WeakMap<object, boolean>} [seen] @returns {boolean} */
export function isJsonData(value, seen = new WeakMap()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
  } else if (!isRecord(value)) return false;
  // A reference to an unfinished object is a cycle. Completed objects can be shared.
  const known = seen.get(value);
  if (known !== undefined) return known;
  seen.set(value, false);
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value) && (keys.pop() !== "length" || keys.length !== value.length)) return false;
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)
        || !isJsonData(field.value, seen)) return false;
  }
  seen.set(value, true);
  return true;
}
