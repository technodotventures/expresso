import { isDeepStrictEqual } from "node:util";
import { isNonempty } from "../language/grammar.mjs";
import { verifyIR } from "../verifier/ir-verifier.mjs";
import { readHistory } from "./journal.mjs";
import { evaluate, evaluateRecord, isValue, validateInput } from "./expressions.mjs";
import { RuntimeError, snapshot } from "./errors.mjs";
import { executeAction } from "./actions.mjs";
import { providerHandler, providerOutput, recoveryFor } from "./providers.mjs";

/** @import { IR, ActionStep, ObservationStep } from "../compiler/compile.mjs" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Journal, Site } from "./journal.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ executionId: string, structuralIdentity: string, providerIdentity?: unknown }} Context
 * @typedef {(input: Values, context: Context) => unknown} Handler
 * @typedef {Record<string, Handler>} Providers
 * @typedef {{ catalog: Catalog, providers: Providers, executionId: string, journal: Journal }} Host
 * @typedef {Host & { environment: Values, sites: Map<string, Site>,
 *   unplanned: (ActionStep | ObservationStep)[] }} Run
 */

/** @type {WeakMap<Journal, Set<string>>} */
const running = new WeakMap();

/** @param {Host & { ir: IR, input: unknown, runtimeGrants?: string[] }} request */
export async function execute(request) {
  const { executionId, journal, runtimeGrants } = request;
  // Verify the same snapshot that will run after asynchronous provider calls.
  const { ir, catalog } = snapshot({ ir: request.ir, catalog: request.catalog },
    "R001_IR_REJECTED", "Workflow IR and catalog must contain only serializable data.");
  const verification = verifyIR(ir, catalog, { runtimeGrants, requireRuntimeGrants: true });
  if (!verification.executable) {
    throw new RuntimeError("R001_IR_REJECTED", "Runtime verification rejected the workflow IR.",
      verification.diagnostics);
  }
  if (!isNonempty(executionId) || /\/(?:observe|action):/.test(executionId)) {
    throw new RuntimeError("R002_EXECUTION_ID",
      "Supply a nonempty executionId without the reserved /observe: or /action: site markers.");
  }
  if (!journal || typeof journal.append !== "function"
      || typeof journal.snapshot !== "function") {
    throw new RuntimeError("R003_JOURNAL", "A journal is required.");
  }

  const active = running.get(journal) ?? new Set();
  if (active.has(executionId)) {
    throw new RuntimeError("R005_IN_PROGRESS", "Execution is already running on this journal.");
  }
  const input = request.input === undefined ? {} :
    snapshot(request.input, "R004_INPUT", "Workflow input must contain only serializable data.");
  validateInput(ir.workflow.input, input);
  /** @type {Values} */
  const environment = Object.create(null);
  environment.input = input;
  const providers = { ...request.providers };
  running.set(journal, active);
  active.add(executionId);
  try {
    const initial = await readHistory(journal, executionId, ir.steps);
    const { sites, unplanned } = initial;
    const run = { executionId, journal, catalog, providers, environment, sites, unplanned };
    for (const step of ir.steps) {
      switch (step.kind) {
        case "observe":
          environment[step.bind] = await observe(step, run);
          break;
        case "validate":
          for (const [index, requirement] of step.requirements.entries()) {
            if (evaluate(requirement, environment) !== true) {
              throw new RuntimeError("R100_VALIDATION_FAILED",
                `Validation '${step.bind}' failed requirement ${index + 1}.`);
            }
          }
          environment[step.bind] = evaluate(step.value, environment);
          break;
        case "action":
          await executeAction(step, run);
          break;
      }
    }

    const history = initial.complete ? initial : await readHistory(journal, executionId, ir.steps);
    if (!history.complete) {
      throw new RuntimeError("R003_JOURNAL", "Journal is missing committed events.");
    }
    return {
      status: "completed",
      executionId,
      values: structuredClone(environment),
      journal: history.entries,
    };
  } finally {
    active.delete(executionId);
  }
}

/** @param {ObservationStep} step @param {Run} run */
async function observe(step, { catalog, providers, environment, executionId, journal, sites }) {
  const { operation, structuralSite } = step;
  const structuralIdentity = `${executionId}/${structuralSite}`;
  const recovery = recoveryFor(catalog, operation).mode;
  const input = evaluateRecord(step.input, environment);
  const { plan: planned, last } = sites.get(structuralIdentity) ?? {};
  const frozenInput = planned ? planned.input : input;
  if (!frozenInput || (planned && (planned.operation !== operation || planned.recovery !== recovery
      || !isDeepStrictEqual(frozenInput, input)))) {
    throw new RuntimeError("R202_OBSERVATION_PLAN_DRIFT",
      `Observation plan for '${step.label}' changed after planning.`);
  }
  if (last?.type === "ObservationCommitted") {
    if (!isValue(last.output)) {
      throw new RuntimeError("R003_JOURNAL", `Invalid committed observation '${step.label}'.`);
    }
    return last.output;
  }
  if (planned && recovery !== "repeatable") {
    throw new RuntimeError("R203_OBSERVATION_RECOVERY",
      `Observation '${step.label}' cannot repeat automatically.`, { recovery });
  }

  const handler = providerHandler(providers, operation);
  if (!planned) {
    await journal.append({ type: "ObservationPlanned", structuralIdentity, operation, input, recovery });
  }
  const result = await handler(structuredClone(frozenInput), { executionId, structuralIdentity });
  const output = providerOutput(result, operation);
  if (!isValue(output)) {
    throw new RuntimeError("R301_PROVIDER_RESULT", `Invalid observation result from '${operation}'.`);
  }
  await journal.append({ type: "ObservationCommitted", structuralIdentity, operation, output });
  return output;
}
