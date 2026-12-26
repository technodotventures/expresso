import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "bun:test";
import { compile } from "../src/compiler/compile.mjs";
import { parse } from "../src/language/parser.mjs";
import { loadCatalog } from "../src/providers/catalog.mjs";
import {
  execute,
  OutcomeUnknownError,
  RuntimeError,
} from "../src/runtime/execute.mjs";
import { MemoryJournal } from "../src/runtime/journal.mjs";
import { createSyntheticProviders } from "../src/runtime/synthetic-providers.mjs";
import { fixture, foundation, input, runtimeGrants, operation } from "./helpers.mjs";

test("preserves the refund provider identity contract", async () => {
  const catalog = await loadCatalog(resolve("providers/catalog.json"));

  assert.equal(
    operation(catalog, "payments.refund").providerIdentity?.field,
    "refund_id",
  );
});

async function customerRequest(failAfterRefundOnce = true) {
  const source = await fixture("examples/customer-resolution.expresso");
  const customerInput = JSON.parse(
    await fixture("examples/customer-resolution.input.json"),
  );
  const catalog = await loadCatalog(resolve("providers/catalog.json"));
  const parsed = parse(source);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.ast);
  const compiled = compile(parsed.ast, catalog, { source });
  assert.equal(compiled.executable, true);
  assert.ok(compiled.ir);

  const synthetic = createSyntheticProviders({
    failAfterRefundOnce,
    proposal: {
      amount: 48,
      customer_id: customerInput.customer_id,
      reason: "duplicate charge",
    },
  });
  const journal = new MemoryJournal();
  const request = {
    ir: compiled.ir,
    catalog,
    providers: synthetic.providers,
    input: customerInput,
    executionId: "runtime-test-customer-resolution",
    runtimeGrants: [
      "ai.propose_refund",
      "payments.refund",
      "payments.lookup_refund",
      "messages.send_confirmation",
      "messages.lookup_confirmation",
      "support.close_ticket",
      "support.lookup_ticket",
    ],
    journal,
  };

  return { request, synthetic };
}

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
  const { catalog, compiled } = await foundation();
  const synthetic = createSyntheticProviders({ failAfterRefundOnce: true });
  const journal = new MemoryJournal();
  const request = {
    ir: compiled.ir,
    catalog,
    providers: synthetic.providers,
    input,
    executionId: "runtime-test-1",
    runtimeGrants,
    journal,
  };

  await assert.rejects(() => execute(request), OutcomeUnknownError);
  const result = await execute(request);

  assert.equal(result.status, "completed");
  assert.equal(synthetic.inspect().dispatches, 1);
  assert.equal(Object.keys(synthetic.inspect().refunds).length, 1);
  assert.deepEqual(
    journal.snapshot().map((entry) => entry.type),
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

test("requires explicit host grants before any provider dispatch", async () => {
  const { catalog, compiled } = await foundation();
  const synthetic = createSyntheticProviders();

  await assert.rejects(
    () => execute({
      ir: compiled.ir,
      catalog,
      providers: synthetic.providers,
      input,
      executionId: "runtime-test-no-grants",
      journal: new MemoryJournal(),
    }),
    (error) => (
      error instanceof RuntimeError
      && error.code === "R001_IR_REJECTED"
      && Array.isArray(error.details)
      && error.details.some((item) => item.code === "I101")
    ),
  );
  assert.equal(synthetic.inspect().dispatches, 0);
});

test("fails closed before repeating a non-repeatable observation", async () => {
  const { catalog, compiled } = await foundation();
  const manualCatalog = structuredClone(catalog);
  operation(manualCatalog, "ai.propose_refund").recovery = {
    mode: "manual",
    evidence: {
      level: "developer_asserted",
      source: "Runtime recovery regression fixture.",
    },
  };
  let observationCalls = 0;
  const synthetic = createSyntheticProviders();
  /** @type {import("../src/runtime/execute.mjs").Providers} */
  const providers = {
    ...synthetic.providers,
    "ai.propose_refund": async () => {
      observationCalls += 1;
      throw new Error("Observation response was not committed.");
    },
  };
  const request = {
    ir: compiled.ir,
    catalog: manualCatalog,
    providers,
    input,
    executionId: "runtime-test-observation-recovery",
    runtimeGrants,
    journal: new MemoryJournal(),
  };

  await assert.rejects(() => execute(request), /not committed/);
  await assert.rejects(
    () => execute(request),
    (error) => (
      error instanceof RuntimeError
      && error.code === "R203_OBSERVATION_RECOVERY"
    ),
  );
  assert.equal(observationCalls, 1);
});

test("rejects observation input drift before redispatch", async () => {
  const { catalog, compiled } = await foundation();
  const observeStep = compiled.ir.steps.find((step) => step.kind === "observe");
  assert.ok(observeStep);
  const executionId = "runtime-test-observation-drift";
  let observationCalls = 0;
  const synthetic = createSyntheticProviders();
  /** @type {import("../src/runtime/execute.mjs").Providers} */
  const providers = {
    ...synthetic.providers,
    "ai.propose_refund": async () => {
      observationCalls += 1;
      return {};
    },
  };
  const journal = new MemoryJournal([
    {
      type: "ObservationPlanned",
      structuralIdentity: `${executionId}/${observeStep.structuralSite}`,
      operation: observeStep.operation,
      input: { case_id: "different-case", order_id: input.order_id },
      recovery: "repeatable",
    },
  ]);

  await assert.rejects(
    () => execute({
      ir: compiled.ir,
      catalog,
      providers,
      input,
      executionId,
      runtimeGrants,
      journal,
    }),
    (error) => (
      error instanceof RuntimeError
      && error.code === "R202_OBSERVATION_PLAN_DRIFT"
    ),
  );
  assert.equal(observationCalls, 0);
});

test("reconciles a structured provider identity by value", async () => {
  const { catalog, compiled } = await foundation();
  const ir = structuredClone(compiled.ir);
  const action = ir.steps.find((step) => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = {
    type: "RecordExpression",
    fields: {
      refund_id: action.providerIdentity,
    },
  };
  const synthetic = createSyntheticProviders();
  const refunds = new Map();
  let dispatches = 0;
  /** @type {import("../src/runtime/execute.mjs").Providers} */
  const providers = {
    ...synthetic.providers,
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
  const request = {
    ir,
    catalog,
    providers,
    input,
    executionId: "runtime-test-structured-identity",
    runtimeGrants,
    journal: new MemoryJournal(),
  };

  await assert.rejects(() => execute(request), OutcomeUnknownError);
  const result = await execute(request);

  assert.equal(result.status, "completed");
  assert.equal(dispatches, 1);
});

async function refundRequest() {
  const { catalog, compiled } = await foundation();
  const synthetic = createSyntheticProviders({ failAfterRefundOnce: true });
  const request = {
    ir: compiled.ir, catalog, providers: synthetic.providers, executionId: "refund-test",
    runtimeGrants, input, journal: new MemoryJournal(),
  };
  return { request, synthetic };
}

async function pendingRefund() {
  const pending = await refundRequest();
  await assert.rejects(execute(pending.request), OutcomeUnknownError);
  return pending;
}

test("freezes provider identity at Planned and rejects drift", async () => {
  const { request, synthetic } = await pendingRefund();
  const entries = request.journal.snapshot();
  const plan = entries.find(entry => entry.type === "ActionPlanned");
  assert.ok(plan);
  plan.providerIdentity = "different-case";
  await assert.rejects(execute({ ...request, journal: new MemoryJournal(entries) }),
    error => error instanceof RuntimeError && error.code === "R200_IDENTITY_DRIFT");
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("rejects action recovery and input drift before provider recovery", async () => {
  const { request, synthetic } = await pendingRefund();
  let lookups = 0;
  request.providers["payments.lookup_refund"] = () => { lookups++; return { found: false }; };
  for (const { change, code } of [
    { change: { recovery: "manual" }, code: "R204_ACTION_PLAN_DRIFT" },
    { change: { recoveryOperation: "other.lookup" }, code: "R204_ACTION_PLAN_DRIFT" },
    { change: { input: { amount: 1 } }, code: "R205_ACTION_INPUT_DRIFT" },
  ]) {
    const entries = request.journal.snapshot();
    const plan = entries.find(entry => entry.type === "ActionPlanned");
    assert.ok(plan);
    Object.assign(plan, change);
    await assert.rejects(execute({ ...request, journal: new MemoryJournal(entries) }),
      error => error instanceof RuntimeError && error.code === code);
  }
  assert.equal(lookups, 0);
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("fails closed when deterministic validation rejects a proposal", async () => {
  const { catalog, compiled } = await foundation();
  const synthetic = createSyntheticProviders({
    proposal: {
      amount: 750,
      customer_id: "customer-1",
      reason: "too large",
    },
  });
  await assert.rejects(
    () => execute({
      ir: compiled.ir,
      catalog,
      providers: synthetic.providers,
      input,
      executionId: "runtime-test-validation",
      runtimeGrants,
      journal: new MemoryJournal(),
    }),
    (error) => error instanceof RuntimeError
      && error.code === "R100_VALIDATION_FAILED",
  );
  assert.equal(synthetic.inspect().dispatches, 0);
});

test("requires an explicit reconciliation answer before redispatch", async () => {
  const { request, synthetic } = await pendingRefund();
  for (const invalid of [null, {}, { found: "false" }, { found: true }, { found: true, result: null },
    { found: true, result: () => true }, { found: false, result: {} }, { found: false, error: "timeout" }]) {
    request.providers["payments.lookup_refund"] = () => invalid;
    await assert.rejects(execute(request), error => error instanceof OutcomeUnknownError
      && error.cause instanceof RuntimeError && error.cause.code === "R301_PROVIDER_RESULT");
    assert.equal(request.journal.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  }
  assert.equal(synthetic.inspect().dispatches, 1);
  assert.equal(request.journal.snapshot().filter(entry => entry.type === "ActionDispatched").length, 1);
});

test("checks committed observations and completed actions against their original plans", async () => {
  const { request, synthetic } = await pendingRefund();
  await execute(request);
  await assert.rejects(execute({ ...request, input: { ...input, case_id: "changed" } }),
    { code: "R202_OBSERVATION_PLAN_DRIFT" });
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = { type: "Literal", value: "changed" };
  await assert.rejects(execute(request), { code: "R200_IDENTITY_DRIFT" });
  assert.equal(synthetic.inspect().dispatches, 1);
  const orphaned = request.journal.snapshot().slice(1);
  await assert.rejects(execute({ ...request, journal: new MemoryJournal(orphaned) }), { code: "R003_JOURNAL" });
});

test("guards against concurrent execution and mutations after load", async () => {
  const { request, synthetic } = await refundRequest();
  const attempt = execute(request);
  const concurrent = execute(request);
  request.ir.steps.length = 0;
  await assert.rejects(concurrent, { code: "R005_IN_PROGRESS" });
  await assert.rejects(attempt, OutcomeUnknownError);
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("validates input before calling providers and rejects coercion and inherited values", async () => {
  const { request, synthetic } = await refundRequest();
  for (const invalid of [{}, { ...input, remaining_paid: "500" }, { ...input, remaining_paid: 1.5 }]) {
    await assert.rejects(execute({ ...request, input: invalid }), { code: "R004_INPUT" });
  }
  assert.deepEqual(request.journal.snapshot(), []);
  request.providers["ai.propose_refund"] = () => ({ amount: "250", customer_id: input.customer_id });
  await assert.rejects(execute(request), { code: "R100_VALIDATION_FAILED" });
  const validation = request.ir.steps.find(step => step.kind === "validate");
  assert.ok(validation);
  validation.requirements = [{ type: "Reference", path: ["proposal", "constructor"] }];
  await assert.rejects(execute(request), { code: "R101_REFERENCE" });
  assert.equal(synthetic.inspect().dispatches, 0);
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
      assert.equal(synthetic.inspect().dispatches, 1);
    } else {
      await execute(request);
      assert.equal(synthetic.inspect().dispatches, 2);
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
  assert.equal(synthetic.inspect().dispatches, 1);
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

test("requires a lookup handler before planning a reconcilable action", async () => {
  const { request, synthetic } = await refundRequest();
  delete request.providers["payments.lookup_refund"];
  await assert.rejects(execute(request), { code: "R300_PROVIDER_UNAVAILABLE" });
  assert.equal(synthetic.inspect().dispatches, 0);
  assert.deepEqual(request.journal.snapshot().map(event => event.type),
    ["ObservationPlanned", "ObservationCommitted"]);
});

test("preserves ordinary execution IDs and rejects ambiguous structural prefixes", async () => {
  const { request } = await refundRequest();
  request.executionId = "tenant/order%20";
  await assert.rejects(execute(request), OutcomeUnknownError);
  assert.ok(request.journal.snapshot()[0]?.structuralIdentity.startsWith("tenant/order%20/"));
  request.executionId = "tenant/Flow/action:another";
  await assert.rejects(execute(request), { code: "R002_EXECUTION_ID" });
});

test("awaits durable plans, commits and snapshots across journal failures", async () => {
  const { request, synthetic } = await refundRequest();
  const storage = request.journal;
  let fail = "ObservationPlanned";
  let observations = 0;
  const propose = request.providers["ai.propose_refund"];
  assert.ok(propose);
  request.providers["ai.propose_refund"] = (values, context) => {
    observations++;
    assert.equal(storage.snapshot().at(-1)?.type, "ObservationPlanned");
    return propose(values, context);
  };
  const journal = {
    snapshot: async () => storage.snapshot(),
    /** @param {import("../src/runtime/journal.mjs").Entry} event */
    async append(event) {
      await Bun.sleep(1);
      if (event.type === fail) throw new Error("storage offline");
      storage.append(event);
    },
  };
  const attempt = () => execute({ ...request, journal });
  await assert.rejects(attempt(), /storage offline/);
  assert.equal(observations, 0);
  fail = "ActionPlanned";
  await assert.rejects(attempt(), /storage offline/);
  assert.equal(synthetic.inspect().dispatches, 0);
  fail = "ActionDispatched";
  await assert.rejects(attempt(), /storage offline/);
  assert.equal(synthetic.inspect().dispatches, 0);
  assert.equal(storage.snapshot().at(-1)?.type, "ActionPlanned");
  fail = "ActionCompleted";
  await assert.rejects(attempt(), OutcomeUnknownError);
  await assert.rejects(attempt(), error => error instanceof OutcomeUnknownError
    && error.cause instanceof Error && error.cause.message === "storage offline");
  assert.equal(storage.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  fail = "";
  const result = await attempt();
  assert.equal(observations, 1);
  assert.equal(synthetic.inspect().dispatches, 1);
  assert.deepEqual(result.journal, storage.snapshot());
  assert.equal(result.journal.at(-1)?.recovered, true);
});

test("rejects renamed or removed sites and out-of-order histories before dispatch", async () => {
  const { request, synthetic } = await pendingRefund();
  const events = request.journal.snapshot();
  assert.ok(events[2]);
  for (const entries of [[...events, events[2]], events.toReversed(), events.slice(2)]) {
    await assert.rejects(execute({ ...request, journal: new MemoryJournal(entries) }),
      { code: "R003_JOURNAL" });
  }
  const step = request.ir.steps.at(-1);
  assert.ok(step?.kind === "action");
  step.label = "renamed";
  step.structuralSite = `${request.ir.workflow.name}/action:renamed`;
  await assert.rejects(execute(request), { code: "R003_JOURNAL" });
  request.ir.steps.pop();
  await assert.rejects(execute(request), { code: "R003_JOURNAL" });
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("isolates replay and results when execution IDs share a prefix", async () => {
  const { request, synthetic } = await pendingRefund();
  const other = { ...request, executionId: "refund-test/child", input: { ...input, case_id: "other" } };
  await Promise.all([execute(request), execute(other)]);
  for (const run of [request, other]) {
    const result = await execute(run);
    assert.equal(result.journal.length, run === request ? 6 : 5);
    assert.ok(result.journal.every(event =>
      event.structuralIdentity.startsWith(`${run.executionId}/${run.ir.workflow.name}/`)));
  }
  assert.equal(request.journal.snapshot().length, 11);
  assert.equal(synthetic.inspect().dispatches, 2);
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

test("rejects unserializable workflow, input and provider data with stable diagnostics", async () => {
  const { request, synthetic } = await refundRequest();
  const invalid = { method() {} };
  await assert.rejects(execute({ ...request, input: { ...input, invalid } }), { code: "R004_INPUT" });
  await assert.rejects(execute({ ...request, ir: Object.assign({}, request.ir, invalid) }),
    { code: "R001_IR_REJECTED" });
  assert.deepEqual(request.journal.snapshot(), []);
  const cycle = {};
  Object.assign(cycle, { cycle });
  for (const result of [cycle, invalid, { amount: Infinity }, null, [1, 2]]) {
    request.providers["ai.propose_refund"] = () => result;
    await assert.rejects(execute(request), { code: "R301_PROVIDER_RESULT" });
  }
  assert.deepEqual(request.journal.snapshot().map(entry => entry.type), ["ObservationPlanned"]);
  assert.equal(synthetic.inspect().dispatches, 0);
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

test("synthetic providers reject missing identities and malformed effects without storing receipts", async () => {
  const { request, synthetic } = await refundRequest();
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.input.fields = {};
  await assert.rejects(execute(request), { code: "R303_PROVIDER_INPUT" });
  assert.equal(request.journal.snapshot().at(-1)?.type, "ActionFailed");
  const context = { executionId: "test", structuralIdentity: "test/action", providerIdentity: "id" };
  const refund = request.providers["payments.refund"];
  assert.ok(refund);
  for (const amount of [-1, 0, 5.5, "100", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => refund({ amount }, context), { code: "R303_PROVIDER_INPUT" });
  }
  for (const providerIdentity of ["  ", {}, undefined, null, []]) {
    assert.throws(() => refund({ amount: 1 }, { ...context, providerIdentity }), { code: "R303_PROVIDER_INPUT" });
  }
  for (const name of ["messages.send_confirmation", "support.close_ticket"]) {
    const handler = request.providers[name];
    assert.ok(handler);
    assert.throws(() => handler({}, context), { code: "R303_PROVIDER_INPUT" });
  }
  const { refunds, confirmations, tickets } = synthetic.inspect();
  assert.deepEqual([refunds, confirmations, tickets], [{}, {}, {}]);
});

test("a missing later handler blocks the first effect without blocking recovery", async () => {
  for (const missing of ["support.close_ticket", "support.lookup_ticket"]) {
    const { request, synthetic } = await customerRequest(false);
    delete request.providers[missing];
    await assert.rejects(execute(request), { code: "R300_PROVIDER_UNAVAILABLE" });
    assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 0, confirmations: 0, tickets: 0 });
    assert.deepEqual(request.journal.snapshot().map(event => event.type),
      ["ObservationPlanned", "ObservationCommitted"]);
  }
  const { request, synthetic } = await customerRequest();
  await assert.rejects(execute(request), OutcomeUnknownError);
  delete request.providers["payments.refund"];
  await execute(request);
  const replay = await execute({ ...request, providers: {} });
  assert.equal(replay.status, "completed");
  assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 1, tickets: 1 });
});

test("resumes the customer workflow after interruption on either side of every journal write", async () => {
  const baseline = await execute((await customerRequest(false)).request);
  assert.equal(baseline.journal.length, 11);
  for (const afterCommit of [false, true]) {
    for (const interrupt of baseline.journal.keys()) {
      const { request, synthetic } = await customerRequest(false);
      let index = 0;
      const journal = {
        snapshot: () => request.journal.snapshot(),
        /** @param {import("../src/runtime/journal.mjs").Entry} event */
        append(event) {
          const stop = index++ === interrupt;
          if (!stop || afterCommit) request.journal.append(event);
          if (stop) throw new Error("interrupted");
        },
      };
      await assert.rejects(execute({ ...request, journal }), error => {
        const cause = error instanceof OutcomeUnknownError ? error.cause : error;
        return cause instanceof Error && cause.message === "interrupted";
      });
      request.journal = new MemoryJournal(JSON.parse(JSON.stringify(journal.snapshot())));
      const result = await execute(request);
      assert.deepEqual(result.journal.filter(entry => entry.type === "ActionCompleted").map(entry => entry.operation),
        ["payments.refund", "messages.send_confirmation", "support.close_ticket"]);
      assert.equal(result.journal.at(-1)?.type, "ActionCompleted");
      await execute({ ...request, providers: {} });
      assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 1, tickets: 1 });
    }
  }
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
  assert.equal(synthetic.inspect().dispatches, 1);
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
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("scopes journal reads to the requested execution and replays a complete snapshot once", async () => {
  const { request } = await pendingRefund();
  await execute(request);
  const restored = new MemoryJournal(request.journal.snapshot());
  const id = request.executionId;
  const first = restored.snapshot(id)[0];
  assert.ok(first);
  restored.append({ ...first, structuralIdentity: `${id}/child/Flow/observe:label/action:extra` });
  first.operation = "changed";
  assert.deepEqual(restored.snapshot(id), request.journal.snapshot());
  assert.equal(restored.snapshot(`${id}/child`).length, 1);
  assert.deepEqual(restored.snapshot("missing"), []);
  /** @type {(string | undefined)[]} */
  const reads = [];
  const journal = {
    /** @param {string} [executionId] */
    snapshot(executionId) {
      reads.push(executionId);
      return restored.snapshot(executionId);
    },
    append() { throw new Error("Unexpected write on replay"); },
  };
  const result = await execute({ ...request, journal, providers: {} });
  assert.deepEqual(result.journal, request.journal.snapshot());
  assert.deepEqual(reads, [id]);
});

test("rejects direct completion or failure without dispatch and recovered completion without evidence", async () => {
  const { request, synthetic } = await pendingRefund();
  const entries = request.journal.snapshot();
  const plan = entries.find(event => event.type === "ActionPlanned");
  assert.ok(plan);
  for (const event of [
    { type: "ActionFailed", error: "failure" },
    { type: "ActionCompleted", recovered: false, output: {} },
    { type: "ActionCompleted", recovered: true },
    { type: "ActionCompleted", output: {} },
  ]) {
    const journal = new MemoryJournal(entries.slice(0, 3));
    journal.append({ ...plan, ...event });
    await assert.rejects(execute({ ...request, journal }), { code: "R003_JOURNAL" });
  }
  assert.equal(synthetic.inspect().dispatches, 1);
});

test("a journal outage after dispatch preserves the unknown outcome and both causes", async () => {
  for (const failingEvent of ["ActionOutcomeUnknown", "ActionCompleted"]) {
    const { request } = await refundRequest();
    const storage = request.journal;
    const synthetic = createSyntheticProviders({ failAfterRefundOnce: failingEvent === "ActionOutcomeUnknown" });
    const outage = new Error("journal unavailable");
    let online = true;
    const journal = {
      snapshot() {
        if (!online) throw outage;
        return storage.snapshot();
      },
      /** @param {import("../src/runtime/journal.mjs").Entry} event */
      append(event) {
        if (event.type === failingEvent) {
          online = false;
          throw outage;
        }
        storage.append(event);
      },
    };
    await assert.rejects(execute({ ...request, providers: synthetic.providers, journal }), error =>
      error instanceof OutcomeUnknownError && error.cause instanceof AggregateError
      && error.cause.errors.length === 2 && error.cause.errors[1] === outage);
    assert.equal(storage.snapshot().at(-1)?.type, "ActionDispatched");
    const resumed = await execute({ ...request, providers: synthetic.providers });
    assert.equal(resumed.journal.at(-1)?.recovered, true);
    assert.equal(synthetic.inspect().dispatches, 1);
  }
});
