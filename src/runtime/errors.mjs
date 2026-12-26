import { isJsonData } from "../language/grammar.mjs";

export class RuntimeError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [details] @param {ErrorOptions} [options] */
  constructor(code, message, details, options) {
    super(message, options);
    this.name = "RuntimeError";
    this.code = code;
    this.details = details;
  }
}

export class OutcomeUnknownError extends RuntimeError {
  /** @param {string} [message] @param {ErrorOptions} [options] */
  constructor(message, options) {
    super("R_OUTCOME_UNKNOWN",
      typeof message === "string" && message.trim() ? message : "Provider outcome is unknown.",
      undefined, options);
    this.name = "OutcomeUnknownError";
  }
}

/** @template T @param {T} value @param {string} code @param {string} message @returns {T} */
export function snapshot(value, code, message) {
  try {
    // Cloning first can silently discard fields on IR, journal events and provider replies.
    if (!isJsonData(value)) throw new TypeError("Expected plain JSON data.");
    return structuredClone(value);
  } catch (cause) {
    throw new RuntimeError(code, message, undefined, { cause });
  }
}
