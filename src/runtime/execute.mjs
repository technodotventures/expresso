import { isDeepStrictEqual } from "node:util";
import { isNonempty, isRecord } from "../language/grammar.mjs";
import { verifyIR } from "../verifier/ir-verifier.mjs";
import { evaluate, evaluateRecord, isValue, validateInput } from "./expressions.mjs";
import { OutcomeUnknownError, RuntimeError } from "./errors.mjs";

export { OutcomeUnknownError, RuntimeError };

/** @import { IR, ActionStep, ObservationStep } from "../compiler/compile.mjs" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Journal } from "./journal.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ executionId: string, structuralIdentity: string, providerIdentity?: unknown }} Context
 * @typedef {(input: Values, context: Context) => unknown} Handler
 * @typedef {Record<string, Handler>} Providers
 * @typedef {{ catalog: Catalog, providers: Providers, executionId: string, journal: Journal }} Host
 * @typedef {Host & { environment: Values }} Run
 */

/** @type {WeakMap<Journal, Set<string>>} */
const running = new WeakMap();

/** @param {Host & { ir: IR, input: unknown, runtimeGrants?: string[] }} request */
export async function execute(request) {
  const { executionId, journal, runtimeGrants } = request;
  // Verify the same snapshot that will run after asynchronous provider calls.
  const { ir, catalog } = structuredClone({ ir: request.ir, catalog: request.catalog });
  const verification = verifyIR(ir, catalog, { runtimeGrants, requireRuntimeGrants: true });
  if (!verification.executable) {
    throw new RuntimeError("R001_IR_REJECTED", "Runtime verification rejected the workflow IR.",
      verification.diagnostics);
  }
  if (!isNonempty(executionId)) {
    throw new RuntimeError("R002_EXECUTION_ID", "executionId is required.");
  }
  if (!journal || typeof journal.find !== "function" || typeof journal.append !== "function"
      || typeof journal.snapshot !== "function") {
    throw new RuntimeError("R003_JOURNAL", "A journal is required.");
  }

  const active = running.get(journal) ?? new Set();
  if (active.has(executionId)) {
    throw new RuntimeError("R005_IN_PROGRESS", "Execution is already running on this journal.");
  }
  const input = request.input === undefined ? {} : structuredClone(request.input);
  validateInput(ir.workflow.input, input);
  /** @type {Values} */
  const environment = Object.create(null);
  environment.input = input;
  const run = { executionId, journal, catalog, providers: { ...request.providers }, environment };
  running.set(journal, active);
  active.add(executionId);
  try {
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

    return {
      status: "completed",
      executionId,
      values: structuredClone(environment),
      journal: journal.snapshot(),
    };
  } finally {
    active.delete(executionId);
  }
}

/** @param {string} executionId @param {string} site */
function siteIdentity(executionId, site) {
  const id = executionId.replaceAll("%", "%25").replaceAll("/", "%2F");
  return `${id}/${site}`;
}

/** @param {ObservationStep} step @param {Run} run */
async function observe(step, { catalog, providers, environment, executionId, journal }) {
  const { operation, structuralSite } = step;
  const structuralIdentity = siteIdentity(executionId, structuralSite);
  const recovery = catalog.operations[operation].recovery.mode;
  const input = evaluateRecord(step.input, environment);
  const planned = journal.find("ObservationPlanned", structuralIdentity);
  const frozenInput = planned ? planned.input : input;
  const committed = journal.find("ObservationCommitted", structuralIdentity);
  if (!frozenInput || (planned && (planned.operation !== operation || planned.recovery !== recovery
      || !isDeepStrictEqual(frozenInput, input)))) {
    throw new RuntimeError("R202_OBSERVATION_PLAN_DRIFT",
      `Observation plan for '${step.label}' changed after planning.`);
  }
  if (committed) {
    if (!planned || committed.operation !== operation || !isValue(committed.output)) {
      throw new RuntimeError("R003_JOURNAL", `Invalid committed observation '${step.label}'.`);
    }
    return committed.output;
  }
  if (planned && recovery !== "repeatable") {
    throw new RuntimeError("R203_OBSERVATION_RECOVERY",
      `Observation '${step.label}' cannot repeat automatically.`, { recovery });
  }

  const handler = providerHandler(providers, operation);
  if (!planned) {
    journal.append({ type: "ObservationPlanned", structuralIdentity, operation, input, recovery });
  }
  const output = structuredClone(await handler(structuredClone(frozenInput),
    { executionId, structuralIdentity }));
  if (!isValue(output)) {
    throw new RuntimeError("R301_PROVIDER_RESULT", `Invalid observation result from '${operation}'.`);
  }
  journal.append({ type: "ObservationCommitted", structuralIdentity, operation, output });
  return output;
}

