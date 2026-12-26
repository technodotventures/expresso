import { isDeepStrictEqual } from "node:util";
import { isNonempty } from "../language/grammar.mjs";
import { RuntimeError, snapshot } from "./errors.mjs";

/** @import { Step } from "../compiler/compile.mjs" */
/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ type: string, structuralIdentity: string, operation?: string,
 *   input?: Values, output?: unknown, recovery?: string, recoveryOperation?: string,
 *   providerIdentity?: unknown, recovered?: boolean, error?: string, reason?: string,
 *   sequence?: number, recordedAt?: string }} Entry
 * @typedef {{ append(entry: Entry): unknown, snapshot(executionId?: string): Entry[] | Promise<Entry[]> }} Journal
 * @typedef {{ plan: Entry, completion?: Entry, reason?: string }} Site
 */

export class MemoryJournal {
  /** @type {Entry[]} */
  #entries;
  /** @type {Map<string, Entry[]>} */
  #executions;

  /** @param {Entry[]} entries */
  constructor(entries = []) {
    this.#entries = structuredClone(entries);
    this.#executions = Map.groupBy(this.#entries, owner);
  }

  /** @param {Entry} entry */
  append(entry) {
    const frozen = structuredClone({
      ...entry,
      sequence: (this.#entries.at(-1)?.sequence ?? this.#entries.length) + 1,
      recordedAt: new Date().toISOString(),
    });
    const id = owner(frozen);
    const entries = this.#executions.get(id);
    if (entries) entries.push(frozen);
    else this.#executions.set(id, [frozen]);
    this.#entries.push(frozen);
    return structuredClone(frozen);
  }

  /** @param {string} type @param {string} structuralIdentity */
  find(type, structuralIdentity) {
    const found = this.#entries.findLast(entry =>
      entry.type === type && entry.structuralIdentity === structuralIdentity);
    return found ? structuredClone(found) : null;
  }

  /** @param {string} [executionId] */
  snapshot(executionId) {
    const entries = executionId === undefined ? this.#entries : this.#executions.get(executionId) ?? [];
    return structuredClone(entries);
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
    const action = step.kind === "action";
    if (!site) {
      if (entry.type !== (action ? "ActionPlanned" : "ObservationPlanned")) invalidHistory();
      sites.set(key, { plan: entry });
      continue;
    }
    if (entry.operation !== site.plan.operation) invalidHistory();
    if (action) {
      if (!isDeepStrictEqual(entry.providerIdentity, site.plan.providerIdentity)) {
        throw new RuntimeError("R200_IDENTITY_DRIFT", `Inconsistent journal identity for '${step.label}'.`);
      }
      if (entry.type === "ActionDispatched" || entry.type === "ActionOutcomeUnknown") {
        if (entry.recovery !== site.plan.recovery) {
          throw new RuntimeError("R204_ACTION_PLAN_DRIFT", `Inconsistent recovery for '${step.label}'.`);
        }
        if (entry.type === "ActionOutcomeUnknown" && !isNonempty(entry.reason)) invalidHistory();
        site.reason = entry.type === "ActionOutcomeUnknown" ? entry.reason : undefined;
        continue;
      }
      if (entry.type === "ActionFailed") continue;
    }
    if (entry.type !== (action ? "ActionCompleted" : "ObservationCommitted")) invalidHistory();
    site.completion = entry;
    index++;
  }
  return { entries, sites, unplanned: ordered.slice(sites.size), complete: index === ordered.length };
}
