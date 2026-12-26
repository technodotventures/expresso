import { isDeepStrictEqual } from "node:util";
import { isNonempty } from "../language/grammar.mjs";
import { RuntimeError, snapshot } from "./errors.mjs";
import { canonicalJson, isValue } from "./expressions.mjs";

/** @import { IR, Step } from "../compiler/compile.mjs" */
/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ type: string, structuralIdentity: string, operation?: string,
 *   input?: Values, output?: unknown, recovery?: string, recoveryOperation?: string,
 *   providerIdentity?: unknown, recovered?: boolean, error?: string, reason?: string,
 *   executionHash?: string, sequence?: number, recordedAt?: string }} Entry
 * @typedef {{ append(entry: Entry): unknown, snapshot(executionId?: string): Entry[] | Promise<Entry[]> }} Journal
 * @typedef {{ plan: Entry, last: Entry }} Site
 */

export class MemoryJournal {
  /** @type {Entry[]} */
  #entries;
  /** @type {Map<string, Entry[]>} */
  #executions;
  #sequence = 0;

  /** @param {Entry[]} entries */
  constructor(entries = []) {
    if (!Array.isArray(entries)) invalidHistory();
    this.#entries = snapshot(entries, "R003_JOURNAL", "Journal entries must be serializable.");
    this.#executions = Map.groupBy(this.#entries, owner);
    // A restore may concatenate per-execution snapshots in any order.
    for (const entry of this.#entries) {
      if (entry.sequence === undefined) continue;
      if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 1) invalidHistory();
      this.#sequence = Math.max(this.#sequence, entry.sequence);
    }
  }

  /** @param {Entry} entry */
  append(entry) {
    if (this.#sequence === Number.MAX_SAFE_INTEGER) invalidHistory();
    const frozen = snapshot({
      ...entry,
      sequence: this.#sequence + 1,
      recordedAt: new Date().toISOString(),
    }, "R003_JOURNAL", "Journal entries must be serializable.");
    const id = owner(frozen);
    const entries = this.#executions.get(id);
    if (entries) entries.push(frozen);
    else this.#executions.set(id, [frozen]);
    this.#entries.push(frozen);
    this.#sequence = frozen.sequence;
    return structuredClone(frozen);
  }

  /** @param {string} [executionId] */
  snapshot(executionId) {
    const entries = executionId === undefined ? this.#entries : this.#executions.get(executionId) ?? [];
    return structuredClone(entries);
  }
}

/** @param {Journal} journal @param {Entry} entry */
export function appendEvent(journal, entry) {
  // Storage adapters may redact or annotate the object they receive.
  return journal.append(structuredClone(entry));
}

/** @param {IR} ir @param {Values} input @param {Catalog} catalog */
export function executionHash({ workflow, steps }, input, catalog) {
  const contracts = steps.flatMap(step => {
    if (step.kind === "validate") return [];
    const contract = catalog.operations[step.operation];
    if (!contract) invalidHistory();
    const { capability, providerIdentity, recovery } = contract;
    return [[capability, providerIdentity, recovery.mode, recovery.operation]];
  });
  try {
    const program = canonicalJson([workflow.name, workflow.input, steps], true);
    return Bun.SHA256.hash(program + "\n" + canonicalJson([input, contracts]), "hex");
  } catch (cause) {
    throw new RuntimeError("R001_IR_REJECTED", "Cannot serialize workflow or provider contracts.", undefined, { cause });
  }
}

/** @param {Map<string, Site>} sites @param {string} hash */
export function checkExecution(sites, hash) {
  const first = sites.values().next().value;
  if (first && first.plan.executionHash !== hash) {
    throw new RuntimeError("R006_EXECUTION_DRIFT",
      "The journal does not match this workflow, its input and its provider contracts.");
  }
}

/** @returns {never} */
function invalidHistory() {
  throw new RuntimeError("R003_JOURNAL", "Journal events must follow the workflow's provider sites in order.");
}

/** @param {Entry} entry */
function owner(entry) {
  if (typeof entry?.structuralIdentity !== "string") invalidHistory();
  // IDs can contain slashes, and labels can contain additional site markers.
  const match = /^(.+?)\/[A-Za-z_][A-Za-z0-9_-]*\/(?:action|observe):/s.exec(entry.structuralIdentity);
  if (!match?.[1]) invalidHistory();
  return match[1];
}

/** @param {Journal} journal @param {string} executionId @param {Step[]} steps */
export async function readHistory(journal, executionId, steps) {
  const events = await journal.snapshot(executionId);
  if (!Array.isArray(events)) invalidHistory();
  const selected = events.filter(entry => owner(entry) === executionId);
  const entries = snapshot(selected, "R003_JOURNAL", "Journal entries must be serializable.");
  const ordered = steps.filter(step => step.kind !== "validate");
  /** @type {Map<string, Site>} */
  const sites = new Map();
  let index = 0;
  let sequence = 0;
  for (const entry of entries) {
    if (entry.sequence !== undefined) {
      if (!Number.isSafeInteger(entry.sequence) || entry.sequence <= sequence) invalidHistory();
      sequence = entry.sequence;
    }
    const step = ordered[index];
    const key = entry.structuralIdentity;
    if (!step || key !== `${executionId}/${step.structuralSite}`) invalidHistory();
    const site = sites.get(key);
    if (!site) {
      if (entry.type !== (step.kind === "action" ? "ActionPlanned" : "ObservationPlanned")) invalidHistory();
      if (entry.executionHash !== entries[0]?.executionHash) invalidHistory();
      sites.set(key, { plan: entry, last: entry });
      continue;
    }
    if (entry.operation !== site.plan.operation) invalidHistory();
    if (step.kind === "action") {
      checkActionEvent(site, entry, step.label);
    } else if (entry.type !== "ObservationCommitted") invalidHistory();
    site.last = entry;
    if (entry.type === "ActionCompleted" || entry.type === "ObservationCommitted") {
      if (!isValue(entry.output)) invalidHistory();
      index++;
    }
  }
  return { entries, sites, unplanned: ordered.slice(sites.size), complete: index === ordered.length };
}

/** @param {Site} site @param {Entry} entry @param {string} label */
function checkActionEvent({ plan, last }, entry, label) {
  if (!isDeepStrictEqual(entry.providerIdentity, plan.providerIdentity)) {
    throw new RuntimeError("R200_IDENTITY_DRIFT", `Inconsistent journal identity for '${label}'.`);
  }
  if ((entry.type === "ActionDispatched" || entry.type === "ActionOutcomeUnknown")
      && entry.recovery !== plan.recovery) {
    throw new RuntimeError("R204_ACTION_PLAN_DRIFT", `Inconsistent recovery for '${label}'.`);
  }
  switch (entry.type) {
    case "ActionDispatched":
      if (plan.recovery === "manual" && last !== plan) invalidHistory();
      break;
    case "ActionOutcomeUnknown":
      if (!isNonempty(entry.reason)) invalidHistory();
      break;
    case "ActionFailed":
      if (last.type !== "ActionDispatched" || typeof entry.error !== "string") invalidHistory();
      break;
    case "ActionCompleted":
      if (entry.recovered === true) {
        if (plan.recovery !== "reconcile" && plan.recovery !== "manual") invalidHistory();
      } else if (entry.recovered !== false || last.type !== "ActionDispatched") invalidHistory();
      break;
    default:
      invalidHistory();
  }
}
