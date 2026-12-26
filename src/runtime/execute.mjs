import { isDeepStrictEqual, types } from "node:util";
import { isNonempty } from "../language/grammar.mjs";
import { verifyIR } from "../verifier/ir-verifier.mjs";
import { checkExecution, executionHash, openJournal, readHistory } from "./journal.mjs";
import { evaluate, evaluateRecord, validateInput } from "./expressions.mjs";
import { RuntimeError, snapshot } from "./errors.mjs";
import { executeAction } from "./actions.mjs";
import { bindProviders, providerOutput, recoveryFor } from "./providers.mjs";

/** @import { IR, ObservationStep } from "../compiler/compile.mjs" */
/** @import { Journal } from "./journal.mjs" */
/** @import { Values } from "./expressions.mjs" */
/** @import { Host, Run } from "./providers.mjs" */

/** @type {WeakMap<Journal, Set<string>>} */
const running = new WeakMap();

/** @param {Host & { ir: IR, input: unknown, runtimeGrants?: string[] }} request */
export async function execute(request) {
  const { executionId, journal } = request;
  if (!isNonempty(executionId) || /\/(?:observe|action):/.test(executionId)) {
    throw new RuntimeError("R002_EXECUTION_ID",
      "Supply a nonempty executionId without the reserved /observe: or /action: site markers.");
  }
  if (!journal || (typeof journal !== "object" && typeof journal !== "function")) {
    throw new RuntimeError("R003_JOURNAL", "A journal is required.");
  }

  // Reserve the ID before host accessors can re-enter execute on the same journal.
  const active = running.get(journal) ?? new Set();
  if (active.has(executionId)) {
    throw new RuntimeError("R005_IN_PROGRESS", "Execution is already running on this journal.");
  }
  running.set(journal, active);
  active.add(executionId);
  try {
    if (typeof journal.append !== "function" || typeof journal.snapshot !== "function") {
      throw new RuntimeError("R003_JOURNAL", "A journal must implement append and snapshot.");
    }
    // Verify the same snapshot that will run after asynchronous provider calls.
    const ir = snapshot(request.ir, "R001_IR_REJECTED", "Workflow IR must contain only serializable data.");
    const catalog = snapshot(request.catalog, "R001_IR_REJECTED", "Catalog must contain only serializable data.");
    const verification = verifyIR(ir, catalog, { runtimeGrants: request.runtimeGrants, requireRuntimeGrants: true });
    if (!verification.executable) {
      throw new RuntimeError("R001_IR_REJECTED", "Runtime verification rejected the workflow IR.",
        verification.diagnostics);
    }
    const { input: supplied = {} } = request;
    const input = snapshot(supplied, "R004_INPUT", "Workflow input must contain only serializable data.");
    validateInput(ir.workflow.input, input);
    /** @type {Values} */
    const environment = Object.create(null);
    environment.input = input;
    const handlerFor = bindProviders(request);
    const log = await openJournal(journal, executionId);
    const initial = readHistory(log.entries, executionId, ir.steps);
    const { sites, unplanned } = initial;
    const hash = executionHash(ir, input, catalog);
    const run = { executionId, journal: log, catalog, handlerFor, environment, sites, unplanned, hash };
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

    const history = initial.complete ? initial : readHistory(log.entries, executionId, ir.steps);
    checkExecution(history.sites, hash);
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
async function observe(step, { catalog, handlerFor, environment, executionId, journal, sites, hash }) {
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
  if (last?.type === "ObservationCommitted") return last.output;
  checkExecution(sites, hash);
  if (planned && recovery !== "repeatable") {
    throw new RuntimeError("R203_OBSERVATION_RECOVERY",
      `Observation '${step.label}' cannot repeat automatically.`, { recovery });
  }

  const handler = handlerFor(operation);
  if (!planned) {
    await journal.append({ type: "ObservationPlanned", structuralIdentity, operation, input, recovery,
      executionHash: hash });
  }
  const result = handler(structuredClone(frozenInput), { executionId, structuralIdentity });
  const output = providerOutput(types.isPromise(result) ? await result : result, operation);
  await journal.append({ type: "ObservationCommitted", structuralIdentity, operation, output });
  return output;
}
