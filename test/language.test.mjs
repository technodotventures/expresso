import assert from "node:assert/strict";
import { test } from "bun:test";
import { parse } from "../src/language/parser.mjs";
import { fixture } from "./helpers.mjs";

test("parses the minimal observe/validate/action program", async () => {
  const source = await fixture("examples/refund.expresso");
  const result = parse(source);
  assert.equal(result.ok, true);
  assert.ok(result.ast);
  assert.equal(result.ast.name, "RefundCustomer");
  assert.deepEqual(
    result.ast.statements.map((statement) => statement.type),
    ["Observe", "Validate", "Action"],
  );
});

test("rejects arbitrary imports", () => {
  const result = parse('import Stripe from "stripe"\nworkflow Unsafe {}');
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0]?.code, "P100");
});

test("rejects ambient APIs not present in the whitelist grammar", () => {
  const result = parse(`workflow Unsafe {
    input {}
    grants {}
    let now = Date.now()
  }`);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics[0]);
  assert.match(result.diagnostics[0].message, /observation or validation/i);
});

test("requires grammar tokens outside strings and rejects ambiguous declarations", () => {
  for (const source of [
    '"workflow" W {}', 'workflow W "{" }', 'workflow W {} "<eof>" workflow X {}',
    'workflow W { input { id: string id: integer } }',
    'workflow W { input { id: decimal } }',
    'workflow W { let x = observe "x" a { id: 1 id: 2 } }',
    'workflow W { let x = observe "x" a {} grants { a } }',
    'workflow W { let x = observe "x" a { id: 9007199254740993 } }',
    String.raw`workflow W { let x = observe "bad\q" a {} }`,
    ...["identity 1", "recovery manual", "input {}"].map(
      prop => `workflow W { action "a" a { ${prop} ${prop} } }`,
    ),
  ]) assert.equal(parse(source).ok, false, source);
});

test("preserves record keys and reports deeply nested input without overflowing", () => {
  const parsed = parse('workflow W { input { __proto__: string } }');
  assert.ok(parsed.ast);
  assert.ok(Object.hasOwn(parsed.ast.input.fields, "__proto__"));
  const deep = "a: {".repeat(5000);
  const result = parse(`workflow W { let x = observe "o" a { ${deep}`);
  assert.equal(result.diagnostics[0]?.code, "P113");
});

test("comments and source locations handle all common line endings", () => {
  for (const newline of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    const result = parse(`# comment${newline}workflow W {${newline}invalid }`);
    assert.equal(result.diagnostics[0]?.location?.line, 3);
    assert.equal(result.diagnostics[0]?.location?.column, 1);
  }
});

test("syntax diagnostics identify the offending token and give repair guidance", () => {
  const source = String.raw`workflow W { action "issue-\q" a {} }`;
  const escape = parse(source).diagnostics[0];
  assert.equal(escape?.code, "P004");
  assert.equal(escape?.location?.offset, source.indexOf("\\"));
  const unicode = parse("workflow 🎟 {}");
  assert.equal(unicode.diagnostics.length, 1);
  assert.match(unicode.diagnostics[0]?.message ?? "", /🎟/);
  for (const program of [
    "", "workflow 123 {}", "workflow W {} workflow X {}", 'workflow W { action "test',
    "workflow W { input {} input {} }", "workflow W { grants {} grants {} }",
    "workflow W { let v = import }", "workflow W { action a {} }",
    'workflow W { action "a" a { identity } }',
  ]) {
    const { diagnostics } = parse(program);
    assert.ok(diagnostics.length > 0);
    assert.ok(diagnostics.every(item => item.location && item.repair), program);
  }
});
