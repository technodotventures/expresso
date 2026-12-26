import { parse } from "../language/parser.mjs";
import { verifyProgram } from "../verifier/source-verifier.mjs";

/** @import { Workflow, Statement, Expression, RecordExpression } from "../language/model.d.ts" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/**
 * @typedef {{ label: string, structuralSite: string, operation: string, input: RecordExpression }} Site
 * @typedef {Site & { kind: "action", providerIdentity: Expression, recovery: string }} ActionStep
 * @typedef {Site & { kind: "observe", bind: string }} ObservationStep
 * @typedef {{ kind: "validate", bind: string, source: string,
 *    requirements: Expression[], value: Expression }} ValidationStep
 * @typedef {ActionStep | ObservationStep | ValidationStep} Step
 * @typedef {NonNullable<ReturnType<typeof compile>["ir"]>} IR
 */

/** @param {string} source @param {Catalog} catalog */
export function compileSource(source, catalog) {
  const parsed = parse(source);
  return parsed.ast ? compile(parsed.ast, catalog, { source }) : { ...parsed, ir: null };
}

/** @param {Workflow} ast @param {Catalog} catalog @param {{ source?: string }} [options] */
export function compile(ast, catalog, { source } = {}) {
  const verification = verifyProgram(ast, catalog);
  if (!verification.ok) return { ...verification, ir: null };

  const ir = {
    irVersion: "1",
    workflow: {
      name: ast.name,
      input: ast.input,
      declaredGrants: [...ast.grants],
    },
    ...(source !== undefined && { sourceHash: Bun.SHA256.hash(source, "hex") }),
    steps: ast.statements.map((statement) => lowerStatement(ast.name, statement)),
  };

  return {
    ...verification,
    ir: structuredClone(ir),
  };
}

/** @param {string} workflowName @param {Statement} statement @returns {Step} */
function lowerStatement(workflowName, statement) {
  if (statement.type === "Observe") {
    return {
      kind: "observe",
      bind: statement.binding,
      label: statement.label,
      structuralSite: `${workflowName}/observe:${statement.label}`,
      operation: statement.operation,
      input: statement.input,
    };
  }
  if (statement.type === "Validate") {
    return {
      kind: "validate",
      bind: statement.binding,
      source: statement.source,
      requirements: statement.requirements,
      value: statement.value,
    };
  }
  if (statement.identity && statement.recovery && statement.input) {
    return {
      kind: "action",
      label: statement.label,
      structuralSite: `${workflowName}/action:${statement.label}`,
      operation: statement.operation,
      providerIdentity: statement.identity,
      recovery: statement.recovery,
      input: statement.input,
    };
  }
  throw new Error("Cannot lower an incomplete action.");
}
