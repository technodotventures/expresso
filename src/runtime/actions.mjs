import { isDeepStrictEqual, types } from "node:util";
import { isRecord } from "../core/data.mjs";
import { isNonempty } from "../language/grammar.mjs";
import { OutcomeUnknownError, RuntimeError } from "./errors.mjs";
import { evaluate, evaluateRecord, isValue } from "./expressions.mjs";
import { checkExecution } from "./journal.mjs";
import { providerData, providerOutput, recoveryFor } from "./providers.mjs";

/** @import { ActionStep } from "../compiler/compile.mjs" */
/** @import { Journal } from "./journal.mjs" */
/** @import { Run } from "./providers.mjs" */

/** @param {ActionStep} step @param {Run} run */
export async function executeAction(step, run) {
  const { catalog, handlerFor, environment, executionId, journal, sites, unplanned } = run;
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
  checkExecution(sites, run.hash);
  const previousReason = last?.type === "ActionOutcomeUnknown" ? last.reason : undefined;
  const { unknown, complete, dispatch } = actionEvents(journal, executionId, step, identity, previousReason);

  if (planned && recovery === "manual") {
    const reason = previousReason ?? `Action '${operation}' has an unconfirmed dispatch and requires manual recovery.`;
    await unknown(reason);
    throw new RuntimeError("R201_MANUAL_RECOVERY", `Action '${label}' requires manual recovery.`, { reason });
  }
  if (planned && recoveryOperation) {
    const reconcile = handlerFor(recoveryOperation);
    let recovered;
    try {
      const response = reconcile(structuredClone({
        provider_identity: planned.providerIdentity,
        structural_identity: structuralIdentity,
        original_input: planned.input,
      }), { executionId, structuralIdentity: `${structuralIdentity}/reconcile` });
      // Awaiting arbitrary objects runs their "then" accessor before validation.
      recovered = providerData(types.isPromise(response) ? await response : response, recoveryOperation);
    } catch (cause) {
      throw await unknown(`Reconciliation '${recoveryOperation}' did not establish the action's outcome.`, cause);
    }
    const reply = isRecord(recovered) && Object.hasOwn(recovered, "found") ? recovered : null;
    if (reply?.found === true && Object.hasOwn(reply, "result") && isValue(reply.result)
        && Object.keys(reply).length === 2) {
      await complete(reply.result, true);
      return;
    }
    if (reply?.found !== false || Object.keys(reply).length !== 1) {
      const reason = isRecord(recovered) && isNonempty(recovered.reason) ? recovered.reason
        : `Reconciliation '${recoveryOperation}' returned no authoritative outcome.`;
      throw await unknown(reason, new RuntimeError("R301_PROVIDER_RESULT", reason));
    }
  }

  // Check the remaining workflow once, just before the first new dispatch.
  // Completed effects and successful lookups need no action handler on replay.
  for (const next of unplanned) {
    handlerFor(next.operation);
    const lookup = recoveryFor(catalog, next.operation).operation;
    if (lookup) handlerFor(lookup);
  }
  unplanned.length = 0;
  const handler = handlerFor(operation);
  if (!planned) {
    await journal.append({ type: "ActionPlanned", ...identity, input, recovery,
      ...(recoveryOperation && { recoveryOperation }),
      executionHash: run.hash });
  }
  await dispatch();
  let output;
  try {
    output = handler(structuredClone(frozenInput), {
      executionId, structuralIdentity, providerIdentity: structuredClone(identity.providerIdentity),
    });
    if (types.isPromise(output)) output = await output;
  } catch (error) {
    if (error instanceof OutcomeUnknownError) throw await unknown(error.message, error);
    try {
      await journal.append({ type: "ActionFailed", ...identity,
        error: error instanceof Error ? error.message : String(error) });
    } catch (writeError) {
      throw new RuntimeError("R003_JOURNAL", `Could not record the failure of '${operation}'.`, undefined,
        { cause: new AggregateError([error, writeError], "Provider and journal both failed.") });
    }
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

/**
 * @param {Journal} journal
 * @param {string} executionId
 * @param {ActionStep} step
 * @param {{ structuralIdentity: string, operation: string, providerIdentity: unknown }} identity
 * @param {string} [previousReason]
 */
function actionEvents(journal, executionId, { label, recovery }, identity, previousReason) {
  async function dispatch() {
    await journal.append({ type: "ActionDispatched", ...identity, recovery });
    previousReason = undefined;
  }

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
          event.type === "ActionCompleted" && event.structuralIdentity === identity.structuralIdentity);
      } catch (readError) {
        throw new OutcomeUnknownError(reason, {
          cause: new AggregateError([cause, readError], "Could not confirm the journal write."),
        });
      }
      if (committed) throw new OutcomeUnknownError(reason, { cause });
      throw await unknown(reason, cause);
    }
  }

  return { dispatch, unknown, complete };
}