/** @param {ActionStep} step @param {Run} run */
async function executeAction(step, { catalog, providers, environment, executionId, journal }) {
  const { operation, recovery, structuralSite, label } = step;
  const structuralIdentity = siteIdentity(executionId, structuralSite);
  const recoveryOperation = catalog.operations[operation].recovery.operation;
  const providerIdentity = evaluate(step.providerIdentity, environment);
  const input = evaluateRecord(step.input, environment);
  const planned = journal.find("ActionPlanned", structuralIdentity);
  const frozenInput = planned ? planned.input : input;
  if (!frozenInput) throw new RuntimeError("R003_JOURNAL", "Missing planned action input.");
  const completed = journal.find("ActionCompleted", structuralIdentity);
  const identity = { structuralIdentity, operation, providerIdentity: planned ? planned.providerIdentity : providerIdentity };

  if (planned) {
    if (planned.operation !== operation || planned.recovery !== recovery) {
      throw new RuntimeError("R204_ACTION_PLAN_DRIFT", `Action plan for '${label}' changed.`);
    }
    if (!isDeepStrictEqual(planned.providerIdentity, providerIdentity)) {
      throw new RuntimeError("R200_IDENTITY_DRIFT", `Provider identity for '${label}' changed.`,
        { planned: planned.providerIdentity, evaluated: providerIdentity });
    }
    if (!isDeepStrictEqual(planned.input, input)) {
      throw new RuntimeError("R205_ACTION_INPUT_DRIFT", `Action input for '${label}' changed.`,
        { planned: planned.input, evaluated: input });
    }
    if (planned.recoveryOperation !== recoveryOperation) {
      throw new RuntimeError("R204_ACTION_PLAN_DRIFT", `Recovery operation for '${label}' changed.`);
    }
  }
  if (completed) {
    if (!planned || completed.operation !== operation
        || !isDeepStrictEqual(completed.providerIdentity, providerIdentity)) {
      throw new RuntimeError("R003_JOURNAL", `Invalid completed action '${label}'.`);
    }
    return;
  }
  if (planned && recovery === "manual") {
    throw new RuntimeError("R201_MANUAL_RECOVERY", `Action '${label}' requires manual recovery.`);
  }
  if (planned && recoveryOperation) {
    const reconcile = providerHandler(providers, recoveryOperation);
    const recovered = await reconcile(structuredClone({
      provider_identity: planned.providerIdentity,
      structural_identity: structuralIdentity,
      original_input: planned.input,
    }), { executionId, structuralIdentity: `${structuralIdentity}/reconcile` });
    if (!isRecord(recovered) || typeof recovered.found !== "boolean"
        || (recovered.found ? recovered.result === undefined : Object.hasOwn(recovered, "result"))) {
      throw new RuntimeError("R301_PROVIDER_RESULT", `Inconclusive reconciliation for '${label}'.`);
    }
    if (recovered.found) {
      journal.append({ type: "ActionCompleted", ...identity, recovered: true, output: recovered.result });
      return;
    }
  }

  const handler = providerHandler(providers, operation);
  if (!planned) {
    journal.append({ type: "ActionPlanned", ...identity, input, recovery, recoveryOperation });
  }
  let output;
  try {
    output = await handler(structuredClone(frozenInput), {
      executionId, structuralIdentity, providerIdentity: structuredClone(identity.providerIdentity),
    });
  } catch (error) {
    if (!(error instanceof OutcomeUnknownError)) {
      journal.append({ type: "ActionFailed", ...identity,
        error: error instanceof Error ? error.message : String(error) });
    }
    throw error;
  }
  journal.append({ type: "ActionCompleted", ...identity, recovered: false, output });
}

/** @param {Providers} providers @param {string} operation */
function providerHandler(providers, operation) {
  const handler = providers[operation];
  if (!Object.hasOwn(providers, operation) || typeof handler !== "function") {
    throw new RuntimeError("R300_PROVIDER_UNAVAILABLE",
      `No trusted host implementation exists for '${operation}'.`);
  }
  return handler;
}
