import { isDeepStrictEqual } from "node:util";
import { isNonempty, isRecord } from "../language/grammar.mjs";
import { verifyIR } from "../verifier/ir-verifier.mjs";
import { readHistory } from "./journal.mjs";
import { evaluate, evaluateRecord, isValue, validateInput } from "./expressions.mjs";
import { OutcomeUnknownError, RuntimeError, snapshot } from "./errors.mjs";

export { OutcomeUnknownError, RuntimeError };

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

/** @param {ActionStep} step @param {Run} run */
async function executeAction(step, run) {
  const { catalog, providers, environment, executionId, journal, sites, unplanned } = run;
  const { operation, recovery, structuralSite, label } = step;
  const structuralIdentity = `${executionId}/${structuralSite}`;
  const recoveryOperation = recoveryFor(catalog, operation).operation;
  const providerIdentity = evaluate(step.providerIdentity, environment);
  const input = evaluateRecord(step.input, environment);
  const { plan: planned, last } = sites.get(structuralIdentity) ?? {};
  const frozenInput = planned ? planned.input : input;
  if (!frozenInput) throw new RuntimeError("R003_JOURNAL", "Missing planned action input.");
  const identity = {
    structuralIdentity, operation,
    providerIdentity: planned ? planned.providerIdentity : providerIdentity,
  };

  if (planned) {
    if (planned.operation !== operation || planned.recovery !== recovery
        || planned.recoveryOperation !== recoveryOperation) {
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
  }
  if (last?.type === "ActionCompleted") return;
  let previousReason = last?.type === "ActionOutcomeUnknown" ? last.reason : undefined;

  /** @param {string} reason @param {unknown} [cause] */
  async function unknown(reason, cause) {
    const error = new OutcomeUnknownError(reason, { cause });
    if (previousReason === error.message) return error;
    try {
      await journal.append({ type: "ActionOutcomeUnknown", ...identity, recovery, reason: error.message });
    } catch (writeError) {
      throw new OutcomeUnknownError(error.message, {
        cause: new AggregateError([error, writeError], "Could not persist the unknown outcome."),
      });
    }
    return error;
  }

  /** @param {unknown} output @param {boolean} recovered */
  async function complete(output, recovered) {
    try {
      await journal.append({ type: "ActionCompleted", ...identity, recovered, output });
    } catch (cause) {
      // A lost acknowledgement can follow a successful commit. Never append after a terminal event.
      const reason = `Action '${label}' returned, but its journal completion was not confirmed.`;
      let committed;
      try {
        const events = await journal.snapshot(executionId);
        committed = events.some(event =>
          event.type === "ActionCompleted" && event.structuralIdentity === structuralIdentity);
      } catch (readError) {
        throw new OutcomeUnknownError(reason, {
          cause: new AggregateError([cause, readError], "Could not confirm the journal write."),
        });
      }
      if (committed) throw new OutcomeUnknownError(reason, { cause });
      throw await unknown(reason, cause);
    }
  }

  if (planned && recovery === "manual") {
    const reason = previousReason ?? `Action '${operation}' has an unconfirmed dispatch and requires manual recovery.`;
    await unknown(reason);
    throw new RuntimeError("R201_MANUAL_RECOVERY", `Action '${label}' requires manual recovery.`, { reason });
  }
  if (planned && recoveryOperation) {
    const reconcile = providerHandler(providers, recoveryOperation);
    let recovered;
    try {
      const response = await reconcile(structuredClone({
        provider_identity: planned.providerIdentity,
        structural_identity: structuralIdentity,
        original_input: planned.input,
      }), { executionId, structuralIdentity: `${structuralIdentity}/reconcile` });
      recovered = providerOutput(response, recoveryOperation);
    } catch (cause) {
      throw await unknown(`Reconciliation '${recoveryOperation}' did not establish the action's outcome.`, cause);
    }
    if (isRecord(recovered) && recovered.found === true && recovered.result != null
        && Object.keys(recovered).length === 2) {
      await complete(recovered.result, true);
      return;
    }
    if (!isRecord(recovered) || recovered.found !== false || Object.keys(recovered).length !== 1) {
      const reason = isRecord(recovered) && isNonempty(recovered.reason) ? recovered.reason
        : `Reconciliation '${recoveryOperation}' returned no authoritative outcome.`;
      throw await unknown(reason, new RuntimeError("R301_PROVIDER_RESULT", reason));
    }
  }

  // Check the remaining workflow once, just before the first new dispatch.
  // Completed effects and successful lookups need no action handler on replay.
  for (const next of unplanned) {
    providerHandler(providers, next.operation);
    const lookup = recoveryFor(catalog, next.operation).operation;
    if (lookup) providerHandler(providers, lookup);
  }
  unplanned.length = 0;
  const handler = providerHandler(providers, operation);
  if (!planned) {
    await journal.append({ type: "ActionPlanned", ...identity, input, recovery, recoveryOperation });
  }
  await journal.append({ type: "ActionDispatched", ...identity, recovery });
  previousReason = undefined;
  let output;
  try {
    output = await handler(structuredClone(frozenInput), {
      executionId, structuralIdentity, providerIdentity: structuredClone(identity.providerIdentity),
    });
  } catch (error) {
    if (error instanceof OutcomeUnknownError) throw await unknown(error.message, error);
    await journal.append({ type: "ActionFailed", ...identity,
      error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  try {
    output = providerOutput(output, operation);
  } catch (error) {
    await unknown(`Action '${label}' returned an unusable receipt.`, error);
    throw error;
  }
  await complete(output, false);
}

/** @param {unknown} value @param {string} operation */
function providerOutput(value, operation) {
  return snapshot(value, "R301_PROVIDER_RESULT", `Unserializable result from '${operation}'.`);
}

/** @param {Catalog} catalog @param {string} operation */
function recoveryFor(catalog, operation) {
  const contract = catalog.operations[operation];
  if (!contract) throw new RuntimeError("R001_IR_REJECTED", `Missing contract for '${operation}'.`);
  return contract.recovery;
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
