/** @import { Values } from "./expressions.mjs" */
/**
 * @typedef {{ type: string, structuralIdentity: string, operation?: string,
 *   input?: Values, output?: unknown, recovery?: string, recoveryOperation?: string,
 *   providerIdentity?: unknown, recovered?: boolean, error?: string,
 *   sequence?: number, recordedAt?: string }} Entry
 * @typedef {Pick<MemoryJournal, "find" | "append" | "snapshot">} Journal
 */

export class MemoryJournal {
  /** @type {Entry[]} */
  #entries;
  /** @type {Map<string, Entry>} */
  #latest = new Map();

  /** @param {Entry[]} entries */
  constructor(entries = []) {
    this.#entries = structuredClone(entries);
    for (const entry of this.#entries) this.#index(entry);
  }

  /** @param {Entry} entry */
  #index(entry) {
    this.#latest.set(`${entry.type}:${entry.structuralIdentity}`, entry);
  }

  /** @param {Entry} entry */
  append(entry) {
    const frozen = structuredClone({
      ...entry,
      sequence: this.#entries.length + 1,
      recordedAt: new Date().toISOString(),
    });
    this.#entries.push(frozen);
    this.#index(frozen);
    return structuredClone(frozen);
  }

  /** @param {string} type @param {string} structuralIdentity */
  find(type, structuralIdentity) {
    const found = this.#latest.get(`${type}:${structuralIdentity}`);
    return found ? structuredClone(found) : null;
  }

  snapshot() {
    return structuredClone(this.#entries);
  }
}
