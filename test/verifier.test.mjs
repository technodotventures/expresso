import assert from "node:assert/strict";
import { test } from "bun:test";
import { compile } from "../src/compiler/compile.mjs";
import { parse } from "../src/language/parser.mjs";
import { verifyProgram } from "../src/verifier/source-verifier.mjs";
import { verifyIR } from "../src/verifier/ir-verifier.mjs";
import { fixture, compileExample, operation } from "./helpers.mjs";

test("accepts a validated, identity-stable action", async () => {
  const { parsed, catalog } = await compileExample();
  assert.ok(parsed.ast);
  const result = verifyProgram(parsed.ast, catalog);
  assert.equal(result.executable, true);
  assert.deepEqual(result.diagnostics, []);
});

test("rejects observed action input, observed identity, wrong recovery, and missing reconciliation grant", async () => {
  const source = await fixture("experiments/fixtures/refund.invalid.expresso");
  const { catalog } = await compileExample();
  const parsed = parse(source);
  assert.ok(parsed.ast);
  const result = verifyProgram(parsed.ast, catalog);
  assert.equal(result.ok, false);
  assert.deepEqual(
    new Set(result.diagnostics.map((item) => item.code)),
    new Set(["E202", "E203", "E205", "E106"]),
  );
});

test("admits recovery unknown but blocks execution", async () => {
  const { source, catalog } = await compileExample();
  const unknownSource = source.replace("recovery reconcile", "recovery unknown");
  const unknownCatalog = structuredClone(catalog);
  operation(unknownCatalog, "payments.refund").recovery = {
    mode: "unknown",
    evidence: { level: "unknown", source: "No provider evidence." },
  };
  const parsed = parse(unknownSource);
  assert.ok(parsed.ast);
  const result = verifyProgram(parsed.ast, unknownCatalog);
  assert.equal(result.ok, true);
  assert.equal(result.executable, false);
  assert.equal(result.diagnostics[0]?.code, "B206");
});

test("runtime IR verifier rejects a removed provider identity", async () => {
  const { catalog, compiled } = await compileExample();
  const ir = structuredClone(compiled.ir);
  const action = ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  Object.assign(action, { providerIdentity: null });
  const result = verifyIR(ir, catalog);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) => item.code === "I014"));
});

test("runtime IR verifier catches a tampered observe-to-action flow", async () => {
  const { catalog, compiled } = await compileExample();
  const ir = structuredClone(compiled.ir);
  const action = ir.steps.find((step) => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = {
    type: "Reference",
    path: ["proposal", "customer_id"],
  };
  action.input = {
    type: "RecordExpression",
    fields: {
      amount: {
        type: "Reference",
        path: ["proposal", "amount"],
      },
    },
  };
  const result = verifyIR(ir, catalog);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) => item.code === "IR_E202"));
  assert.ok(result.diagnostics.some((item) => item.code === "IR_E203"));
});

test("runtime IR verifier requires host grants independent of declarations", async () => {
  const { catalog, compiled } = await compileExample();
  const result = verifyIR(compiled.ir, catalog, {
    runtimeGrants: ["ai.propose_refund"],
  });
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((item) => item.code === "I100"));
});

test("verifies catalog structure and recovery evidence even for in-memory callers", async () => {
  const { parsed, compiled, catalog } = await compileExample();
  assert.ok(parsed.ast);
  const refund = operation(catalog, "payments.refund");
  for (const invalid of [
    null,
    { ...refund, capability: " " },
    { ...refund, providerIdentity: {} },
    { ...refund, recovery: { ...refund.recovery, evidence: { level: "unknown", source: "Unknown" } } },
    { ...refund, recovery: { ...refund.recovery, operation: "constructor" } },
    { ...refund, recovery: { ...refund.recovery, mode: "manual" } },
  ]) {
    const broken = structuredClone(catalog);
    Object.assign(broken.operations, { "payments.refund": invalid });
    assert.equal(verifyProgram(parsed.ast, broken).ok, false);
    assert.equal(verifyIR(compiled.ir, broken).ok, false);
  }
});

test("rejects shadowing, blank labels, undeclared input and unrelated observations", async () => {
  const { catalog, source } = await compileExample();
  for (const [program, code] of /** @type {const} */ ([
    [source.replace("let proposal", "let input"), "E109"],
    [source.replace("let refund", "let proposal"), "E109"],
    [source.replace("issue-refund", " "), "E104"],
    [source.replace("input.case_id", "input.typo"), "E110"],
    [source.replace("let refund", 'let other = observe "other" ai.propose_refund {} let refund')
      .replace("reason: proposal.reason", "reason: { text: other.reason }"), "E208"],
  ])) {
    const { ast } = parse(program);
    assert.ok(ast);
    const result = verifyProgram(ast, catalog);
    assert.ok(result.diagnostics.some(item => item.code === code), code);
    assert.equal(result.executable, false);
  }
});

