import { RuntimeError, snapshot } from "./errors.mjs";
import { isValue } from "./expressions.mjs";
import { isJsonData } from "../language/grammar.mjs";

/** @import { ActionStep, ObservationStep } from "../compiler/compile.mjs" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Journal, Site } from "./journal.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ executionId: string, structuralIdentity: string, providerIdentity?: unknown }} Context
 * @typedef {(input: Values, context: Context) => unknown} Handler
 * @typedef {Record<string, Handler>} Providers
 * @typedef {{ catalog: Catalog, providers: Providers, executionId: string, journal: Journal }} Host
 * @typedef {Host & { environment: Values, sites: Map<string, Site>, hash: string,
 *   unplanned: (ActionStep | ObservationStep)[] }} Run
 */

/** @param {unknown} value @param {string} operation */
export function providerData(value, operation) {
  // Check before cloning. A clone can drop extra fields on an inconclusive lookup.
  const message = `Unserializable result from '${operation}'.`;
  if (!isJsonData(value)) throw new RuntimeError("R301_PROVIDER_RESULT", message);
  return snapshot(value, "R301_PROVIDER_RESULT", message);
}

/** @param {unknown} value @param {string} operation */
export function providerOutput(value, operation) {
  const output = providerData(value, operation);
  if (!isValue(output)) {
    throw new RuntimeError("R301_PROVIDER_RESULT", `Invalid result from '${operation}'.`);
  }
  return output;
}

/** @param {Catalog} catalog @param {string} operation */
export function recoveryFor(catalog, operation) {
  const contract = catalog.operations[operation];
  if (!contract) throw new RuntimeError("R001_IR_REJECTED", `Missing contract for '${operation}'.`);
  return contract.recovery;
}

/** @param {Providers} providers @param {string} operation */
export function providerHandler(providers, operation) {
  const handler = providers[operation];
  if (!Object.hasOwn(providers, operation) || typeof handler !== "function") {
    throw new RuntimeError("R300_PROVIDER_UNAVAILABLE",
      `No trusted host implementation exists for '${operation}'.`);
  }
  return handler;
}
