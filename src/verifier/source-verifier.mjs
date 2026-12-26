import { diagnostic, resultFromDiagnostics } from "../core/diagnostics.mjs";
import { isNonempty } from "../language/grammar.mjs";
import { parse } from "../language/parser.mjs";
import { checkWorkflow } from "../language/shape.mjs";
import { actionRecovery, validateCatalog } from "../providers/catalog.mjs";
import { baseBinding, expressionAnalyzer } from "./provenance.mjs";

/** @import { Issue } from "../core/diagnostics.mjs" */
/** @import { Workflow, Observe, Action } from "../language/model.d.ts" */
/** @import { Catalog, Operation } from "../providers/catalog.mjs" */

/** @param {string} source @param {Catalog} catalog */
export function checkSource(source, catalog) {
  const parsed = parse(source);
  return parsed.ast ? verifySemantics(parsed.ast, catalog) : parsed;
}

/** @param {unknown} ast @param {Catalog} catalog */
export function verifyProgram(ast, catalog) {
  const { workflow, code, message } = checkWorkflow(ast);
  if (workflow) return verifySemantics(workflow, catalog);
  return {
    ...resultFromDiagnostics([diagnostic({
      code, message,
      repair: "Parse the workflow source again and supply its complete syntax tree.",
    })]),
    analysis: { declaredGrants: [], requiredRuntimeGrants: [], variables: {} },
  };
}

