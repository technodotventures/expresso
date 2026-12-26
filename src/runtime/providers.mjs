import { RuntimeError, snapshot } from "./errors.mjs";
import { isValue } from "./expressions.mjs";

/** @import { ActionStep, ObservationStep } from "../compiler/compile.mjs" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Journal, Site } from "./journal.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ executionId: string, structuralIdentity: string, providerIdentity?: unknown }} Context
 * @typedef {(input: Values, context: Context) => unknown} Handler
 * @typedef {Record<string, Handler>} Providers
 * @typedef {{ catalog: Catalog, providers: Providers, executionId: string, journal: Journal }} Host
 * @typedef {Omit<Host, "providers"> & { handlerFor: (operation: string) => Handler,
 *   environment: Values, sites: Map<string, Site>, hash: string,
 *   unplanned: (ActionStep | ObservationStep)[] }} Run
 */

/** @param {unknown} value @param {string} operation */
export function providerData(value, operation) {
  return snapshot(value, "R301_PROVIDER_RESULT", `Unserializable result from '${operation}'.`);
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

/** @param {Host} host */
export function bindProviders(host) {
  // Preserve data properties at load. Resolve lazy handlers once, only when needed.
  const property = Object.getOwnPropertyDescriptor(host, "providers");
  /** @type {Providers | undefined} */
  let source = property?.value;
  let definitions = source && Object.getOwnPropertyDescriptors(source);
  /** @type {Map<string, Handler>} */
  const resolved = new Map();

  /** @param {string} operation @returns {Handler} */
  return operation => {
    const cached = resolved.get(operation);
    if (cached) return cached;
    if (!definitions) {
      source = host.providers;
      definitions = Object.getOwnPropertyDescriptors(source ?? {});
    }
    const field = Object.hasOwn(definitions, operation) ? definitions[operation] : undefined;
    const handler = field?.get ? field.get.call(source) : field?.value;
    if (typeof handler !== "function") {
      throw new RuntimeError("R300_PROVIDER_UNAVAILABLE",
        `No trusted host implementation exists for '${operation}'.`);
    }
    resolved.set(operation, handler);
    return handler;
  };
}
