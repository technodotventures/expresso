import { diagnostic, resultFromDiagnostics } from "../core/diagnostics.mjs";
import { isJsonData, isRecord } from "../core/data.mjs";
import { decodeUtf8 } from "../core/files.mjs";
import { isIdentifier, isNonempty, isPath } from "../language/grammar.mjs";

/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/**
 * @typedef {{ source: string, field: string, transmittedAs: string }} Identity
 * @typedef {{ level: string, source: string }} Evidence
 * @typedef {{ kind: "action" | "observation", capability?: string, providerIdentity?: Identity,
 *   recovery: { mode: string, operation?: string, evidence: Evidence } }} Operation
 * @typedef {{ catalogVersion: "1", operations: Record<string, Operation> }} Catalog
 */

const observationRecovery = new Set(["repeatable", "manual", "unknown"]);
export const actionRecovery = new Set(["idempotent_retry", "reconcile", "manual", "unknown"]);
const evidenceLevels = new Set([
  "unknown", "inferred", "developer_asserted", "documentation_backed",
  "conformance_tested", "provider_verified",
]);

export class CatalogError extends Error {
  /** @param {string | URL} path @param {Diagnostic[]} diagnostics */
  constructor(path, diagnostics) {
    super(`Invalid provider catalog: ${path}`);
    this.diagnostics = diagnostics;
  }
}

/** @param {string | URL} path @returns {Promise<Catalog>} */
export async function loadCatalog(path) {
  const bytes = await Bun.file(path).bytes();
  let catalog;
  try {
    catalog = JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new CatalogError(path, [diagnostic({
      code: "C001", message: "Provider catalog must be valid UTF-8 JSON.",
      repair: "Supply a JSON object containing catalogVersion and operations.",
    })]);
  }
  const validation = validateCatalog(catalog);
  if (!validation.ok) throw new CatalogError(path, validation.diagnostics);
  return catalog;
}

/** @param {unknown} catalog */
export function validateCatalog(catalog) {
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  /** @param {string} code @param {string} message @param {string} repair */
  function report(code, message, repair) {
    diagnostics.push(diagnostic({ code, message, repair }));
  }

  if (!isRecord(catalog) || !isJsonData(catalog)) {
    report("C001", "Provider catalog must be a plain JSON object.", "Supply JSON data without accessors or cycles.");
    return resultFromDiagnostics(diagnostics);
  }
  if (catalog.catalogVersion !== "1") {
    report("C002", "Unsupported catalogVersion.", "Supply a version '1' catalog.");
  }
  const operations = catalog.operations;
  if (!isRecord(operations)) {
    report("C003", "Invalid operations.", "Supply an object keyed by operation name.");
    return resultFromDiagnostics(diagnostics);
  }

  for (const [name, operation] of Object.entries(operations)) {
    if (!isPath(name) || !isRecord(operation)
        || (operation.kind !== "action" && operation.kind !== "observation")) {
      report("C004", `Invalid operation '${name}'.`, "Use a dotted name and kind action or observation.");
      continue;
    }
    const action = operation.kind === "action";
    if (action) {
      if (!isPath(operation.capability)) {
        report("C009", `Invalid capability for '${name}'.`, "Declare the capability required by the action.");
      }
      const identity = operation.providerIdentity;
      if (!isRecord(identity) || !isIdentifier(identity.field)
          || !isNonempty(identity.source) || !isNonempty(identity.transmittedAs)) {
        report("C010", `Invalid provider identity for '${name}'.`, "Specify source, field and transmittedAs.");
      }
    }

    const recovery = operation.recovery;
    if (!isRecord(recovery)) {
      report("C005", `Missing recovery for '${name}'.`, "Supply a recovery mode and evidence.");
      continue;
    }
    const { mode, evidence, operation: target } = recovery;
    const allowed = action ? actionRecovery : observationRecovery;
    if (typeof mode !== "string" || !allowed.has(mode)) {
      report("C006", `Invalid ${operation.kind} recovery for '${name}'.`, "Use an evidenced mode or unknown.");
    }
    if (!isRecord(evidence) || !isNonempty(evidence.source)
        || !isNonempty(evidence.level) || !evidenceLevels.has(evidence.level)
        || (evidence.level === "unknown" && mode !== "unknown")) {
      report("C007", `Invalid recovery evidence for '${name}'.`,
        "Give a recognized level and source. Use recovery unknown when evidence is unknown.");
    }

    if (mode !== "reconcile") {
      if (target !== undefined) {
        report("C008", `Unexpected recovery operation for '${name}'.`, "Only reconcile names an operation.");
      }
    } else if (!isPath(target)) {
      report("C008", `Missing reconciliation operation for '${name}'.`, "Name an authoritative lookup.");
    } else if (!Object.hasOwn(operations, target)) {
      report("C011", `Unknown reconciliation operation '${target}'.`, "Register the lookup in the catalog.");
    } else {
      const lookup = operations[target];
      if (!isRecord(lookup) || lookup.kind !== "observation"
          || !isRecord(lookup.recovery) || lookup.recovery.mode !== "repeatable") {
        report("C012", `Invalid reconciliation operation '${target}'.`,
          "Automatic reconciliation requires a repeatable observation.");
      }
    }
  }
  return resultFromDiagnostics(diagnostics);
}
