import { dirname } from "node:path";
import { types } from "node:util";
import { filePath, readText } from "../core/files.mjs";
import { isJsonData, isRecord } from "../core/data.mjs";
import { isNonempty } from "../language/grammar.mjs";
import { loadCatalog } from "../providers/catalog.mjs";
import { checkSource } from "../verifier/source-verifier.mjs";

/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/**
 * @typedef {{ id: string, surface: string, prompt: string, catalog: string, attemptFiles?: string[] }} Task
 * @typedef {{ task: Task, attempt: number, diagnostics: Diagnostic[], catalog: Catalog }} Request
 * @typedef {string | { source: string, metadata?: unknown }} Generation
 * @typedef {{ name: string, generate: (request: Request) => Generation | Promise<Generation> }} Adapter
 * @typedef {{ status: string, repairRounds: number, rounds: { diagnosticCodes: string[] }[] }} Measurement
 */

/** @param {unknown} tasks @returns {asserts tasks is Task[]} */
function validateTasks(tasks) {
  if (!isJsonData(tasks) || !Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("Experiment tasks must be a nonempty array of plain JSON data.");
  }
  const ids = new Set();
  for (const task of tasks) {
    if (!isRecord(task) || !isNonempty(task.id) || !isNonempty(task.surface)
        || (task.surface === "expresso" && (!isNonempty(task.prompt) || !isNonempty(task.catalog)))) {
      throw new Error("Each Expresso task requires an id, surface, prompt and catalog.");
    }
    if (task.attemptFiles !== undefined
        && (!Array.isArray(task.attemptFiles) || ![...task.attemptFiles].every(isNonempty))) {
      throw new Error(`Task '${task.id}' requires nonempty paths in attemptFiles.`);
    }
    if (ids.has(task.id)) throw new Error(`Duplicate task id '${task.id}'.`);
    ids.add(task.id);
  }
}

/** @param {string} path */
export async function loadTasks(path) {
  const file = filePath(path);
  const tasks = JSON.parse(await readText(file));
  validateTasks(tasks);
  return { tasks, tasksDirectory: dirname(file) };
}

/** @param {Task[]} tasks @param {string} directory */
async function prepareTasks(tasks, directory) {
  validateTasks(tasks);
  /** @type {Map<string, Promise<Catalog>>} */
  const catalogs = new Map();
  return Promise.all(tasks.map(async ({ id, surface, prompt, catalog, attemptFiles }) => {
    if (surface !== "expresso") return { id, surface };
    const task = { id, surface, prompt, catalog, attemptFiles: attemptFiles?.slice() };
    const path = filePath(catalog, directory);
    const loading = catalogs.get(path) ?? loadCatalog(path);
    catalogs.set(path, loading);
    return { id, surface, task, contract: await loading };
  }));
}

/** @param {{tasks: Task[], tasksDirectory: string, adapter: Adapter, maxRounds?: number}} options */
export async function runExperiment({
  tasks,
  tasksDirectory,
  adapter,
  maxRounds = 4,
}) {
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
    throw new Error("--max-rounds must be a positive integer.");
  }
  const prepared = await prepareTasks(tasks, tasksDirectory);
  const results = [];
  for (const { id, surface, task, contract } of prepared) {
    if (!task) {
      results.push({
        taskId: id,
        surface,
        status: "unsupported-surface",
        repairRounds: 0,
        rounds: [],
      });
      continue;
    }

    const facts = catalogForAuthoring(contract);
    const rounds = [];
    /** @type {Diagnostic[]} */
    let diagnostics = [];
    let status = "round-limit";

    for (let attempt = 1; attempt <= maxRounds; attempt += 1) {
      const response = adapter.generate(structuredClone({ task, attempt, diagnostics, catalog: facts }));
      const generated = types.isPromise(response) ? await response : response;
      if (!isJsonData(generated)) {
        throw new Error("Adapter response and metadata must contain only JSON data.");
      }
      const source = typeof generated === "string" ? generated : generated?.source;
      if (typeof source !== "string") throw new Error("Adapter must supply a workflow source string.");
      const modelMetadata = typeof generated === "string" ? undefined : generated.metadata;
      const checked = checkSource(source, contract);
      diagnostics = checked.diagnostics;
      rounds.push({
        attempt,
        ok: checked.ok,
        executable: checked.executable,
        diagnosticCodes: diagnostics.map((item) => item.code),
        diagnostics,
        ...(modelMetadata !== undefined && { modelMetadata: structuredClone(modelMetadata) }),
      });
      if (checked.ok || checked.summary.blockers > 0) {
        status = checked.executable ? "verified" : "blocked";
        break;
      }
    }

    results.push({
      taskId: id,
      surface,
      adapter: adapter.name,
      status,
      repairRounds: Math.max(0, rounds.length - 1),
      rounds,
    });
  }

  return {
    experimentVersion: "1",
    createdAt: new Date().toISOString(),
    totals: summarize(results),
    results,
  };
}

/** @param {Catalog} catalog @returns {Catalog} */
function catalogForAuthoring(catalog) {
  return {
    catalogVersion: catalog.catalogVersion,
    operations: Object.fromEntries(
      Object.entries(catalog.operations).map(([name, operation]) => [
        name,
        {
          kind: operation.kind,
          ...(operation.kind === "action" && operation.providerIdentity && {
            capability: operation.capability,
            providerIdentity: {
              field: operation.providerIdentity.field,
              source: operation.providerIdentity.source,
              transmittedAs: operation.providerIdentity.transmittedAs,
            },
          }),
          recovery: {
            mode: operation.recovery.mode,
            operation: operation.recovery.operation,
            evidence: {
              level: operation.recovery.evidence.level,
              source: operation.recovery.evidence.source,
            },
          },
        },
      ]),
    ),
  };
}

/** @param {Measurement[]} results */
function summarize(results) {
  const verified = results.filter((item) => item.status === "verified");
  /** @type {Record<string, number>} */
  const diagnosticFrequency = {};
  for (const result of results) {
    for (const round of result.rounds) {
      for (const code of round.diagnosticCodes) {
        diagnosticFrequency[code] = (diagnosticFrequency[code] ?? 0) + 1;
      }
    }
  }
  return {
    tasks: results.length,
    verified: verified.length,
    verificationRate: verified.length / results.length,
    meanRepairRounds: verified.length === 0
      ? null
      : verified.reduce((sum, item) => sum + item.repairRounds, 0) / verified.length,
    diagnosticFrequency,
  };
}
