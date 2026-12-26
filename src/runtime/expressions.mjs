import { isDeepStrictEqual } from "node:util";
import { isJsonData, isRecord } from "../core/data.mjs";
import { isInteger, maxRecordDepth } from "../language/grammar.mjs";
import { RuntimeError } from "./errors.mjs";

/** @import { Expression, RecordExpression, Schema } from "../language/model.d.ts" */
/** @typedef {Record<string, unknown>} Values */

/** @param {unknown} data */
export function canonicalJson(data, omitLocations = false) {
  return JSON.stringify(data, (_, value) => {
    if (!isRecord(value)) return value;
    const keys = Object.keys(value).toSorted();
    // A field named "location" in a workflow record is data, not source metadata.
    const fields = omitLocations && typeof value.type === "string"
      ? keys.filter(key => key !== "location") : keys;
    return Object.fromEntries(fields.map(key => [key, value[key]]));
  });
}

/** @param {unknown} value @param {number} [depth] @param {WeakMap<object, number>} [checked] @returns {boolean} */
export function isValue(value, depth = 0, checked = new WeakMap()) {
  if (typeof value === "string" || typeof value === "boolean" || isInteger(value)) return true;
  if (depth >= maxRecordDepth || !isRecord(value)) return false;
  // Shared records can appear under multiple fields at different depths.
  if ((checked.get(value) ?? -1) >= depth) return true;
  if (!Object.values(value).every(item => isValue(item, depth + 1, checked))) return false;
  checked.set(value, depth);
  return true;
}

/** @param {Schema} schema @param {unknown} input @returns {asserts input is Values} */
export function validateInput(schema, input) {
  if (!isRecord(input) || !isValue(input)) {
    throw new RuntimeError("R004_INPUT", "Expected a record of workflow values.");
  }
  for (const [name, { type }] of Object.entries(schema.fields)) {
    const value = input[name];
    const valid = type === "any" || (type === "integer" ? isInteger(value)
      : typeof value === (type === "secret" ? "string" : type));
    if (!Object.hasOwn(input, name) || !valid) {
      throw new RuntimeError("R004_INPUT", `Expected input.${name} of type ${type}.`);
    }
  }
  if (Object.keys(input).some(name => !Object.hasOwn(schema.fields, name))) {
    throw new RuntimeError("R004_INPUT", "Undeclared workflow input field.");
  }
}

/** @param {RecordExpression} record @param {Values} environment @returns {Values} */
export function evaluateRecord(record, environment) {
  const result = Object.fromEntries(Object.entries(record.fields).map(([key, value]) =>
    [key, evaluate(value, environment)]));
  if (!isValue(result) || !isJsonData(result)) {
    throw new RuntimeError("R102_RECORD_LIMIT", "The constructed record exceeds the nesting or expansion limit.");
  }
  return result;
}

/** @param {Expression} expression @param {Values} environment @returns {unknown} */
export function evaluate(expression, environment) {
  switch (expression.type) {
    case "Literal":
      return expression.value;
    case "Reference": {
      /** @type {unknown} */
      let current = environment;
      for (const part of expression.path) {
        if (!isRecord(current) || !Object.hasOwn(current, part)) {
          throw new RuntimeError("R101_REFERENCE", `Cannot read '${expression.path.join(".")}'.`);
        }
        current = current[part];
      }
      return current;
    }
    case "RecordExpression":
      return evaluateRecord(expression, environment);
    case "BinaryExpression": {
      const { operator } = expression;
      const left = evaluate(expression.left, environment);
      const right = evaluate(expression.right, environment);
      if (operator === "==") return isDeepStrictEqual(left, right);
      if (operator === "!=") return !isDeepStrictEqual(left, right);
      if ((typeof left === "number" && typeof right === "number")
          || (typeof left === "string" && typeof right === "string")) {
        switch (operator) {
          case "<": return left < right;
          case "<=": return left <= right;
          case ">": return left > right;
          case ">=": return left >= right;
        }
      }
      throw new RuntimeError("R100_VALIDATION_FAILED", "Ordering requires two integers or two strings.");
    }
  }
  throw new RuntimeError("R001_IR_REJECTED", "Unexpected runtime expression.");
}
