import assert from "node:assert/strict";
import { test } from "bun:test";
import { execute, OutcomeUnknownError, RuntimeError } from "../src/index.mjs";
import { compileExample, input, operation } from "./helpers.mjs";
import { customerRequest, refundRequest } from "./runtime-fixtures.mjs";

test("preserves the refund provider identity contract", async () => {
  const { catalog } = await compileExample();

  assert.equal(
    operation(catalog, "payments.refund").providerIdentity?.field,
    "refund_id",
  );
});

test("requires explicit host grants before any provider dispatch", async () => {
  const { request, synthetic } = await refundRequest();
  await assert.rejects(execute({ ...request, runtimeGrants: undefined }), error =>
    error instanceof RuntimeError && error.code === "R001_IR_REJECTED"
    && Array.isArray(error.details) && error.details.some(item => item.code === "I101"));
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
});

test("fails closed before repeating a non-repeatable observation", async () => {
  const { request } = await refundRequest();
  operation(request.catalog, "ai.propose_refund").recovery.mode = "manual";
  let observationCalls = 0;
  request.providers["ai.propose_refund"] = () => {
    observationCalls++;
    throw new Error("Observation response was not committed.");
  };
  await assert.rejects(execute(request), /not committed/);
  await assert.rejects(execute(request), { code: "R203_OBSERVATION_RECOVERY" });
  assert.equal(observationCalls, 1);
});

test("rejects observation input drift before redispatch", async () => {
  const { request } = await refundRequest();
  const step = request.ir.steps.find(candidate => candidate.kind === "observe");
  assert.ok(step);
  let observationCalls = 0;
  request.providers[step.operation] = () => { observationCalls++; return {}; };
  request.journal.append({
    type: "ObservationPlanned",
    structuralIdentity: `${request.executionId}/${step.structuralSite}`,
    operation: step.operation,
    input: { case_id: "different-case", order_id: input.order_id },
    recovery: "repeatable",
  });
  await assert.rejects(execute(request), { code: "R202_OBSERVATION_PLAN_DRIFT" });
  assert.equal(observationCalls, 0);
});

test("fails closed when deterministic validation rejects a proposal", async () => {
  const { request, synthetic } = await refundRequest();
  request.providers["ai.propose_refund"] = () => ({
    amount: 750, customer_id: input.customer_id, reason: "too large",
  });
  await assert.rejects(execute(request), { code: "R100_VALIDATION_FAILED" });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
});

test("guards against concurrent execution and mutations after load", async () => {
  const { request, synthetic } = await refundRequest();
  const attempt = execute(request);
  const concurrent = execute(request);
  request.ir.steps.length = 0;
  await assert.rejects(concurrent, { code: "R005_IN_PROGRESS" });
  await assert.rejects(attempt, OutcomeUnknownError);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
});

test("requires a lookup handler before planning a reconcilable action", async () => {
  const { request, synthetic } = await refundRequest();
  delete request.providers["payments.lookup_refund"];
  await assert.rejects(execute(request), { code: "R300_PROVIDER_UNAVAILABLE" });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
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

test("rejects negative zero before JSON persistence can change a provider identity", async () => {
  const { request, synthetic } = await refundRequest();
  await assert.rejects(execute({ ...request, input: { ...input, remaining_paid: -0 } }),
    { code: "R004_INPUT" });
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  action.providerIdentity = { type: "Literal", value: -0 };
  await assert.rejects(execute(request), { code: "R001_IR_REJECTED" });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  assert.deepEqual(request.journal.snapshot(), []);
});

test("reserves a journal ID during host accessors and releases it on failed setup", async () => {
  for (const property of ["runtimeGrants", "ir", "catalog", "input", "providers"]) {
    const { request, synthetic } = await refundRequest();
    /** @type {Promise<void>[]} */
    const overlaps = [];
    const host = Object.defineProperty({ ...request }, property, {
      get() {
        overlaps.push(assert.rejects(execute(request), { code: "R005_IN_PROGRESS" }));
        return Reflect.get(request, property);
      },
    });
    await assert.rejects(execute(host), OutcomeUnknownError);
    await Promise.all(overlaps);
    assert.equal(overlaps.length, 1);
    assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
    await execute(request);
    assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  }
  const { request } = await refundRequest();
  const broken = Object.defineProperty({ ...request }, "providers", {
    get() { throw new Error("handler setup failed"); },
  });
  await assert.rejects(execute(broken), /handler setup failed/);
  await assert.rejects(execute(request), OutcomeUnknownError);
  assert.equal((await execute(request)).status, "completed");
});

test("runtime verification sees fields that structured cloning would silently discard", async () => {
  const { request, synthetic } = await refundRequest();
  const inputWithHiddenField = Object.defineProperty({ ...request.input }, "extra", { value: true });
  await assert.rejects(execute({ ...request, input: inputWithHiddenField }), { code: "R004_INPUT" });
  const action = request.ir.steps.find(step => step.kind === "action");
  assert.ok(action);
  Object.defineProperty(action.input.fields, "order_id", { enumerable: false });
  await assert.rejects(execute(request), { code: "R001_IR_REJECTED" });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  assert.deepEqual(request.journal.snapshot(), []);
});

test("bounds constructed records even when nesting is spread across validation steps", async () => {
  for (const branch of [false, true]) {
    const { request, synthetic } = await refundRequest();
    const count = branch ? 24 : 65;
    let previous = "input";
    for (let i = 0; i < count; i++) {
      const bind = "value" + i;
      /** @type {import("../src/language/model.d.ts").Expression} */
      const left = { type: "Reference", path: [previous] };
      request.ir.steps.splice(i, 0, {
        kind: "validate", source: previous, bind,
        requirements: [{ type: "Literal", value: true }],
        value: { type: "RecordExpression", fields: branch ? { left, right: left } : { left } },
      });
      previous = bind;
    }
    await assert.rejects(execute(request), { code: "R102_RECORD_LIMIT" });
    assert.deepEqual(request.journal.snapshot(), []);
    assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  }
});