/** @param {Workflow} ast @param {Catalog} catalog */
export function verifySemantics(ast, catalog) {
  const { diagnostics } = validateCatalog(catalog);
  const fields = new Map(Object.entries(ast.input.fields).map(([name, { type }]) =>
    [name, type === "secret" ? "string" : type]));
  /** @type {Map<string, import("./provenance.mjs").Value>} */
  const environment = new Map([["input", { binding: baseBinding("input"), shape: { fields } }]]);
  const labels = new Set();
  const declaredGrants = new Set(ast.grants);
  /** @type {Set<string>} */
  const requiredRuntimeGrants = new Set();
  const analyze = expressionAnalyzer(environment, diagnostics);

  /** @param {Issue} item */
  const add = item => diagnostics.push(diagnostic(item));

  if (!diagnostics.length) {
    for (const statement of ast.statements) check(statement);
  }

  return {
    ...resultFromDiagnostics(diagnostics),
    analysis: {
      declaredGrants: [...declaredGrants],
      requiredRuntimeGrants: [...requiredRuntimeGrants],
      variables: Object.fromEntries(environment.entries().map(([name, value]) => [name, value.binding])),
    },
  };

  /** @param {Workflow["statements"][number]} statement */
  function check(statement) {
    if (statement.type !== "Action" && (environment.has(statement.binding)
        || statement.binding === "true" || statement.binding === "false")) {
      add({
        code: "E109", message: `Binding '${statement.binding}' is reserved or already defined.`,
        location: statement.location, repair: "Use a unique binding other than input, true or false.",
      });
    }

    if (statement.type !== "Validate") {
      if (!isNonempty(statement.label)) {
        add({
          code: "E104", message: "An operation label cannot be blank.",
          location: statement.location, repair: "Use a nonempty stable label.",
        });
      } else if (labels.has(statement.label)) {
        add({
          code: "E100",
          message: `Operation label '${statement.label}' is duplicated.`,
          location: statement.location,
          repair: "Give every observe and action site a unique stable label.",
        });
      }
      labels.add(statement.label);
    }

    if (statement.type === "Observe") {
      checkRecovery(statement, checkOperation(statement));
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
          location: statement.location,
        });
      } else if (!source.binding.tainted) {
        add({
          code: "W200",
          severity: "warning",
          message: `Validation source '${statement.source}' is already untainted.`,
          repair: "Keep the validation if it enforces an additional business rule.",
          location: statement.location,
        });
      }
      if (statement.requirements.length === 0) {
        add({
          code: "E200",
          message: "A validate block must contain at least one deterministic requirement.",
          location: statement.location,
          repair: "Add a business constraint, independent comparison, or approval boundary.",
        });
      }
      for (const requirement of statement.requirements) {
        const { shape } = analyze(requirement);
        if (shape !== "boolean" && shape !== "any") {
          add({
            code: "E209",
            message: "A requirement must evaluate to a boolean.",
            location: requirement.location,
            repair: "Use a boolean field or a comparison.",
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
        repair: "Add identity <expression over workflow input or validated data>.",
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
            stable: identity.stable,
          },
        });
      }
    }

    if (!statement.input) {
      add({
        code: "E207",
        message: `Action '${statement.label}' is missing input.`,
        location: statement.location,
        repair: "Add input { ... } using untainted workflow values.",
      });
    } else if (analyze(statement.input).binding.tainted) {
      add({
        code: "E203",
        message: `Observed data reaches action '${statement.label}' without validation.`,
        location: statement.input.location ?? statement.location,
        repair: "Pass the observed value through validate before using it as action input.",
      });
    }

    if (!statement.recovery || !actionRecovery.has(statement.recovery)) {
      add({
        code: "E204",
        message: `Action '${statement.label}' must declare a recognized recovery mode.`,
        location: statement.location,
        repair: "Use the provider contract's mode, or recovery unknown when no verified source exists.",
      });
    } else if (operation && statement.recovery !== operation.recovery.mode) {
      add({
        code: "E205",
        message: `Action '${statement.label}' declares '${statement.recovery}' but provider contract requires '${operation.recovery.mode}'.`,
        location: statement.location,
        repair: operation.recovery.mode === "unknown"
          ? "Use recovery unknown; execution will remain blocked until provider semantics are established."
          : `Use recovery ${operation.recovery.mode}; do not infer a different provider guarantee.`,
        details: {
          contractEvidence: {
            level: operation.recovery.evidence.level,
            source: operation.recovery.evidence.source,
          },
        },
      });
    }

    checkRecovery(statement, operation);
    const reconcileOperation = operation?.recovery.operation;
    if (reconcileOperation) {
      requiredRuntimeGrants.add(reconcileOperation);
      if (!declaredGrants.has(reconcileOperation)) {
        add({
          code: "E106",
          message: `Recovery for '${statement.label}' requires undeclared grant '${reconcileOperation}'.`,
          location: statement.location,
          repair: `Add ${reconcileOperation} to grants.`,
        });
      }
    }
  }

  /** @param {Action | Observe} statement @param {Operation | null} operation */
  function checkRecovery(statement, operation) {
    if (operation?.recovery.mode === "unknown") {
      add({
        code: "B206",
        severity: "blocker",
        message: `${statement.type === "Action" ? "Action" : "Observation"} '${statement.label}' has unknown recovery semantics and cannot execute.`,
        location: statement.location,
        repair: "Attach an authoritative or conformance-tested provider contract before execution.",
      });
    }
  }

  /** @param {Action | Observe} statement */
  function checkOperation(statement) {
    const expectedKind = statement.type === "Action" ? "action" : "observation";
    const operation = Object.hasOwn(catalog.operations, statement.operation)
      ? catalog.operations[statement.operation] : null;
    if (!operation) {
      add({
        code: "E101",
        message: `Unknown provider operation '${statement.operation}'.`,
        location: statement.location,
        repair: "Choose an operation from the verified provider catalog.",
      });
      return null;
    }
    if (operation.kind !== expectedKind) {
      add({
        code: "E102",
        message: `'${statement.operation}' is ${operation.kind}, not ${expectedKind}.`,
        location: statement.location,
        repair: expectedKind === "action"
          ? "Call consequential operations only with action."
          : "Call externally determined reads only with observe.",
      });
      return null;
    }
    if (!declaredGrants.has(statement.operation)) {
      add({
        code: "E103",
        message: `Operation '${statement.operation}' is not declared in grants.`,
        location: statement.location,
        repair: `Add ${statement.operation} to the workflow grants block.`,
      });
    }
    requiredRuntimeGrants.add(statement.operation);
    return operation;
  }
}
