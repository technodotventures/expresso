import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import bundled from "../../providers/catalog.json" with { type: "json" };
import { diagnostic, formatDiagnostic, resultFromDiagnostics } from "../core/diagnostics.mjs";
import { parse } from "../language/parser.mjs";
import { CatalogError, loadCatalog } from "../providers/catalog.mjs";
import { verifyProgram } from "../verifier/source-verifier.mjs";

/** @import { Catalog } from "../providers/catalog.mjs" */
/** @import { Result } from "../core/diagnostics.mjs" */
/** @typedef {"catalog" | "out" | "model-command" | "max-rounds"} ValueOption */

/** @param {string[]} args */
export function jsonRequested(args) {
  const end = args.indexOf("--");
  const flag = args.indexOf("--json");
  return flag !== -1 && (end === -1 || flag < end);
}

/** @param {string[]} args @param {(ValueOption | "json")[]} allowed */
export function options(args, allowed = []) {
  /** @type {Partial<Record<ValueOption, string>> & {json?: boolean}} */
  const flags = {};
  const positional = [];
  const remaining = args.values();
  for (const arg of remaining) {
    if (arg === "--") {
      positional.push(...remaining);
      break;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const key = allowed.find(name => arg === `--${name}`);
    if (!key) throw new Error(`Unknown option '${arg}'.`);
    if (Object.hasOwn(flags, key)) throw new Error(`Duplicate option '${arg}'.`);
    if (key === "json") {
      flags.json = true;
    } else {
      const value = remaining.next().value;
      if (!value || value.startsWith("-")) throw new Error(`Option '${arg}' requires a value.`);
      flags[key] = value;
    }
  }
  return { positional, ...flags };
}

/** @param {string[]} positional @param {string} command */
export function singleFile(positional, command) {
  if (positional.length !== 1 || !positional[0]) throw new Error(`${command} requires exactly one file.`);
  return resolve(positional[0]);
}

/** @param {string} file @param {string} [requested] */
export async function catalogPath(file, requested) {
  if (requested) return resolve(requested);
  for (const path of new Set([resolve(dirname(file), "providers.json"), resolve("expresso/providers.json")])) {
    try {
      await lstat(path);
      return path;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return null;
}

/** @param {string} file @param {string | null} [path] */
export async function readWorkflow(file, path) {
  const source = await Bun.file(file).text();
  const catalog = path ? await loadCatalog(path) : /** @type {Catalog} */ (bundled);
  return { source, catalog, parsed: parse(source) };
}

/** @param {string[]} args */
export async function checkCommand(args) {
  const { positional, json, catalog: requested } = options(args, ["catalog", "json"]);
  const file = singleFile(positional, "check");
  const path = await catalogPath(file, requested);
  const { parsed, catalog } = await readWorkflow(file, path);
  emitResult(parsed.ast ? verifyProgram(parsed.ast, catalog) : parsed, file, json);
}

/** @param {Result} result @param {string} file */
export function emitResult(result, file, json = false) {
  process.exitCode = !result.ok ? 1 : result.executable ? 0 : 2;
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const item of result.diagnostics) console.log(formatDiagnostic(item, file));
  const status = !result.ok ? "REJECTED" : result.executable ? "VERIFIED" : "ADMISSIBLE BUT BLOCKED";
  console.log(`${status} ${file}`);
}

/** @param {unknown} error */
export function reportError(error, json = false) {
  const message = error instanceof Error ? error.message : String(error);
  const diagnostics = error instanceof CatalogError ? error.diagnostics
    : [diagnostic({ code: "CLI001", message, repair: "Check command arguments and file access." })];
  if (json) {
    console.log(JSON.stringify(resultFromDiagnostics(diagnostics), null, 2));
  } else {
    console.error(`ERROR: ${message}`);
    if (error instanceof CatalogError) {
      for (const item of diagnostics) console.error(formatDiagnostic(item));
    }
  }
  process.exitCode = 1;
}
