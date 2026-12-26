import assert from "node:assert/strict";
import { execute, MemoryJournal, OutcomeUnknownError } from "../src/index.mjs";
import { createSyntheticProviders } from "../src/runtime/synthetic-providers.mjs";
import customerInput from "../examples/customer-resolution.input.json" with { type: "json" };
import { compileExample, input, runtimeGrants } from "./helpers.mjs";

export async function customerRequest(failAfterRefundOnce = true) {
  const { compiled, catalog } = await compileExample("customer-resolution");
  const synthetic = createSyntheticProviders({
    failAfterRefundOnce,
    proposal: { amount: 48, customer_id: customerInput.customer_id, reason: "duplicate charge" },
  });
  const request = {
    ir: compiled.ir, catalog, providers: synthetic.providers, input: customerInput,
    executionId: "customer-test", journal: new MemoryJournal(),
    runtimeGrants: [...runtimeGrants, "messages.send_confirmation", "messages.lookup_confirmation",
      "support.close_ticket", "support.lookup_ticket"],
  };
  return { request, synthetic };
}

export async function refundRequest() {
  const { catalog, compiled } = await compileExample();
  const synthetic = createSyntheticProviders({ failAfterRefundOnce: true });
  const request = {
    ir: compiled.ir, catalog, providers: synthetic.providers, executionId: "refund-test",
    runtimeGrants, input, journal: new MemoryJournal(),
  };
  return { request, synthetic };
}

export async function pendingRefund() {
  const pending = await refundRequest();
  await assert.rejects(execute(pending.request), OutcomeUnknownError);
  return pending;
}
