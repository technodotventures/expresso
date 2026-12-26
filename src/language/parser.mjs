import { diagnostic, resultFromDiagnostics } from "../core/diagnostics.mjs";
import { tokenize } from "./tokenizer.mjs";
import { maxRecordDepth, fieldTypes } from "./grammar.mjs";

/** @import { Diagnostic } from "../core/diagnostics.mjs" */
/** @import { Token, Location, Workflow, Statement, Observe, Validate, Action, Schema, Expression, RecordExpression } from "./model.d.ts" */

class ParseFailure extends Error {
  /** @param {Diagnostic} item */
  constructor(item) {
    super(item.message);
    this.diagnostic = item;
  }
}

class Parser {
  /** @param {Token[]} tokens */
  constructor(tokens) {
    this.tokens = tokens;
    this.index = 0;
    this.depth = 0;
  }

  current() {
    const token = this.tokens[this.index];
    if (!token) throw new Error("Parser advanced beyond the end of its token stream.");
    return token;
  }

  /** @param {string} value */
  at(value) {
    const token = this.current();
    return token.type !== "string" && token.value === value;
  }

  /** @param {string} [value] @param {string} [message] */
  consume(value, message) {
    const token = this.current();
    if (value !== undefined && !this.at(value)) {
      this.fail("P100", message ?? `Expected '${value}', found '${token.value}'.`,
        value === "<eof>" ? "Move additional workflows to separate files." : `Insert '${value}' here.`);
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

  /** @returns {Workflow} */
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
        if (input) this.fail("P102", "A workflow may declare input only once.", "Merge the input fields into one block.");
        input = this.parseSchemaBlock();
      } else if (this.at("grants")) {
        if (grants) this.fail("P103", "A workflow may declare grants only once.", "Merge the grants into one block.");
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
      location: start.location,
    };
  }

  /** @returns {Schema} */
  parseSchemaBlock() {
    const start = this.consume("input");
    const fields = this.parseFields(name => {
      const fieldType = this.identifier("Expected an input field type.");
      if (!fieldTypes.has(fieldType.value)) {
        this.fail("P111", `Unsupported input type '${fieldType.value}'.`, `Use one of ${[...fieldTypes].join(", ")}.`);
      }
      return { type: fieldType.value, location: name.location };
    });
    return { type: "Schema", fields, location: start.location };
  }

  /** @template T @param {(name: Token) => T} readValue @returns {Record<string, T>} */
  parseFields(readValue) {
    this.consume("{");
    /** @type {Map<string, T>} */
    const fields = new Map();
    while (!this.at("}")) {
      const name = this.identifier("Expected a field name.");
      if (fields.has(name.value)) {
        this.fail("P110", `Duplicate field '${name.value}'.`, "Declare each field once.");
      }
      this.consume(":");
      fields.set(name.value, readValue(name));
      if (this.at(",")) this.consume(",");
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
      if (this.at(",")) this.consume(",");
    }
    this.consume("}");
    return grants;
  }

  /** @returns {Statement} */
  parseStatement() {
    if (this.at("let")) return this.parseLet();
    if (this.at("action")) return this.parseAction();
    return this.fail(
      "P104",
      `Unsupported statement '${this.current().value}'.`,
      "Use let ... = observe, let ... = validate, or action.",
    );
  }

  /** @returns {Observe | Validate} */
  parseLet() {
    const start = this.consume("let");
    const binding = this.identifier("Expected a binding name after 'let'.");
    this.consume("=");
    if (this.at("observe")) return this.parseObserve(binding, start.location);
    if (this.at("validate")) return this.parseValidate(binding, start.location);
    return this.fail(
      "P105",
      "A let binding must introduce an observation or validation.",
      "Use observe or validate after the equals sign.",
    );
  }

  /** @param {Token} binding @param {Location} location @returns {Observe} */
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
      location,
    };
  }

  /** @param {Token} binding @param {Location} location @returns {Validate} */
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
      location,
    };
  }

  /** @returns {Action} */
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
        if (identity) this.fail("P112", "Duplicate action identity.", "Specify identity once.");
        this.consume("identity");
        identity = this.parseExpression();
      } else if (this.at("recovery")) {
        if (recovery) this.fail("P112", "Duplicate action recovery.", "Specify recovery once.");
        this.consume("recovery");
        recovery = this.identifier("Expected a recovery mode.").value;
      } else if (this.at("input")) {
        if (input) this.fail("P112", "Duplicate action input.", "Specify input once.");
        this.consume("input");
        input = this.parseRecord();
      } else {
        this.fail(
          "P106",
          `Unknown action property '${this.current().value}'.`,
          "Actions support identity, recovery, and input.",
        );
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
      location: start.location,
    };
  }

  /** @returns {Expression} */
  parseExpression() {
    const left = this.parsePrimary();
    if (this.current().type !== "operator") return left;
    const operator = this.consume().value;
    const right = this.parsePrimary();
    return { type: "BinaryExpression", operator, left, right, location: left.location };
  }

  /** @returns {Expression} */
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
        location: token.location,
      };
    }
    if (token.value === "{") return this.parseRecord();
    if (token.type === "identifier") {
      const path = this.parsePathParts();
      return {
        type: "Reference",
        path,
        location: token.location,
      };
    }
    return this.fail("P107", `Expected an expression, found '${token.value}'.`,
      "Supply a literal, reference, record or comparison.");
  }

  /** @returns {RecordExpression} */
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
    /** @type {[string, ...string[]]} */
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

  /** @param {string} message */
  consumeString(message) {
    const token = this.current();
    if (token.type !== "string") {
      this.fail("P108", message, "Supply a unique label in double quotes before the operation name.");
    }
    this.index += 1;
    return token;
  }

  /** @param {string} code @param {string} message @param {string} repair @returns {never} */
  fail(code, message, repair) {
    throw new ParseFailure(diagnostic({
      code,
      message,
      repair,
      location: this.current().location,
    }));
  }
}

/** @param {string} source */
export function parse(source) {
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
