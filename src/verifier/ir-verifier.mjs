import { diagnostic, resultFromDiagnostics } from "../core/diagnostics.mjs";
import { isJsonData, isRecord } from "../core/data.mjs";
import { isIdentifier, isNonempty, isPath } from "../language/grammar.mjs";
import { validExpression, validGrants, validRecord, validRequirements, validSchema } from "../language/shape.mjs";
import { verifySemantics } from "./source-verifier.mjs";

/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/** @import { IR } from "../compiler/compile.mjs" */
/** @import { Workflow } from "../language/model.d.ts" */
/** @import { Catalog } from "../providers/catalog.mjs" */

/** @param {unknown} ir @param {Diagnostic[]} diagnostics @returns {ir is IR} */
function validShape(ir, diagnostics) {
  /** @param {string} code @param {string} message */
  function reject(code, message) {
    diagnostics.push(diagnostic({ code, message, repair: "Recompile the original workflow." }));
  }
  if (!isRecord(ir)) {
    reject("I001", "IR must be an object.");
    return false;
  }
  // Do not invoke accessors while diagnosing an untrusted IR.
  if (!isJsonData(ir)) {
    const workflow = Object.getOwnPropertyDescriptor(ir, "workflow")?.value;
    if (isRecord(workflow) && Object.getOwnPropertyDescriptor(workflow, "input")?.value === undefined) {
      reject("I016", "Missing IR input schema.");
    } else reject("I001", "IR must contain only JSON data.");
    return false;
  }
  if (ir.irVersion !== "1") reject("I002", "Unsupported or missing IR version.");
  const workflow = ir.workflow;
  if (!isRecord(workflow) || !isIdentifier(workflow.name)) {
    reject("I003", "IR must contain a named workflow.");
    return false;
  }
  if (!validGrants(workflow.declaredGrants)) {
    reject("I004", "IR grants must be an array of operation names.");
  }
  if (!validSchema(workflow.input)) reject("I016", "Invalid IR input schema.");
  if (!Array.isArray(ir.steps)) {
    reject("I005", "IR steps must be an array.");
    return false;
  }

  const labels = new Set();
  for (const [index, step] of ir.steps.entries()) {
    if (!isRecord(step) || (step.kind !== "observe" && step.kind !== "validate" && step.kind !== "action")) {
      reject("I006", `IR step ${index} has an unsupported kind.`);
      continue;
    }
    if (step.kind === "validate") {
      if (!isIdentifier(step.bind) || !isIdentifier(step.source)) {
        reject("I012", `Invalid source or binding at validation ${index}.`);
      }
      if (!validRequirements(step.requirements)) {
        reject("I013", `Invalid requirements at validation ${index}.`);
      }
      if (!validExpression(step.value)) reject("I017", `Invalid return value at validation ${index}.`);
      continue;
    }

    if (!isNonempty(step.label)) {
      reject("I007", `Missing stable label at step ${index}.`);
    } else {
      if (labels.has(step.label)) reject("I008", `Duplicate operation label '${step.label}'.`);
      labels.add(step.label);
      if (step.structuralSite !== `${workflow.name}/${step.kind}:${step.label}`) {
        reject("I009", `Invalid structural site for '${step.label}'.`);
      }
    }
    if (!isPath(step.operation)) reject("I010", `Invalid operation at step ${index}.`);
    if (!validRecord(step.input)) {
      reject("I018", `Invalid input record at step ${index}.`);
    }
    if (step.kind === "observe") {
      if (!isIdentifier(step.bind)) reject("I011", `Invalid observation binding at step ${index}.`);
    } else {
      if (!validExpression(step.providerIdentity)) reject("I014", `Invalid provider identity at step ${index}.`);
      if (!isNonempty(step.recovery)) reject("I015", `Missing recovery semantics at step ${index}.`);
    }
  }
  return diagnostics.length === 0;
}

/**
 * @param {unknown} ir
 * @param {Catalog} catalog
 * @param {{ runtimeGrants?: string[], requireRuntimeGrants?: boolean }} [options]
 */
export function verifyIR(ir, catalog, { runtimeGrants, requireRuntimeGrants = false } = {}) {
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  if (!validShape(ir, diagnostics)) return resultFromDiagnostics(diagnostics);

  const ast = irToAst(ir);
  const semantic = verifySemantics(ast, catalog);
  diagnostics.push(...semantic.diagnostics.map((item) => ({
    ...item,
    code: `IR_${item.code}`,
  })));

  if ((requireRuntimeGrants || runtimeGrants !== undefined)
      && (!isJsonData(runtimeGrants) || !validGrants(runtimeGrants))) {
    diagnostics.push(diagnostic({
      code: "I101",
      message: "Trusted host runtime grants must be supplied explicitly.",
      repair: "Pass an explicit runtimeGrants array; source declarations never confer authority.",
    }));
  } else if (Array.isArray(runtimeGrants)) {
    const granted = new Set(runtimeGrants);
    for (const grant of semantic.analysis.requiredRuntimeGrants) {
      if (!granted.has(grant)) {
        diagnostics.push(diagnostic({
          code: "I100",
          message: `Host did not grant runtime authority for '${grant}'.`,
          repair: "Grant the operation in the trusted host; IR declarations never confer authority.",
        }));
      }
    }
  }

  return { ...resultFromDiagnostics(diagnostics), analysis: semantic.analysis };
}

/** @param {IR} ir @returns {Workflow} */
function irToAst(ir) {
  return {
    type: "Workflow",
    name: ir.workflow.name,
    input: ir.workflow.input,
    grants: [...ir.workflow.declaredGrants],
    statements: ir.steps.map((step) => {
      if (step.kind === "observe") {
        return {
          type: "Observe",
          binding: step.bind,
          label: step.label,
          operation: step.operation,
          input: step.input,
        };
      }
      if (step.kind === "validate") {
        return {
          type: "Validate",
          binding: step.bind,
          source: step.source,
          requirements: step.requirements,
          value: step.value,
        };
      }
      return {
        type: "Action",
        label: step.label,
        operation: step.operation,
        identity: step.providerIdentity,
        recovery: step.recovery,
        input: step.input,
      };
    }),
  };
}
