/** @import { Location } from "../language/model.d.ts" */

/**
 * @typedef {{code: string, message: string, location?: Location, repair?: string,
 *   details?: object, severity?: "error" | "blocker" | "warning" | "info"}} Issue
 * @typedef {ReturnType<typeof diagnostic>} Diagnostic
 * @typedef {ReturnType<typeof resultFromDiagnostics>} Result
 */

/** @param {Issue} item */
export function diagnostic({ severity = "error", ...item }) {
  return { ...item, severity };
}

const counters = /** @type {const} */ ({
  error: "errors", blocker: "blockers", warning: "warnings", info: "info",
});

/** @param {Diagnostic[]} diagnostics */
export function resultFromDiagnostics(diagnostics) {
  const summary = { errors: 0, blockers: 0, warnings: 0, info: 0 };
  for (const item of diagnostics) summary[counters[item.severity]]++;
  return {
    ok: summary.errors === 0,
    executable: summary.errors === 0 && summary.blockers === 0,
    diagnostics,
    summary,
  };
}

/** @param {Diagnostic} item */
export function formatDiagnostic(item, file = "<source>") {
  const where = item.location
    ? `${file}:${item.location.line}:${item.location.column}`
    : file;
  const repair = item.repair ? `\n  repair: ${item.repair}` : "";
  return `${where} ${item.severity.toUpperCase()} ${item.code}: ${item.message}${repair}`;
}
