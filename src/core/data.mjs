import { types } from "node:util";

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isRecord(value) {
  if (value === null || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown[]} value */
function arrayKeys(value) {
  if (Object.getPrototypeOf(value) !== Array.prototype) return null;
  const keys = Reflect.ownKeys(value);
  return keys.pop() === "length" && keys.length === value.length ? keys : null;
}

/** @param {unknown} value @returns {value is unknown[]} */
export function isDataArray(value) {
  if (types.isProxy(value) || !Array.isArray(value)) return false;
  return arrayKeys(value)?.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && "value" in field;
  }) ?? false;
}

// IR records also contain field maps, comparisons and source locations.
const maxDataDepth = 256;
const maxRepeatedValues = 1_000_000;
const maxRepeatedCharacters = 16 * 1024 * 1024;

/** @typedef {{ height: number, size: number, characters: number }} Dimensions */

/** @param {unknown} value */
export function isJsonData(value) {
  /** @type {WeakMap<object, Dimensions | null>} */
  const seen = new WeakMap();
  let repeated = 0;
  let characters = 0;
  return measure(value, 0) !== null;

  /**
   * Count what JSON would expand without materializing duplicate subtrees.
   * @param {unknown} item @param {number} depth
   * @returns {Dimensions | null}
   */
  function measure(item, depth) {
    if (item === null || typeof item === "string" || typeof item === "boolean"
        || (typeof item === "number" && Number.isFinite(item) && !Object.is(item, -0))) {
      return { height: 0, size: 1, characters: typeof item === "string" ? item.length : 0 };
    }
    if (depth >= maxDataDepth || types.isProxy(item) || (!Array.isArray(item) && !isRecord(item))) return null;
    const known = seen.get(item);
    if (known === null) return null;
    if (known) {
      repeated += known.size;
      characters += known.characters;
      if (repeated > maxRepeatedValues || characters > maxRepeatedCharacters) return null;
      return depth + known.height <= maxDataDepth ? known : null;
    }
    seen.set(item, null);
    const keys = Array.isArray(item) ? arrayKeys(item) : Reflect.ownKeys(item);
    if (!keys) return null;
    const stats = { height: 1, size: 1, characters: 0 };
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (typeof key !== "string" || !field?.enumerable || !("value" in field)) return null;
      const child = measure(field.value, depth + 1);
      if (!child) return null;
      stats.size += child.size;
      stats.characters += key.length + child.characters;
      stats.height = Math.max(stats.height, 1 + child.height);
    }
    seen.set(item, stats);
    return stats;
  }
}
