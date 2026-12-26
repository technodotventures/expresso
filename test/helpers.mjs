import assert from "node:assert/strict";
import { compile } from "../src/compiler/compile.mjs";
import { parse } from "../src/language/parser.mjs";
import { loadCatalog } from "../src/providers/catalog.mjs";

/** @param {string} path */
export function fixture(path) {
  return Bun.file(path).text();
}

export async function foundation() {
  const source = await fixture("examples/refund.expresso");
  const catalog = await loadCatalog("providers/catalog.json");
  const parsed = parse(source);
  if (!parsed.ast) throw new Error("Foundation example did not parse.");
  const compiled = compile(parsed.ast, catalog, { source });
  if (!compiled.executable || !compiled.ir) throw new Error("Foundation example did not compile.");
  return { source, catalog, parsed: { ...parsed, ast: parsed.ast }, compiled: { ...compiled, ir: compiled.ir } };
}

export { default as input } from "../examples/refund.input.json" with { type: "json" };

export const runtimeGrants = [
  "ai.propose_refund",
  "payments.refund",
  "payments.lookup_refund",
];

/** @param {string[]} args */
export async function runScript(args, cwd = process.cwd(), expectedCode = 0) {
  const child = Bun.spawn([process.execPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== expectedCode) {
    throw new Error(`Expected code ${expectedCode}, received ${code} from ${args.join(" ")}\n${stderr}\n${stdout}`);
  }
  return { stdout, stderr };
}

/** @param {import("../src/providers/catalog.mjs").Catalog} catalog @param {string} name */
export function operation(catalog, name) {
  const contract = catalog.operations[name];
  assert.ok(contract, `Expected fixture operation '${name}'.`);
  return contract;
}
