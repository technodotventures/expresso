import assert from "node:assert/strict";
import { test } from "bun:test";
import { execute, MemoryJournal, OutcomeUnknownError, RuntimeError } from "../src/index.mjs";
import { input, operation } from "./helpers.mjs";
import { customerRequest, pendingRefund, refundRequest } from "./runtime-fixtures.mjs";

test("recovers one customer resolution without repeating any completed effect", async () => {
  const { request, synthetic } = await customerRequest();
  const { journal } = request;
  await assert.rejects(() => execute(request), OutcomeUnknownError);
  assert.deepEqual(synthetic.inspect().providerDispatches, {
    refunds: 1,
    confirmations: 0,
    tickets: 0,
  });

  const result = await execute(request);
  assert.equal(result.status, "completed");
  assert.deepEqual(synthetic.inspect().providerDispatches, {
    refunds: 1,
    confirmations: 1,
    tickets: 1,
  });
  assert.equal(Object.keys(synthetic.inspect().refunds).length, 1);
  assert.equal(Object.keys(synthetic.inspect().confirmations).length, 1);
  assert.equal(Object.keys(synthetic.inspect().tickets).length, 1);
  assert.deepEqual(
    journal.snapshot()
      .filter((entry) => entry.type === "ActionCompleted")
      .map((entry) => ({
        operation: entry.operation,
        recovered: entry.recovered,
      })),
    [
      { operation: "payments.refund", recovered: true },
      { operation: "messages.send_confirmation", recovered: false },
      { operation: "support.close_ticket", recovered: false },
    ],
  );
});

test("reconciles a lost response without dispatching a duplicate action", async () => {
  const { request, synthetic } = await pendingRefund();
  const result = await execute(request);


  assert.equal(result.status, "completed");
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  assert.equal(Object.keys(synthetic.inspect().refunds).length, 1);
  assert.deepEqual(
    result.journal.map(entry => entry.type),
    [
      "ObservationPlanned",
      "ObservationCommitted",
      "ActionPlanned",
      "ActionDispatched",
      "ActionOutcomeUnknown",
      "ActionCompleted",
    ],
  );
});

