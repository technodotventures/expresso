export class RuntimeError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [details] */
  constructor(code, message, details) {
    super(message);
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