test("checks nested IR shape, literal ranges, paths and schema before semantic analysis", async () => {
  const { catalog, compiled: { ir } } = await compileExample();
  const [observe, validate, action] = ir.steps;
  const cycle = { type: "RecordExpression", fields: {} };
  Object.assign(cycle.fields, { cycle });
  for (const step of [
    null, [], { ...observe, input: null }, { ...observe, input: cycle },
    { ...action, providerIdentity: { type: "Reference", path: "input" } },
    { ...action, providerIdentity: { type: "Reference", path: [] } },
    { ...action, providerIdentity: { type: "Literal", value: 1e30 } },
    { ...action, input: { type: "Literal", value: {} } },
    { ...validate, requirements: [null] },
    { ...validate, requirements: [{ type: "BinaryExpression", operator: "+" }] },
    { ...validate, value: null },
  ]) {
    const result = verifyIR({ ...ir, steps: [step] }, catalog);
    assert.ok(result.diagnostics.some(item => item.code.startsWith('I0')));
  }
  for (const input of [undefined, [], { type: "Schema", fields: { id: { type: "float" } } }]) {
    const result = verifyIR({ ...ir, workflow: { ...ir.workflow, input } }, catalog);
    assert.equal(result.diagnostics[0]?.code, "I016");
  }
});

test("compiled workflows own their data and survive a JSON round trip", async () => {
  const { parsed, compiled, catalog } = await compileExample();
  delete parsed.ast.input.fields.case_id;
  parsed.ast.statements.splice(0);
  const restored = JSON.parse(JSON.stringify(compiled.ir));
  assert.ok(Object.hasOwn(restored.workflow.input.fields, "case_id"));
  assert.equal(verifyIR(restored, catalog).executable, true);
});

test("operation kind errors never suggest an observation mode for an action", async () => {
  const { source, catalog } = await compileExample();
  const { ast } = parse(source.replaceAll("payments.refund", "ai.propose_refund"));
  assert.ok(ast);
  const result = verifyProgram(ast, catalog);
  assert.deepEqual(result.diagnostics.map(item => item.code), ["E102"]);
});

test("repair details contain only the provider facts needed for authoring", async () => {
  const { catalog } = await compileExample();
  Object.assign(operation(catalog, "payments.refund").recovery.evidence, { internal: "omit-this" });
  const { ast } = parse(await fixture("experiments/fixtures/refund.invalid.expresso"));
  assert.ok(ast);
  const result = verifyProgram(ast, catalog);
  assert.ok(result.diagnostics.some(item => item.code === "E205"));
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /omit-this/);
});

test("tracks closed record fields and scalar types through validation and IR verification", async () => {
  const { source, catalog, compiled } = await compileExample();
  for (const [from, to, code] of /** @type {const} */ ([
    ["identity refund.refund_id", "identity refund.missing", "E110"],
    ["identity refund.refund_id", "identity refund.order_id.length", "E110"],
    ["proposal.amount > 0", "input.case_id > 0", "E112"],
    ["proposal.amount > 0", "proposal.amount < true", "E112"],
    ["proposal.amount > 0", "input.remaining_paid", "E209"],
    ["proposal.amount > 0", "{ ok: true }", "E209"],
  ])) {
    const { ast } = parse(source.replace(from, to));
    assert.ok(ast);
    const result = verifyProgram(ast, catalog);
    assert.equal(result.executable, false);
    assert.ok(result.diagnostics.some(issue => issue.code === code), to);
  }
  const action = compiled.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = { type: "Reference", path: ["refund", "constructor"] };
  assert.ok(verifyIR(compiled.ir, catalog).diagnostics.some(issue => issue.code === "IR_E110"));
});

test("preserves dynamic fields while checking nested records and validated aliases", async () => {
  const { catalog } = await compileExample();
  const source = `workflow Shapes {
    input { name: secret data: any enabled: boolean }
    let first = validate input {
      require input.enabled
      require input.name < "z"
      return { details: { id: input.data.id } }
    }
    let second = validate first {
      require first.details.id.allowed
      return first.details
    }
    let third = validate second { require true return second.id.name }
  }`;
  for (const [path, expected] of Object.entries({ "second.id.name": true, "second.typo.name": false })) {
    const { ast } = parse(source.replace("second.id.name", path));
    assert.ok(ast);
    assert.equal(verifyProgram(ast, catalog).executable, expected);
  }
});

