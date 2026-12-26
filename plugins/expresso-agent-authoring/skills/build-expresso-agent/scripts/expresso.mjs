#!/usr/bin/env bun
// @bun

// src/cli/check.mjs
import { lstat } from "fs/promises";
import { dirname, resolve } from "path";
// providers/catalog.json
var catalog_default = {
  catalogVersion: "1",
  generatedAt: "2026-09-14",
  operations: {
    "ai.propose_refund": {
      kind: "observation",
      description: "Synthetic model proposes refund fields from a case.",
      recovery: {
        mode: "repeatable",
        evidence: {
          level: "developer_asserted",
          source: "Bundled synthetic provider used for examples and conformance tests."
        }
      },
      sensitivity: "sensitive"
    },
    "payments.lookup_refund": {
      kind: "observation",
      description: "Synthetic authoritative lookup by caller-supplied refund identity.",
      recovery: {
        mode: "repeatable",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic provider test suite."
        }
      },
      sensitivity: "sensitive"
    },
    "payments.refund": {
      kind: "action",
      description: "Synthetic refund action for failure-injection tests.",
      capability: "finance.refund",
      providerIdentity: {
        source: "workflow",
        field: "refund_id",
        transmittedAs: "providerIdentity"
      },
      recovery: {
        mode: "reconcile",
        operation: "payments.lookup_refund",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic lost-response and reconciliation tests."
        }
      },
      sensitivity: "sensitive"
    },
    "messages.lookup_confirmation": {
      kind: "observation",
      description: "Synthetic authoritative lookup for a customer confirmation.",
      recovery: {
        mode: "repeatable",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic customer-resolution test suite."
        }
      },
      sensitivity: "sensitive"
    },
    "messages.send_confirmation": {
      kind: "action",
      description: "Synthetic customer-confirmation action for conformance tests.",
      capability: "messages.send",
      providerIdentity: {
        source: "workflow",
        field: "case_id",
        transmittedAs: "providerIdentity"
      },
      recovery: {
        mode: "reconcile",
        operation: "messages.lookup_confirmation",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic customer-resolution test suite."
        }
      },
      sensitivity: "sensitive"
    },
    "support.lookup_ticket": {
      kind: "observation",
      description: "Synthetic authoritative lookup for a support ticket.",
      recovery: {
        mode: "repeatable",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic customer-resolution test suite."
        }
      },
      sensitivity: "sensitive"
    },
    "support.close_ticket": {
      kind: "action",
      description: "Synthetic support-ticket close action for conformance tests.",
      capability: "support.close",
      providerIdentity: {
        source: "workflow",
        field: "case_id",
        transmittedAs: "providerIdentity"
      },
      recovery: {
        mode: "reconcile",
        operation: "support.lookup_ticket",
        evidence: {
          level: "conformance_tested",
          source: "Local synthetic customer-resolution test suite."
        }
      },
      sensitivity: "sensitive"
    }
  }
};

// src/core/diagnostics.mjs
function diagnostic({ severity = "error", ...item }) {
  return { ...item, severity };
}
var counters = {
  error: "errors",
  blocker: "blockers",
  warning: "warnings",
  info: "info"
};
function resultFromDiagnostics(diagnostics) {
  const summary = { errors: 0, blockers: 0, warnings: 0, info: 0 };
  for (const item of diagnostics)
    summary[counters[item.severity]]++;
  return {
    ok: summary.errors === 0,
    executable: summary.errors === 0 && summary.blockers === 0,
    diagnostics,
    summary
  };
}
function formatDiagnostic(item, file = "<source>") {
  const where = item.location ? `${file}:${item.location.line}:${item.location.column}` : file;
  const repair = item.repair ? `
  repair: ${item.repair}` : "";
  return `${where} ${item.severity.toUpperCase()} ${item.code}: ${item.message}${repair}`;
}

