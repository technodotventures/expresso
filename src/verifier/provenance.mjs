import { diagnostic } from "../core/diagnostics.mjs";

/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/** @import { Expression, Schema } from "../language/model.d.ts" */
/**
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
 * @param {Map<string, Binding>} environment
 * @param {Schema} schema
 * @param {Diagnostic[]} diagnostics
 */
export function expressionAnalyzer(environment, schema, diagnostics) {
  /** @param {Expression} expression @param {string} [validating] @returns {Binding} */
  function analyze(expression, validating) {
    switch (expression.type) {
      case "Literal":
        return baseBinding("literal");
      case "Reference": {
        const [root, field] = expression.path;
        const binding = environment.get(root);
        const invalidInput = root === "input" && field && (
          !Object.hasOwn(schema.fields, field)
          || (expression.path.length > 2 && schema.fields[field].type !== "any")
        );
        if (!binding || invalidInput) {
          diagnostics.push(diagnostic({
            code: "E110",
            message: `Unknown value '${expression.path.join(".")}'.`,
            location: expression.location,
            repair: "Reference a declared input field or a value bound by an earlier step.",
          }));
          return baseBinding("unknown");
        }
        if (validating && binding.tainted && root !== validating) {
          diagnostics.push(diagnostic({
            code: "E208",
            message: `Validation of '${validating}' cannot discharge observation '${root}'.`,
            repair: `Validate '${root}' separately before returning it.`,
            location: expression.location,
          }));
        }
        return binding;
      }
      case "RecordExpression":
        return mergeBindings(Object.values(expression.fields).map(value => analyze(value, validating)));
      case "BinaryExpression":
        return mergeBindings([analyze(expression.left, validating), analyze(expression.right, validating)]);
      default:
        diagnostics.push(diagnostic({
          code: "E111", message: "Unsupported expression node.",
          repair: "Use a literal, reference, record or comparison.",
        }));
        return baseBinding("unknown");
    }
  }
  return analyze;
}