test("rejects malformed programmatic inputs before compilation just as the IR verifier does", async () => {
  const { catalog, parsed: { ast } } = await compileExample();
  const [observe, validate, action] = ast.statements;
  assert.ok(observe?.type === "Observe" && validate?.type === "Validate" && action?.type === "Action");
  const cycle = { type: "RecordExpression", fields: {} };
  Object.assign(cycle.fields, { self: cycle });
  for (const program of [
    null, {}, { ...ast, name: "bad name" }, { ...ast, grants: Array(1) },
    { ...ast, input: { type: "Schema", fields: { id: { type: "float" } } } },
    ...[
      null, { ...observe, binding: "" }, { ...validate, requirements: null },
      { ...validate, requirements: [{ ...validate.requirements[0], operator: "+" }] },
      { ...validate, value: cycle }, { ...action, type: "Unsupported" },
      { ...action, input: { type: "Literal", value: true } },
      { ...action, identity: { type: "Literal", value: Infinity } },
    ].map(statement => ({ ...ast, statements: [statement] })),
  ]) {
    const result = verifyProgram(program, catalog);
    assert.ok(result.diagnostics[0]?.code === "E113" || result.diagnostics[0]?.code === "E111");
    assert.equal(result.executable, false);
  }
  Object.assign(validate, { requirements: null });
  assert.equal(compile(ast, catalog).ir, null);
});

test("unknown observation recovery blocks both source and IR before initial dispatch", async () => {
  const { parsed, catalog, compiled } = await compileExample();
  operation(catalog, "ai.propose_refund").recovery = {
    mode: "unknown", evidence: { level: "unknown", source: "No recovery contract" },
  };
  const checked = compile(parsed.ast, catalog);
  assert.equal(checked.ok, true);
  assert.equal(checked.executable, false);
  assert.deepEqual(checked.diagnostics.map(d => d.code), ["B206"]);
  assert.match(checked.diagnostics[0]?.message ?? "", /Observation/);
  const runtime = verifyIR(compiled.ir, catalog);
  assert.equal(runtime.executable, false);
  assert.deepEqual(runtime.diagnostics.map(d => d.code), ["IR_B206"]);
});

test("rejects hidden nonportable data instead of emitting an IR that cannot be saved", async () => {
  const cycle = {};
  Object.assign(cycle, { cycle });
  for (const extra of [() => {}, 1n, cycle, { nested: undefined }, NaN, new Map(), new Date()]) {
    const { parsed: { ast }, catalog, compiled: { ir } } = await compileExample();
    Object.assign(ast.input, { extra });
    const result = compile(ast, catalog);
    assert.equal(result.ir, null);
    assert.equal(result.diagnostics[0]?.code, "E113");
    Object.assign(ir.workflow.input, { extra });
    assert.equal(verifyIR(ir, catalog).diagnostics[0]?.code, "I001");
  }
  const { parsed: { ast }, catalog } = await compileExample();
  Object.defineProperty(ast.input, "type", { enumerable: false });
  assert.equal(compile(ast, catalog).ir, null);
});

test("IR, grant and catalog checks reject getters without invoking them", async () => {
  const { catalog, compiled: { ir }, parsed: { ast } } = await compileExample();
  const trap = { get: () => assert.fail("validator invoked an accessor"), enumerable: true };
  const broken = Object.defineProperty({ ...ir }, "steps", trap);
  assert.equal(verifyIR(broken, catalog).diagnostics[0]?.code, "I001");
  const grants = Object.defineProperty(["ai.propose_refund"], "0", trap);
  assert.equal(verifyIR(ir, catalog, { runtimeGrants: grants }).diagnostics[0]?.code, "I101");
  const withGetter = Object.defineProperty({ ...catalog }, "operations", trap);
  assert.equal(verifyProgram(ast, withGetter).diagnostics[0]?.code, "C001");
  assert.equal(verifyIR(ir, withGetter).diagnostics[0]?.code, "IR_C001");
});

test("deep and highly shared program data produces diagnostics before traversal or serialization", async () => {
  const { catalog, parsed: { ast }, compiled: { ir } } = await compileExample();
  let deep = {};
  for (let i = 0; i < 50000; i++) deep = { child: deep };
  let shared = {};
  for (let i = 0; i < 50; i++) shared = { left: shared, right: shared };
  const text = { body: "a".repeat(65536) };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const extra of [deep, shared, Array.from({ length: 260 }, () => text), new Proxy({}, {}), revoked.proxy]) {
    const program = { ...ast, extra };
    const contract = { ...catalog, extra };
    assert.equal(compile(program, catalog).diagnostics[0]?.code, "E113");
    assert.equal(verifyIR({ ...ir, extra }, catalog).diagnostics[0]?.code, "I001");
    assert.equal(verifyIR(ir, contract).diagnostics[0]?.code, "IR_C001");
  }
});
