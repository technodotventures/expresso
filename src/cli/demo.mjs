import { resolve } from "node:path";
import { compile } from "../compiler/compile.mjs";
import { execute, OutcomeUnknownError } from "../runtime/execute.mjs";
import { MemoryJournal } from "../runtime/journal.mjs";
import { createSyntheticProviders } from "../runtime/synthetic-providers.mjs";
import { emitResult, options, readWorkflow } from "./check.mjs";

/** @param {string[]} args @param {string} bundled */
export async function demoCommand(args, bundled) {
  const { positional, json } = options(args, ["json"]);
  if (positional.length > 1) throw new Error("demo accepts at most one scenario.");
  const [scenario = "lost-response"] = positional;
  const customer = scenario === "customer-resolution";
  if (!customer && scenario !== "lost-response") {
    throw new Error("Available demos: 'lost-response', 'customer-resolution'.");
  }
  if (json && !customer) {
    throw new Error("Option '--json' is only supported for the 'customer-resolution' demo.");
  }

  const example = customer ? scenario : "refund";
  const base = resolve(import.meta.dir, "../../examples", example);
  const file = `${base}.expresso`;
  const { parsed, source, catalog } = await readWorkflow(file, bundled, bundled);
  if (!parsed.ast) {
    emitResult(parsed, file, json);
    return;
  }
  const compiled = compile(parsed.ast, catalog, { source });
  if (!compiled.ir || !compiled.executable) {
    emitResult(compiled, file, json);
    return;
  }
  const input = await Bun.file(`${base}.input.json`).json();
  const synthetic = createSyntheticProviders({
    failAfterRefundOnce: true,
    proposal: { amount: customer ? 48 : 250, customer_id: input.customer_id, reason: "duplicate charge" },
  });
  const journal = new MemoryJournal();
  const request = {
    ir: compiled.ir, catalog, providers: synthetic.providers, input, journal,
    executionId: `demo-${example}-1`,
    runtimeGrants: [
      "ai.propose_refund", "payments.refund", "payments.lookup_refund",
      ...(customer ? [
        "messages.send_confirmation", "messages.lookup_confirmation",
        "support.close_ticket", "support.lookup_ticket",
      ] : []),
    ],
  };

  function snapshot() {
    const { providerDispatches, refunds, confirmations, tickets } = synthetic.inspect();
    return {
      providerDispatches,
      externalEffects: {
        refunds: Object.keys(refunds).length,
        confirmations: Object.keys(confirmations).length,
        tickets: Object.keys(tickets).length,
      },
      journalEvents: journal.snapshot().map(entry => entry.type),
    };
  }

  try {
    await execute(request);
    throw new Error("The demo did not interrupt the refund as expected.");
  } catch (error) {
    if (!(error instanceof OutcomeUnknownError)) throw error;
  }
  const interruption = snapshot();
  const { status, executionId, journal: entries } = await execute(request);
  const recovery = snapshot();
  if (!customer) {
    console.log("Attempt 1: provider succeeded, response was lost.");
    console.log("Attempt 2: runtime reconciled the planned action.");
    console.log(JSON.stringify({
      status, providerDispatches: recovery.providerDispatches.refunds,
      externalRefunds: recovery.externalEffects.refunds, journalEvents: recovery.journalEvents,
    }, null, 2));
    return;
  }
  if (!json) {
    console.log("Attempt 1: refund succeeded, response was lost.");
    console.log("Attempt 2: refund reconciled; confirmation sent; ticket closed.");
    console.log("Result: Refunded once. Customer told. Ticket closed.");
    return;
  }
  const { refunds, confirmations, tickets } = recovery.providerDispatches;
  const counts = new Map([
    ["payments.refund", refunds], ["messages.send_confirmation", confirmations],
    ["support.close_ticket", tickets],
  ]);
  const actions = entries.filter(entry => entry.type === "ActionCompleted")
    .map(({ operation, recovered }) => ({
      operation, status: "completed", recovered, dispatches: operation && counts.get(operation),
    }));
  console.log(JSON.stringify({
    scenario, status, executionId,
    interruption: {
      ...interruption,
      journalOutcome: interruption.journalEvents.includes("ActionCompleted") ? "completed" : "unresolved",
    },
    recovery: { ...recovery, actions },
  }, null, 2));
}
