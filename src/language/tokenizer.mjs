import { comparisons, isInteger } from "./grammar.mjs";
import { diagnostic } from "../core/diagnostics.mjs";

/** @import { Location, Token } from "./model.d.ts" */
const escapes = new Map(Object.entries({ n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" }));
const lineBreaks = new Set(["\n", "\r", "\u2028", "\u2029"]);
const punctuation = new Set(["{", "}", "(", ")", ":", ",", "."]);
const operatorStarts = new Set(["=", "!", "<", ">"]);

/** @param {string} source */
export function tokenize(source) {
  /** @type {Token[]} */
  const tokens = [];
  const diagnostics = [];
  let offset = 0;
  let line = 1;
  let column = 1;

  function advance() {
    const char = source.charAt(offset++);
    if (lineBreaks.has(char)) {
      if (char !== "\n" || source.charAt(offset - 2) !== "\r") line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return char;
  }

  /** @param {Token["type"]} type @param {string} value @param {Location} start */
  function add(type, value, start) {
    tokens.push({ type, value, location: start });
  }

  while (offset < source.length) {
    const char = source.charAt(offset);

    if (/\s/.test(char)) {
      advance();
      continue;
    }

    if (char === "#" || (char === "/" && source.charAt(offset + 1) === "/")) {
      while (offset < source.length && !lineBreaks.has(source.charAt(offset))) advance();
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
          if (offset === source.length) break;
          const escapeLocation = { line, column: column - 1, offset: offset - 1 };
          const escaped = escapes.get(advance());
          if (escaped === undefined) {
            diagnostics.push(diagnostic({
              code: "P004", message: "Unsupported string escape.", location: escapeLocation,
              repair: "Escape only quotes, backslashes, newlines, returns, or tabs.",
            }));
          } else value += escaped;
        } else {
          value += current;
        }
      }
      if (!terminated) {
        diagnostics.push(diagnostic({
          code: "P001",
          message: "Unterminated string literal.",
          repair: "Close the string with a double quote.",
          location: start,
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
      if (!isInteger(Number(value))) {
        diagnostics.push(diagnostic({
          code: "P005", message: "Integer exceeds the safe range.", location: start,
          repair: "Use a safe integer or quote an identifier as a string.",
        }));
      } else add("number", value, start);
      continue;
    }

    if (/[A-Za-z_]/.test(char)) {
      let value = "";
      while (
        offset < source.length
        && /[A-Za-z0-9_-]/.test(source.charAt(offset))
      ) {
        value += advance();
      }
      add("identifier", value, start);
      continue;
    }

    if (punctuation.has(char)) {
      add("punctuation", advance(), start);
      continue;
    }

    if (operatorStarts.has(char)) {
      let value = advance();
      if (source.charAt(offset) === "=") value += advance();
      if (value !== "=" && !comparisons.has(value)) {
        diagnostics.push(diagnostic({
          code: "P002",
          message: `Unsupported operator '${value}'.`,
          location: start,
          repair: "Use ==, !=, <, <=, >, or >= in deterministic requirements.",
        }));
      } else add(value === "=" ? "punctuation" : "operator", value, start);
      continue;
    }

    const point = source.codePointAt(offset);
    const unexpected = point && point > 0xffff ? String.fromCodePoint(point) : char;
    diagnostics.push(diagnostic({
      code: "P003",
      message: `Unexpected character '${unexpected}'.`,
      repair: "Remove this character or put literal text in double quotes.",
      location: start,
    }));
    for (let i = 0; i < unexpected.length; i++) advance();
  }

  tokens.push({
    type: "eof",
    value: "<eof>",
    location: { line, column, offset },
  });
  return { tokens, diagnostics };
}