// src/language/grammar.mjs
var fieldTypes = new Set(["string", "integer", "boolean", "secret", "any"]);
var comparisons = new Set(["==", "!=", "<", "<=", ">", ">="]);
var maxRecordDepth = 64;
function isIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value);
}
function isPath(value) {
  return typeof value === "string" && value.split(".").every(isIdentifier);
}
function isNonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function isRecord(value) {
  if (value === null || typeof value !== "object")
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// src/language/tokenizer.mjs
var escapes = new Map(Object.entries({ n: `
`, r: "\r", t: "\t", '"': '"', "\\": "\\" }));
var SINGLE = new Set(["{", "}", "(", ")", ":", ",", "."]);
var OPERATOR_START = new Set(["=", "!", "<", ">"]);
function tokenize(source) {
  const tokens = [];
  const diagnostics = [];
  let offset = 0;
  let line = 1;
  let column = 1;
  function advance() {
    const char = source.charAt(offset++);
    if (char === `
` || char === "\r") {
      if (char !== `
` || source.charAt(offset - 2) !== "\r")
        line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return char;
  }
  function add(type, value, start) {
    tokens.push({ type, value, location: start });
  }
  while (offset < source.length) {
    const char = source.charAt(offset);
    if (/\s/.test(char)) {
      advance();
      continue;
    }
    if (char === "#" || char === "/" && source.charAt(offset + 1) === "/") {
      while (offset < source.length && source.charAt(offset) !== `
` && source.charAt(offset) !== "\r")
        advance();
      continue;
    }
    const start = { line, column, offset };
    if (char === '"') {
      advance();
      let value = "";
      let terminated = false;
      while (offset < source.length) {
        const current = advance();
        if (current === '"') {
          terminated = true;
          break;
        }
        if (current === "\\") {
          if (offset === source.length)
            break;
          const escapeLocation = { line, column: column - 1, offset: offset - 1 };
          const escaped = escapes.get(advance());
          if (escaped === undefined) {
            diagnostics.push(diagnostic({
              code: "P004",
              message: "Unsupported string escape.",
              location: escapeLocation,
              repair: "Escape only quotes, backslashes, newlines, returns, or tabs."
            }));
          } else
            value += escaped;
        } else {
          value += current;
        }
      }
      if (!terminated) {
        diagnostics.push(diagnostic({
          code: "P001",
          message: "Unterminated string literal.",
          repair: "Close the string with a double quote.",
          location: start
        }));
      } else {
        add("string", value, start);
      }
      continue;
    }
    if (/[0-9]/.test(char)) {
      let value = "";
      while (offset < source.length && /[0-9]/.test(source.charAt(offset))) {
        value += advance();
      }
      if (!Number.isSafeInteger(Number(value))) {
        diagnostics.push(diagnostic({
          code: "P005",
          message: "Integer exceeds the safe range.",
          location: start,
          repair: "Use a safe integer or quote an identifier as a string."
        }));
      } else
        add("number", value, start);
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let value = "";
      while (offset < source.length && /[A-Za-z0-9_-]/.test(source.charAt(offset))) {
        value += advance();
      }
      add("identifier", value, start);
      continue;
    }
    if (SINGLE.has(char)) {
      add("punctuation", advance(), start);
      continue;
    }
    if (OPERATOR_START.has(char)) {
      let value = advance();
      if (source.charAt(offset) === "=")
        value += advance();
      if (value !== "=" && !comparisons.has(value)) {
        diagnostics.push(diagnostic({
          code: "P002",
          message: `Unsupported operator '${value}'.`,
          location: start,
          repair: "Use ==, !=, <, <=, >, or >= in deterministic requirements."
        }));
      } else
        add(value === "=" ? "punctuation" : "operator", value, start);
      continue;
    }
    const point = source.codePointAt(offset);
    const unexpected = point && point > 65535 ? String.fromCodePoint(point) : char;
    diagnostics.push(diagnostic({
      code: "P003",
      message: `Unexpected character '${unexpected}'.`,
      repair: "Remove this character or put literal text in double quotes.",
      location: start
    }));
    for (let i = 0;i < unexpected.length; i++)
      advance();
  }
  tokens.push({
    type: "eof",
    value: "<eof>",
    location: { line, column, offset }
  });
  return { tokens, diagnostics };
}

// src/language/parser.mjs
class ParseFailure extends Error {
  constructor(item) {
    super(item.message);
    this.diagnostic = item;
  }
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.index = 0;
    this.depth = 0;
  }
  current() {
    const token = this.tokens[this.index];
    if (!token)
      throw new Error("Parser advanced beyond the end of its token stream.");
    return token;
  }
  at(value) {
    const token = this.current();
    return token.type !== "string" && token.value === value;
  }
  consume(value, message) {
    const token = this.current();
    if (value !== undefined && !this.at(value)) {
      this.fail("P100", message ?? `Expected '${value}', found '${token.value}'.`, value === "<eof>" ? "Move additional workflows to separate files." : `Insert '${value}' here.`);
    }
    this.index += 1;
    return token;
  }
  identifier(message = "Expected an identifier.") {
    const token = this.current();
    if (token.type !== "identifier") {
      this.fail("P101", message, "Use an unquoted identifier starting with a letter or underscore.");
    }
    this.index += 1;
    return token;
  }
  parseProgram() {
    const start = this.consume("workflow", "A file must start with 'workflow'.");
    const name = this.identifier("Expected a workflow name.");
    this.consume("{");
    let input = null;
    let grants = null;
    const statements = [];
    while (!this.at("}") && !this.at("<eof>")) {
      if (statements.length && (this.at("input") || this.at("grants"))) {
        this.fail("P109", "Late workflow declaration.", "Move input and grants before workflow statements.");
      }
      if (this.at("input")) {
        if (input)
          this.fail("P102", "A workflow may declare input only once.", "Merge the input fields into one block.");
        input = this.parseSchemaBlock();
      } else if (this.at("grants")) {
        if (grants)
          this.fail("P103", "A workflow may declare grants only once.", "Merge the grants into one block.");
        grants = this.parseGrants();
      } else {
        statements.push(this.parseStatement());
      }
    }
    this.consume("}", "Expected '}' to close the workflow.");
    this.consume("<eof>", "Only one workflow is allowed per file.");
    return {
      type: "Workflow",
      name: name.value,
      input: input ?? { type: "Schema", fields: {}, location: start.location },
      grants: grants ?? [],
      statements,
      location: start.location
    };
  }
  parseSchemaBlock() {
    const start = this.consume("input");
    const fields = this.parseFields((name) => {
      const fieldType = this.identifier("Expected an input field type.");
      if (!fieldTypes.has(fieldType.value)) {
        this.fail("P111", `Unsupported input type '${fieldType.value}'.`, `Use one of ${[...fieldTypes].join(", ")}.`);
      }
      return { type: fieldType.value, location: name.location };
    });
    return { type: "Schema", fields, location: start.location };
  }
  parseFields(readValue) {
    this.consume("{");
    const fields = new Map;
    while (!this.at("}")) {
      const name = this.identifier("Expected a field name.");
      if (fields.has(name.value)) {
        this.fail("P110", `Duplicate field '${name.value}'.`, "Declare each field once.");
      }
      this.consume(":");
      fields.set(name.value, readValue(name));
      if (this.at(","))
        this.consume(",");
    }
    this.consume("}");
    return Object.fromEntries(fields);
  }
  parseGrants() {
    this.consume("grants");
    this.consume("{");
    const grants = [];
    while (!this.at("}")) {
      grants.push(this.parsePathName());
      if (this.at(","))
        this.consume(",");
    }
    this.consume("}");
    return grants;
  }
  parseStatement() {
    if (this.at("let"))
      return this.parseLet();
    if (this.at("action"))
      return this.parseAction();
    return this.fail("P104", `Unsupported statement '${this.current().value}'.`, "Use let ... = observe, let ... = validate, or action.");
  }
  parseLet() {
    const start = this.consume("let");
    const binding = this.identifier("Expected a binding name after 'let'.");
    this.consume("=");
    if (this.at("observe"))
      return this.parseObserve(binding, start.location);
    if (this.at("validate"))
      return this.parseValidate(binding, start.location);
    return this.fail("P105", "A let binding must introduce an observation or validation.", "Use observe or validate after the equals sign.");
  }
  parseObserve(binding, location) {
    this.consume("observe");
    const label = this.consumeString("An observation needs a stable string label.");
    const operation = this.parsePathName();
    const input = this.parseRecord();
    return {
      type: "Observe",
      binding: binding.value,
      label: label.value,
      operation,
      input,
      location
    };
  }
  parseValidate(binding, location) {
    this.consume("validate");
    const source = this.identifier("Expected the observed value to validate.");
    this.consume("{");
    const requirements = [];
    while (this.at("require")) {
      this.consume("require");
      requirements.push(this.parseExpression());
    }
    this.consume("return", "A validate block must return a value.");
    const value = this.parseExpression();
    this.consume("}");
    return {
      type: "Validate",
      binding: binding.value,
      source: source.value,
      requirements,
      value,
      location
    };
  }
  parseAction() {
    const start = this.consume("action");
    const label = this.consumeString("An action needs a stable string label.");
    const operation = this.parsePathName();
    this.consume("{");
    let identity = null;
    let recovery = null;
    let input = null;
    while (!this.at("}")) {
      if (this.at("identity")) {
        if (identity)
          this.fail("P112", "Duplicate action identity.", "Specify identity once.");
        this.consume("identity");
        identity = this.parseExpression();
      } else if (this.at("recovery")) {
        if (recovery)
          this.fail("P112", "Duplicate action recovery.", "Specify recovery once.");
        this.consume("recovery");
        recovery = this.identifier("Expected a recovery mode.").value;
      } else if (this.at("input")) {
        if (input)
          this.fail("P112", "Duplicate action input.", "Specify input once.");
        this.consume("input");
        input = this.parseRecord();
      } else {
        this.fail("P106", `Unknown action property '${this.current().value}'.`, "Actions support identity, recovery, and input.");
      }
    }
    this.consume("}");
    return {
      type: "Action",
      label: label.value,
      operation,
      identity,
      recovery,
      input,
      location: start.location
    };
  }
  parseExpression() {
    const left = this.parsePrimary();
    if (this.current().type !== "operator")
      return left;
    const operator = this.consume().value;
    const right = this.parsePrimary();
    return { type: "BinaryExpression", operator, left, right, location: left.location };
  }
  parsePrimary() {
    const token = this.current();
    if (token.type === "string") {
      this.consume();
      return { type: "Literal", value: token.value, location: token.location };
    }
    if (token.type === "number") {
      this.consume();
      return { type: "Literal", value: Number(token.value), location: token.location };
    }
    if (token.value === "true" || token.value === "false") {
      this.consume();
      return {
        type: "Literal",
        value: token.value === "true",
        location: token.location
      };
    }
    if (token.value === "{")
      return this.parseRecord();
    if (token.type === "identifier") {
      const path = this.parsePathParts();
      return {
        type: "Reference",
        path,
        location: token.location
      };
    }
    return this.fail("P107", `Expected an expression, found '${token.value}'.`, "Supply a literal, reference, record or comparison.");
  }
  parseRecord() {
    if (++this.depth > maxRecordDepth) {
      this.fail("P113", "Record nesting limit exceeded.", `Limit nesting to ${maxRecordDepth} levels.`);
    }
    const start = this.current();
    const fields = this.parseFields(() => this.parseExpression());
    this.depth--;
    return { type: "RecordExpression", fields, location: start.location };
  }
  parsePathParts() {
    const parts = [this.identifier().value];
    while (this.at(".")) {
      this.consume(".");
      parts.push(this.identifier("Expected a name after '.'.").value);
    }
    return parts;
  }
  parsePathName() {
    return this.parsePathParts().join(".");
  }
  consumeString(message) {
    const token = this.current();
    if (token.type !== "string") {
      this.fail("P108", message, "Supply a unique label in double quotes before the operation name.");
    }
    this.index += 1;
    return token;
  }
  fail(code, message, repair) {
    throw new ParseFailure(diagnostic({
      code,
      message,
      repair,
      location: this.current().location
    }));
  }
}
function parse(source) {
  const tokenized = tokenize(source);
  if (tokenized.diagnostics.length > 0) {
    return { ...resultFromDiagnostics(tokenized.diagnostics), ast: null };
  }
  try {
    const ast = new Parser(tokenized.tokens).parseProgram();
    return { ...resultFromDiagnostics([]), ast };
  } catch (error) {
    if (error instanceof ParseFailure) {
      return { ...resultFromDiagnostics([error.diagnostic]), ast: null };
    }
    throw error;
  }
}

// src/providers/catalog.mjs
var observationRecovery = new Set(["repeatable", "manual", "unknown"]);
var actionRecovery = new Set(["idempotent_retry", "reconcile", "manual", "unknown"]);
var evidenceLevels = new Set([
  "unknown",
  "inferred",
  "developer_asserted",
  "documentation_backed",
  "conformance_tested",
  "provider_verified"
]);

class CatalogError extends Error {
  constructor(path, diagnostics) {
    super(`Invalid provider catalog: ${path}`);
    this.diagnostics = diagnostics;
  }
}
async function loadCatalog(path) {
  const text = await Bun.file(path).text();
  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch {
    throw new CatalogError(path, [diagnostic({
      code: "C001",
      message: "Provider catalog must be valid JSON.",
      repair: "Supply a JSON object containing catalogVersion and operations."
    })]);
  }
  const validation = validateCatalog(catalog);
  if (!validation.ok)
    throw new CatalogError(path, validation.diagnostics);
  return catalog;
}
function validateCatalog(catalog) {
  const diagnostics = [];
  function report(code, message, repair) {
    diagnostics.push(diagnostic({ code, message, repair }));
  }
  if (!isRecord(catalog)) {
    report("C001", "Provider catalog must be an object.", "Supply a JSON object.");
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
    if (!isPath(name) || !isRecord(operation) || operation.kind !== "action" && operation.kind !== "observation") {
      report("C004", `Invalid operation '${name}'.`, "Use a dotted name and kind action or observation.");
      continue;
    }
    const action = operation.kind === "action";
    if (action) {
      if (!isPath(operation.capability)) {
        report("C009", `Invalid capability for '${name}'.`, "Declare the capability required by the action.");
      }
      const identity = operation.providerIdentity;
      if (!isRecord(identity) || !isIdentifier(identity.field) || !isNonempty(identity.source) || !isNonempty(identity.transmittedAs)) {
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
    if (!isRecord(evidence) || !isNonempty(evidence.source) || !isNonempty(evidence.level) || !evidenceLevels.has(evidence.level) || evidence.level === "unknown" && mode !== "unknown") {
      report("C007", `Invalid recovery evidence for '${name}'.`, "Give a recognized level and source. Use recovery unknown when evidence is unknown.");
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
      if (!isRecord(lookup) || lookup.kind !== "observation" || !isRecord(lookup.recovery) || lookup.recovery.mode !== "repeatable") {
        report("C012", `Invalid reconciliation operation '${target}'.`, "Automatic reconciliation requires a repeatable observation.");
      }
    }
  }
  return resultFromDiagnostics(diagnostics);
}

// src/verifier/provenance.mjs
function baseBinding(kind) {
  return {
    provenance: kind,
    tainted: kind === "observed" || kind === "unknown",
    stable: kind !== "unknown",
    ...kind === "observed" && { stabilityReason: "committed-before-use" },
    ...kind === "validated" && { evidence: "deterministic-validation" }
  };
}
function mergeBindings(bindings) {
  if (bindings.length === 0)
    return baseBinding("literal");
  return {
    provenance: "derived",
    tainted: bindings.some((item) => item.tainted),
    stable: bindings.every((item) => item.stable),
    sources: [...new Set(bindings.flatMap((item) => item.sources ?? [item.provenance]))]
  };
}
function expressionAnalyzer(environment, diagnostics) {
  function analyze(expression, validating) {
    switch (expression.type) {
      case "Literal":
        return {
          binding: baseBinding("literal"),
          shape: typeof expression.value === "number" ? "integer" : typeof expression.value
        };
      case "Reference": {
        const [root, ...path] = expression.path;
        const value = environment.get(root);
        let shape = value?.shape;
        for (const field of path) {
          if (shape === "any")
            break;
          shape = typeof shape === "object" ? shape.fields.get(field) : undefined;
        }
        if (!value || !shape) {
          diagnostics.push(diagnostic({
            code: "E110",
            message: `Unknown value '${expression.path.join(".")}'.`,
            location: expression.location,
            repair: "Reference a declared input field or a value bound by an earlier step."
          }));
          return { binding: baseBinding("unknown"), shape: "any" };
        }
        if (validating && value.binding.tainted && root !== validating) {
          diagnostics.push(diagnostic({
            code: "E208",
            message: `Validation of '${validating}' cannot discharge observation '${root}'.`,
            repair: `Validate '${root}' separately before returning it.`,
            location: expression.location
          }));
        }
        return { binding: value.binding, shape };
      }
      case "RecordExpression": {
        const bindings = [];
        const fields = new Map;
        for (const [name, item] of Object.entries(expression.fields)) {
          const { binding, shape } = analyze(item, validating);
          bindings.push(binding);
          fields.set(name, shape);
        }
        return { binding: mergeBindings(bindings), shape: { fields } };
      }
      case "BinaryExpression": {
        const left = analyze(expression.left, validating);
        const right = analyze(expression.right, validating);
        if (expression.operator !== "==" && expression.operator !== "!=" && !["string", "integer"].some((type) => (left.shape === type || left.shape === "any") && (right.shape === type || right.shape === "any"))) {
          diagnostics.push(diagnostic({
            code: "E112",
            message: "Ordering requires two integers or two strings.",
            location: expression.location,
            repair: "Compare values of the same ordered type."
          }));
        }
        return { binding: mergeBindings([left.binding, right.binding]), shape: "boolean" };
      }
      default:
        diagnostics.push(diagnostic({
          code: "E111",
          message: "Unsupported expression node.",
          repair: "Use a literal, reference, record or comparison."
        }));
        return { binding: baseBinding("unknown"), shape: "any" };
    }
  }
  return analyze;
}

// src/verifier/source-verifier.mjs
function verifyProgram(ast, catalog) {
  const { diagnostics } = validateCatalog(catalog);
  const fields = new Map(Object.entries(ast.input.fields).map(([name, { type }]) => [name, type === "secret" ? "string" : type]));
  const environment = new Map([["input", { binding: baseBinding("input"), shape: { fields } }]]);
  const labels = new Set;
  const declaredGrants = new Set(ast.grants);
  const requiredRuntimeGrants = new Set;
  const analyze = expressionAnalyzer(environment, diagnostics);
  const add = (item) => diagnostics.push(diagnostic(item));
  if (!diagnostics.length) {
    for (const statement of ast.statements)
      check(statement);
  }
  return {
    ...resultFromDiagnostics(diagnostics),
    analysis: {
      declaredGrants: [...declaredGrants],
      requiredRuntimeGrants: [...requiredRuntimeGrants],
      variables: Object.fromEntries(environment.entries().map(([name, value]) => [name, value.binding]))
    }
  };
  function check(statement) {
    if (statement.type !== "Action" && (environment.has(statement.binding) || statement.binding === "true" || statement.binding === "false")) {
      add({
        code: "E109",
        message: `Binding '${statement.binding}' is reserved or already defined.`,
        location: statement.location,
        repair: "Use a unique binding other than input, true or false."
      });
    }
    if (statement.type !== "Validate") {
      if (!isNonempty(statement.label)) {
        add({
          code: "E104",
          message: "An operation label cannot be blank.",
          location: statement.location,
          repair: "Use a nonempty stable label."
        });
      } else if (labels.has(statement.label)) {
        add({
          code: "E100",
          message: `Operation label '${statement.label}' is duplicated.`,
          location: statement.location,
          repair: "Give every observe and action site a unique stable label."
        });
      }
      labels.add(statement.label);
    }
    if (statement.type === "Observe") {
      checkOperation(statement);
      analyze(statement.input);
      environment.set(statement.binding, { binding: baseBinding("observed"), shape: "any" });
      return;
    }
    if (statement.type === "Validate") {
      const source = environment.get(statement.source);
      if (!source) {
        add({
          code: "E110",
          message: `Validation references unknown value '${statement.source}'.`,
          repair: "Name a binding defined before the validation.",
          location: statement.location
        });
      } else if (!source.binding.tainted) {
        add({
          code: "W200",
          severity: "warning",
          message: `Validation source '${statement.source}' is already untainted.`,
          repair: "Keep the validation if it enforces an additional business rule.",
          location: statement.location
        });
      }
      if (statement.requirements.length === 0) {
        add({
          code: "E200",
          message: "A validate block must contain at least one deterministic requirement.",
          location: statement.location,
          repair: "Add a business constraint, independent comparison, or approval boundary."
        });
      }
      for (const requirement of statement.requirements) {
        const { shape } = analyze(requirement);
        if (shape !== "boolean" && shape !== "any") {
          add({
            code: "E209",
            message: "A requirement must evaluate to a boolean.",
            location: requirement.location,
            repair: "Use a boolean field or a comparison."
          });
        }
      }
      const { shape } = analyze(statement.value, statement.source);
      environment.set(statement.binding, { binding: baseBinding("validated"), shape });
      return;
    }
    const operation = checkOperation(statement);
    if (!statement.identity) {
      add({
        code: "E201",
        message: `Action '${statement.label}' is missing provider identity.`,
        location: statement.location,
        repair: "Add identity <expression over workflow input or validated data>."
      });
    } else {
      const { binding: identity } = analyze(statement.identity);
      if (identity.tainted || !identity.stable) {
        add({
          code: "E202",
          message: `Action '${statement.label}' derives identity from uncertain or unstable data.`,
          location: statement.identity.location,
          repair: "Derive identity from workflow input or a value discharged by validate.",
          details: {
            provenance: identity.provenance,
            tainted: identity.tainted,
            stable: identity.stable
          }
        });
      }
    }
    if (!statement.input) {
      add({
        code: "E207",
        message: `Action '${statement.label}' is missing input.`,
        location: statement.location,
        repair: "Add input { ... } using untainted workflow values."
      });
    } else if (analyze(statement.input).binding.tainted) {
      add({
        code: "E203",
        message: `Observed data reaches action '${statement.label}' without validation.`,
        location: statement.input.location ?? statement.location,
        repair: "Pass the observed value through validate before using it as action input."
      });
    }
    if (!statement.recovery || !actionRecovery.has(statement.recovery)) {
      add({
        code: "E204",
        message: `Action '${statement.label}' must declare a recognized recovery mode.`,
        location: statement.location,
        repair: "Use the provider contract's mode, or recovery unknown when no verified source exists."
      });
    } else if (operation && statement.recovery !== operation.recovery.mode) {
      add({
        code: "E205",
        message: `Action '${statement.label}' declares '${statement.recovery}' but provider contract requires '${operation.recovery.mode}'.`,
        location: statement.location,
        repair: operation.recovery.mode === "unknown" ? "Use recovery unknown; execution will remain blocked until provider semantics are established." : `Use recovery ${operation.recovery.mode}; do not infer a different provider guarantee.`,
        details: {
          contractEvidence: {
            level: operation.recovery.evidence.level,
            source: operation.recovery.evidence.source
          }
        }
      });
    }
    if (operation?.recovery.mode === "unknown") {
      add({
        code: "B206",
        severity: "blocker",
        message: `Action '${statement.label}' has unknown recovery semantics and cannot execute.`,
        location: statement.location,
        repair: "Attach an authoritative or conformance-tested provider contract before execution."
      });
    }
    const reconcileOperation = operation?.recovery.operation;
    if (reconcileOperation) {
      requiredRuntimeGrants.add(reconcileOperation);
      if (!declaredGrants.has(reconcileOperation)) {
        add({
          code: "E106",
          message: `Recovery for '${statement.label}' requires undeclared grant '${reconcileOperation}'.`,
          location: statement.location,
          repair: `Add ${reconcileOperation} to grants.`
        });
      }
    }
  }
  function checkOperation(statement) {
    const expectedKind = statement.type === "Action" ? "action" : "observation";
    const operation = Object.hasOwn(catalog.operations, statement.operation) ? catalog.operations[statement.operation] : null;
    if (!operation) {
      add({
        code: "E101",
        message: `Unknown provider operation '${statement.operation}'.`,
        location: statement.location,
        repair: "Choose an operation from the verified provider catalog."
      });
      return null;
    }
    if (operation.kind !== expectedKind) {
      add({
        code: "E102",
        message: `'${statement.operation}' is ${operation.kind}, not ${expectedKind}.`,
        location: statement.location,
        repair: expectedKind === "action" ? "Call consequential operations only with action." : "Call externally determined reads only with observe."
      });
      return null;
    }
    if (!declaredGrants.has(statement.operation)) {
      add({
        code: "E103",
        message: `Operation '${statement.operation}' is not declared in grants.`,
        location: statement.location,
        repair: `Add ${statement.operation} to the workflow grants block.`
      });
    }
    requiredRuntimeGrants.add(statement.operation);
    return operation;
  }
}

// src/cli/check.mjs
function jsonRequested(args) {
  const end = args.indexOf("--");
  const flag = args.indexOf("--json");
  return flag !== -1 && (end === -1 || flag < end);
}
function options(args, allowed = []) {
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
    const key = allowed.find((name) => arg === `--${name}`);
    if (!key)
      throw new Error(`Unknown option '${arg}'.`);
    if (Object.hasOwn(flags, key))
      throw new Error(`Duplicate option '${arg}'.`);
    if (key === "json") {
      flags.json = true;
    } else {
      const value = remaining.next().value;
      if (!value || value.startsWith("-"))
        throw new Error(`Option '${arg}' requires a value.`);
      flags[key] = value;
    }
  }
  return { positional, ...flags };
}
function singleFile(positional, command) {
  if (positional.length !== 1 || !positional[0])
    throw new Error(`${command} requires exactly one file.`);
  return resolve(positional[0]);
}
async function catalogPath(file, requested) {
  if (requested)
    return resolve(requested);
  for (const path of new Set([resolve(dirname(file), "providers.json"), resolve("expresso/providers.json")])) {
    try {
      await lstat(path);
      return path;
    } catch (error) {
      if (!(error instanceof Error && ("code" in error) && error.code === "ENOENT"))
        throw error;
    }
  }
  return null;
}
async function readWorkflow(file, path) {
  const source = await Bun.file(file).text();
  const catalog = path ? await loadCatalog(path) : catalog_default;
  return { source, catalog, parsed: parse(source) };
}
async function checkCommand(args) {
  const { positional, json, catalog: requested } = options(args, ["catalog", "json"]);
  const file = singleFile(positional, "check");
  const path = await catalogPath(file, requested);
  const { parsed, catalog } = await readWorkflow(file, path);
  emitResult(parsed.ast ? verifyProgram(parsed.ast, catalog) : parsed, file, json);
}
function emitResult(result, file, json = false) {
  process.exitCode = !result.ok ? 1 : result.executable ? 0 : 2;
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const item of result.diagnostics)
    console.log(formatDiagnostic(item, file));
  const status = !result.ok ? "REJECTED" : result.executable ? "VERIFIED" : "ADMISSIBLE BUT BLOCKED";
  console.log(`${status} ${file}`);
}
function reportError(error, json = false) {
  const message = error instanceof Error ? error.message : String(error);
  const diagnostics = error instanceof CatalogError ? error.diagnostics : [diagnostic({ code: "CLI001", message, repair: "Check command arguments and file access." })];
  if (json) {
    console.log(JSON.stringify(resultFromDiagnostics(diagnostics), null, 2));
  } else {
    console.error(`ERROR: ${message}`);
    if (error instanceof CatalogError) {
      for (const item of diagnostics)
        console.error(formatDiagnostic(item));
    }
  }
  process.exitCode = 1;
}

// scripts/plugin-entry.mjs
var [, , command, ...args] = Bun.argv;
try {
  if (command === "check") {
    await checkCommand(args);
  } else if (command === undefined || ["help", "--help", "-h"].includes(command)) {
    console.log(`Expresso authoring checker

  bun expresso.mjs check <file> [--catalog <file>] [--json]`);
  } else {
    throw new Error(`Unknown command '${command}'.`);
  }
} catch (error) {
  reportError(error, jsonRequested(args));
}
