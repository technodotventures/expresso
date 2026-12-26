import { isJsonData, isRecord } from "../core/data.mjs";
import { comparisons, fieldTypes, isIdentifier, isInteger, isNonempty, isPath, maxRecordDepth } from "./grammar.mjs";

/** @param {unknown} grants @returns {grants is string[]} */
export function validGrants(grants) {
  return Array.isArray(grants) && [...grants].every(isPath);
}

/** @param {unknown} schema */
export function validSchema(schema) {
  return isRecord(schema) && schema.type === "Schema" && isRecord(schema.fields)
    && Object.entries(schema.fields).every(([name, field]) =>
      isIdentifier(name) && isRecord(field) && isNonempty(field.type) && fieldTypes.has(field.type));
}

/** @param {unknown} node @returns {boolean} */
export function validExpression(node, depth = 0, primary = false) {
  if (!isRecord(node)) return false;
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" || typeof node.value === "boolean"
        || isInteger(node.value);
    case "Reference":
      return Array.isArray(node.path) && node.path.length > 0 && [...node.path].every(isIdentifier)
        && node.path[0] !== "true" && node.path[0] !== "false";
    case "BinaryExpression":
      return !primary && isNonempty(node.operator) && comparisons.has(node.operator)
        && validExpression(node.left, depth, true) && validExpression(node.right, depth, true);
    case "RecordExpression":
      return depth < maxRecordDepth && isRecord(node.fields)
        && Object.entries(node.fields).every(([key, value]) =>
          isIdentifier(key) && validExpression(value, depth + 1));
    default:
      return false;
  }
}

/** @param {unknown} input */
export function validRecord(input) {
  return isRecord(input) && input.type === "RecordExpression" && validExpression(input);
}

/** @param {unknown} requirements */
export function validRequirements(requirements) {
  return Array.isArray(requirements) && [...requirements].every(item => validExpression(item));
}

/** @param {unknown} statement */
function validStatement(statement) {
  if (!isRecord(statement)) return false;
  if (statement.type === "Validate") {
    return isIdentifier(statement.binding) && isIdentifier(statement.source)
      && Array.isArray(statement.requirements);
  }
  if (typeof statement.label !== "string" || !isPath(statement.operation)) return false;
  if (statement.type === "Observe") return isIdentifier(statement.binding);
  return statement.type === "Action" && (statement.recovery == null || typeof statement.recovery === "string");
}

/** @param {import("./model.d.ts").Statement} statement */
function validExpressions(statement) {
  if (statement.type === "Validate") {
    return validRequirements(statement.requirements) && validExpression(statement.value);
  }
  if (statement.type === "Observe") return validRecord(statement.input);
  // Incomplete actions reach semantic verification for the specific missing-property diagnostics.
  return (statement.identity == null || validExpression(statement.identity))
    && (statement.input == null || validRecord(statement.input));
}

/** @param {unknown} value @returns {value is import("./model.d.ts").Workflow} */
function validStructure(value) {
  return isRecord(value) && value.type === "Workflow" && isIdentifier(value.name)
    && validSchema(value.input) && validGrants(value.grants)
    && Array.isArray(value.statements) && [...value.statements].every(validStatement);
}

/** @param {unknown} value */
export function checkWorkflow(value) {
  if (!isJsonData(value) || !validStructure(value)) {
    return { code: "E113", message: "Expected a workflow syntax tree containing only JSON data." };
  }
  if (!value.statements.every(validExpressions)) return { code: "E111", message: "Invalid workflow expression." };
  return { workflow: value };
}
