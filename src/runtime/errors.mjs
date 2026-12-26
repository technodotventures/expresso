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
  constructor(message = "Provider outcome is unknown.") {
    super("R_OUTCOME_UNKNOWN", message);
    this.name = "OutcomeUnknownError";
  }
}

/** @template T @param {T} value @param {string} code @param {string} message @returns {T} */
export function snapshot(value, code, message) {
  try {
    return structuredClone(value);
  } catch (cause) {
    throw new RuntimeError(code, message, undefined, { cause });
  }
}