test("reconciles a structured provider identity by value", async () => {
  const { request } = await refundRequest();
  const { ir } = request;
  const action = ir.steps.find((step) => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = {
    type: "RecordExpression",
    fields: {
      refund_id: action.providerIdentity,
    },
  };
  const refunds = new Map();
  let dispatches = 0;
  request.providers = {
    ...request.providers,
    "payments.refund": async (actionInput, context) => {
      dispatches += 1;
      const key = JSON.stringify(context.providerIdentity);
      const receipt = {
        refund_id: structuredClone(context.providerIdentity),
        status: "succeeded",
        amount: actionInput.amount,
      };
      refunds.set(key, receipt);
      throw new OutcomeUnknownError();
    },
    "payments.lookup_refund": async (reconcileInput) => {
      const result = refunds.get(JSON.stringify(reconcileInput.provider_identity));
      return result
        ? { found: true, result: structuredClone(result) }
        : { found: false };
    },
  };
  await assert.rejects(() => execute(request), OutcomeUnknownError);
  const result = await execute(request);

  assert.equal(result.status, "completed");
  assert.equal(dispatches, 1);
});

test("requires an explicit reconciliation answer before redispatch", async () => {
  const { request, synthetic } = await pendingRefund();
  for (const invalid of [null, {}, { found: "false" }, { found: true }, { found: true, result: null },
    { found: true, result: () => true }, { found: false, result: {} }, { found: false, error: "timeout" },
    Object.defineProperty({ found: false }, "error", { value: "timeout" }),
    { found: false, [Symbol("error")]: "timeout" },
    { get found() { return false; } },
    new class { found = false; get error() { return "unavailable"; } }(),
  ]) {
    request.providers["payments.lookup_refund"] = () => invalid;
    await assert.rejects(execute(request), error => error instanceof OutcomeUnknownError
      && error.cause instanceof RuntimeError && error.cause.code === "R301_PROVIDER_RESULT");
    assert.equal(request.journal.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  }
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  assert.equal(request.journal.snapshot().filter(entry => entry.type === "ActionDispatched").length, 1);
});

test("idempotent retries and manual recovery honor the frozen contract", async () => {
  for (const mode of ["idempotent_retry", "manual"]) {
    const { request, synthetic } = await refundRequest();
    const step = request.ir.steps.find(candidate => candidate.kind === "action");
    assert.ok(step);
    step.recovery = mode;
    const recovery = operation(request.catalog, step.operation).recovery;
    recovery.mode = mode;
    delete recovery.operation;
    await assert.rejects(execute(request), OutcomeUnknownError);
    if (mode === "manual") {
      await assert.rejects(execute(request), { code: "R201_MANUAL_RECOVERY" });
      assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
    } else {
      await execute(request);
      assert.equal(synthetic.inspect().providerDispatches.refunds, 2);
      assert.equal(Object.keys(synthetic.inspect().refunds).length, 1);
    }
  }
});

test("synthetic recovery matches structured identities by value and isolates receipts", async () => {
  const { request, synthetic } = await refundRequest();
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = {
    type: "RecordExpression",
    fields: { id: action.providerIdentity, order: { type: "Reference", path: ["input", "order_id"] } },
  };
  await assert.rejects(execute(request), OutcomeUnknownError);
  const receipt = Object.values(synthetic.inspect().refunds)[0];
  assert.ok(receipt);
  receipt.amount = -1;
  const restored = new MemoryJournal(JSON.parse(JSON.stringify(request.journal.snapshot())));
  await execute({ ...request, journal: restored });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  assert.equal(Object.values(synthetic.inspect().refunds)[0]?.amount, 250);
  const context = {
    executionId: "second", structuralIdentity: "second/action",
    providerIdentity: { order: input.order_id, id: input.case_id },
  };
  const refund = request.providers["payments.refund"];
  assert.ok(refund);
  assert.throws(() => refund({ amount: 999 }, context),
    { code: "R302_IDENTITY_CONFLICT" });
});

test("retries a failed action only after its lookup confirms absence", async () => {
  const { request } = await refundRequest();
  let attempts = 0;
  const events = request.journal;
  request.providers["payments.refund"] = () => {
    if (++attempts < 3) throw new Error("unavailable");
    return { status: "ok" };
  };
  await assert.rejects(execute(request), /unavailable/);
  await assert.rejects(execute(request), /unavailable/);
  await execute(request);
  await execute(request);
  assert.equal(attempts, 3);
  assert.deepEqual(events.snapshot().map(event => event.type), ["ObservationPlanned",
    "ObservationCommitted", "ActionPlanned", "ActionDispatched", "ActionFailed",
    "ActionDispatched", "ActionFailed", "ActionDispatched", "ActionCompleted"]);
});

test("leaves a dispatched action pending if its receipt cannot be recorded", async () => {
  const { request } = await refundRequest();
  let dispatches = 0;
  request.providers["payments.refund"] = () => {
    dispatches++;
    return { invalid() {} };
  };
  request.providers["payments.lookup_refund"] = () => ({ found: true, result: { status: "succeeded" } });
  await assert.rejects(execute(request), { code: "R301_PROVIDER_RESULT" });
  assert.equal(request.journal.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  const result = await execute(request);
  assert.equal(result.journal.at(-1)?.recovered, true);
  assert.equal(dispatches, 1);
});

test("records each new reconciliation reason once and preserves the original pending action", async () => {
  const { request, synthetic } = await pendingRefund();
  const lookup = request.providers["payments.lookup_refund"];
  assert.ok(lookup);
  const first = request.journal.snapshot().at(-1);
  assert.equal(first?.type, "ActionOutcomeUnknown");
  assert.match(first?.reason ?? "", /lost the response/);
  request.providers["payments.lookup_refund"] = () => ({ reason: "still processing" });
  await assert.rejects(execute(request), { code: "R_OUTCOME_UNKNOWN", message: "still processing" });
  await assert.rejects(execute(request), OutcomeUnknownError);
  assert.equal(request.journal.snapshot().at(-1)?.reason, "still processing");
  request.providers["payments.lookup_refund"] = () => { throw new Error("unavailable"); };
  await assert.rejects(execute(request), OutcomeUnknownError);
  await assert.rejects(execute(request), OutcomeUnknownError);
  const entries = request.journal.snapshot().filter(entry => entry.type === "ActionOutcomeUnknown");
  assert.equal(entries.length, 3);
  assert.match(entries.at(-1)?.reason ?? "", /did not establish/);
  request.providers["payments.lookup_refund"] = lookup;
  const result = await execute(request);
  assert.equal(result.journal.at(-1)?.recovered, true);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});

test("manual recovery preserves a durable reason and rejects empty reasons on replay", async () => {
  const { request, synthetic } = await refundRequest();
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.recovery = "manual";
  const recovery = operation(request.catalog, action.operation).recovery;
  recovery.mode = "manual";
  delete recovery.operation;
  await assert.rejects(execute(request), OutcomeUnknownError);
  const events = request.journal.snapshot();
  const last = events.at(-1);
  assert.ok(last?.reason);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(execute(request), { code: "R201_MANUAL_RECOVERY", details: { reason: last.reason } });
  }
  assert.deepEqual(request.journal.snapshot(), events);
  last.reason = " ";
  await assert.rejects(execute({ ...request, journal: new MemoryJournal(events) }), { code: "R003_JOURNAL" });
  assert.equal(new OutcomeUnknownError(" ").message, "Provider outcome is unknown.");
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});

test("requires a durable receipt before later effects, including after a lookup or restart", async () => {
  const cycle = {};
  Object.assign(cycle, { cycle });
  for (const receipt of [undefined, null, NaN, Infinity, 1n, new Date(), new Map(), { id: undefined }, cycle]) {
    const { request, synthetic } = await customerRequest(false);
    request.providers["payments.refund"] = () => receipt;
    await assert.rejects(execute(request), { code: "R301_PROVIDER_RESULT" });
    assert.equal(request.journal.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
    request.providers["payments.lookup_refund"] = () => ({ found: true, result: receipt });
    await assert.rejects(execute(request), OutcomeUnknownError);
    const entries = request.journal.snapshot();
    const dispatch = entries.find(entry => entry.type === "ActionDispatched");
    assert.ok(dispatch);
    for (const recovered of [true, false]) {
      const completed = { ...dispatch, type: "ActionCompleted", recovered, output: receipt };
      const events = entries.slice(0, entries.indexOf(dispatch) + 1);
      const restored = {
        snapshot: () => [...events, { ...completed, sequence: events.length + 1 }],
        append() { assert.fail("corrupt history must not receive writes"); },
      };
      await assert.rejects(execute({ ...request, journal: restored }), { code: "R003_JOURNAL" });
    }
    assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 0, confirmations: 0, tickets: 0 });
  }
});

test("synchronous provider data cannot run a then getter or turn a receipt into a redispatch", async () => {
  let reads = 0;
  /** @param {string} key */
  const dynamic = key => Object.defineProperty({ found: true, result: { paid: true } }, key, {
    get() {
      reads++;
      /** @param {(value: {found: boolean}) => void} resolve */
      return resolve => resolve({ found: false });
    },
  });
  const { request, synthetic } = await pendingRefund();
  const lookup = request.providers["payments.lookup_refund"];
  assert.ok(lookup);
  for (const key of ["then", "found", "result"]) {
    request.providers["payments.lookup_refund"] = () => dynamic(key);
    await assert.rejects(execute(request), OutcomeUnknownError);
  }
  request.providers["payments.lookup_refund"] = async (...args) => lookup(...args);
  const recovered = await execute(request);
  assert.equal(recovered.journal.at(-1)?.recovered, true);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  for (const op of ["ai.propose_refund", "payments.refund"]) {
    const fresh = await customerRequest(false);
    fresh.request.providers[op] = () => dynamic("then");
    await assert.rejects(execute(fresh.request), { code: "R301_PROVIDER_RESULT" });
    assert.equal(fresh.synthetic.inspect().providerDispatches.confirmations, 0);
  }
  assert.equal(reads, 0);
});

test("replay and successful reconciliation do not load disabled provider implementations", async () => {
  const { request, synthetic } = await pendingRefund();
  for (const name of ["ai.propose_refund", "payments.refund", "unused"]) {
    Object.defineProperty(request.providers, name, {
      enumerable: true,
      get() { return assert.fail(`Unexpected setup for ${name}`); },
    });
  }
  const resumed = await execute(request);
  assert.equal(resumed.journal.at(-1)?.recovered, true);
  Object.defineProperty(request, "providers", { get() { return assert.fail("Completed replay loaded providers"); } });
  const replay = await execute(request);
  assert.deepEqual(replay, resumed);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});

test("preflight and dispatch use the same handler even if the host changes after load", async () => {
  const { request, synthetic } = await customerRequest(false);
  const handler = request.providers["messages.send_confirmation"];
  let loads = 0;
  Object.defineProperty(request.providers, "messages.send_confirmation", {
    get() { loads++; return handler; },
  });
  const pending = execute(request);
  request.providers["support.close_ticket"] = () => assert.fail("dispatch used a replaced handler");
  await pending;
  assert.equal(loads, 1);
  assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 1, tickets: 1 });
});
