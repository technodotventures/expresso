import { diagnostic } from "../core/diagnostics.mjs";

/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/** @import { Expression } from "../language/model.d.ts" */
/**
 * @typedef {string | {fields: Map<string, Shape>}} Shape
 * @typedef {{ binding: Binding, shape: Shape }} Value
 * @typedef {{provenance: string, tainted: boolean, stable: boolean, sources?: string[],
 *    stabilityReason?: string, evidence?: string}} Binding
 */

/** @param {"literal" | "input" | "observed" | "validated" | "unknown"} kind @returns {Binding} */
export function baseBinding(kind) {
  return {
    provenance: kind,
    tainted: kind === "observed" || kind === "unknown",
    stable: kind !== "unknown",
    ...(kind === "observed" && { stabilityReason: "committed-before-use" }),
    ...(kind === "validated" && { evidence: "deterministic-validation" }),
  };
}

/** @param {Binding[]} bindings @returns {Binding} */
function mergeBindings(bindings) {
  if (bindings.length === 0) return baseBinding("literal");
  return {
    provenance: "derived",
    tainted: bindings.some(item => item.tainted),
    stable: bindings.every(item => item.stable),
    sources: [...new Set(bindings.flatMap(item => item.sources ?? [item.provenance]))],
  };
}

/**
 * @param {Map<string, Value>} environment
 * @param {Diagnostic[]} diagnostics
 */
export function expressionAnalyzer(environment, diagnostics) {
  /** @param {Expression} expression @param {string} [validating] @returns {Value} */
  function analyze(expression, validating) {
    switch (expression.type) {
      case "Literal":
        return {
          binding: baseBinding("literal"),
          shape: typeof expression.value === "number" ? "integer" : typeof expression.value,
        };
      case "Reference": {
        const [root, ...path] = expression.path;
        const value = environment.get(root);
        let shape = value?.shape;
        for (const field of path) {
          if (shape === "any") break;
          shape = typeof shape === "object" ? shape.fields.get(field) : undefined;
        }
        if (!value || !shape) {
          diagnostics.push(diagnostic({
            code: "E110",
            message: `Unknown value '${expression.path.join(".")}'.`,
            location: expression.location,
            repair: "Reference a declared input field or a value bound by an earlier step.",
          }));
          return { binding: baseBinding("unknown"), shape: "any" };
        }
        if (validating && value.binding.tainted && root !== validating) {
          diagnostics.push(diagnostic({
            code: "E208",
            message: `Validation of '${validating}' cannot discharge observation '${root}'.`,
            repair: `Validate '${root}' separately before returning it.`,
            location: expression.location,
          }));
        }
        return { binding: value.binding, shape };
      }
      case "RecordExpression": {
        const bindings = [];
        const fields = new Map();
        for (const [name, item] of Object.entries(expression.fields)) {
          const { binding, shape } = analyze(item, validating);
          bindings.push(binding);
          fields.set(name, shape);
        }
        return { binding: mergeBindings(bindings), shape: { fields } };
      }
      case "BinaryExpression": {
        const left = analyze(expression.left, validating);
        const right = analyze(expression.right, validating);
        if (expression.operator !== "==" && expression.operator !== "!="
            && !["string", "integer"].some(type =>
              (left.shape === type || left.shape === "any") && (right.shape === type || right.shape === "any"))) {
          diagnostics.push(diagnostic({
            code: "E112",
            message: "Ordering requires two integers or two strings.",
            location: expression.location,
            repair: "Compare values of the same ordered type.",
          }));
        }
        return { binding: mergeBindings([left.binding, right.binding]), shape: "boolean" };
      }
      default:
        diagnostics.push(diagnostic({
          code: "E111", message: "Unsupported expression node.",
          repair: "Use a literal, reference, record or comparison.",
        }));
        return { binding: baseBinding("unknown"), shape: "any" };
    }
  }
  return analyze;
}
