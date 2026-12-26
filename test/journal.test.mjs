import assert from "node:assert/strict";
import { test } from "bun:test";
import { compile, execute, MemoryJournal, OutcomeUnknownError, parse, RuntimeError } from "../src/index.mjs";
import { createSyntheticProviders } from "../src/runtime/synthetic-providers.mjs";
import { fixture, input, operation } from "./helpers.mjs";
import { customerRequest, pendingRefund, refundRequest } from "./runtime-fixtures.mjs";

test("freezes provider identity at Planned and rejects drift", async () => {
  const { request, synthetic } = await pendingRefund();
  const entries = request.journal.snapshot();
  const plan = entries.find(entry => entry.type === "ActionPlanned");
  assert.ok(plan);
  plan.providerIdentity = "different-case";
  await assert.rejects(execute({ ...request, journal: new MemoryJournal(entries) }),
    error => error instanceof RuntimeError && error.code === "R200_IDENTITY_DRIFT");
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  const orphaned = request.journal.snapshot().slice(1);
  await assert.rejects(execute({ ...request, journal: new MemoryJournal(orphaned) }), { code: "R003_JOURNAL" });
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  fail = "ActionDispatched";
  await assert.rejects(attempt(), /storage offline/);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  assert.equal(storage.snapshot().at(-1)?.type, "ActionPlanned");
  fail = "ActionCompleted";
  await assert.rejects(attempt(), OutcomeUnknownError);
  await assert.rejects(attempt(), error => error instanceof OutcomeUnknownError
    && error.cause instanceof Error && error.cause.message === "storage offline");
  assert.equal(storage.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  fail = "";
  const result = await attempt();
  assert.equal(observations, 1);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 2);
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
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});

test("keeps both errors if the provider fails and the journal cannot record its failure", async () => {
  const { request, synthetic } = await refundRequest();
  const providerError = new Error("refund rejected");
  const writeError = new Error("journal unavailable");
  const journal = {
    snapshot: () => request.journal.snapshot(),
    /** @param {import("../src/runtime/journal.mjs").Entry} event */
    append(event) {
      if (event.type === "ActionFailed") throw writeError;
      request.journal.append(event);
    },
  };
  const providers = { ...request.providers, "payments.refund": () => { throw providerError; } };
  await assert.rejects(execute({ ...request, journal, providers }), error =>
    error instanceof RuntimeError && error.code === "R003_JOURNAL" && error.cause instanceof AggregateError
    && error.cause.errors[0] === providerError && error.cause.errors[1] === writeError);
  assert.equal(request.journal.snapshot().at(-1)?.type, "ActionDispatched");
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
  await assert.rejects(execute(request), OutcomeUnknownError);
  assert.equal((await execute(request)).journal.at(-1)?.recovered, true);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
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
    assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
  }
});

test("continues above the highest sequence when restoring grouped execution histories", async () => {
  const { request, synthetic } = await pendingRefund();
  const entries = request.journal.snapshot();
  const other = entries.map(entry => ({ ...entry, structuralIdentity: "other/" + entry.structuralIdentity }));
  for (const entry of entries) entry.sequence = (entry.sequence ?? 0) + 100;
  const journal = new MemoryJournal([...entries, ...other]);
  const resumed = await execute({ ...request, journal });
  assert.equal(resumed.journal.at(-1)?.sequence, 106);
  await execute({ ...request, journal, providers: {} });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});

test("storage callbacks cannot rewrite the observed result or the planned provider request", async () => {
  const { request, synthetic } = await customerRequest(false);
  const journal = {
    snapshot: () => request.journal.snapshot(),
    /** @param {import("../src/runtime/journal.mjs").Entry} event */
    append(event) {
      request.journal.append(event);
      if (event.input) event.input.amount = 50000;
      if (event.output && typeof event.output === "object") Object.assign(event.output, { amount: 100 });
    },
  };
  const result = await execute({ ...request, journal });
  assert.equal(Object.values(synthetic.inspect().refunds)[0]?.amount, 48);
  const replay = await execute({ ...request, providers: {} });
  assert.deepEqual(result.values, replay.values);
  assert.deepEqual(result.journal, replay.journal);
});

test("rejects changed input, future steps and provider contracts before resuming a pending refund", async () => {
  const { request, synthetic } = await customerRequest();
  await assert.rejects(execute(request), OutcomeUnknownError);
  const saved = request.journal.snapshot();
  const changed = structuredClone(request.ir);
  changed.steps.pop();
  const catalog = structuredClone(request.catalog);
  const identity = operation(catalog, "support.close_ticket").providerIdentity;
  assert.ok(identity);
  identity.transmittedAs = "anotherKey";
  const providers = { ...request.providers, "payments.lookup_refund": () => assert.fail("unexpected lookup") };
  for (const change of [
    { input: { ...request.input, remaining_paid: request.input.remaining_paid + 1 } },
    { ir: changed }, { catalog },
    { journal: new MemoryJournal(saved.map(({ executionHash: _hash, ...entry }) => entry)) },
  ]) {
    await assert.rejects(execute({ ...request, providers, ...change }), { code: "R006_EXECUTION_DRIFT" });
  }
  assert.deepEqual(request.journal.snapshot(), saved);
  assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 0, tickets: 0 });
  await execute(request);
  await assert.rejects(execute({ ...request, input: {
    ...request.input, remaining_paid: request.input.remaining_paid + 1,
  } }), { code: "R006_EXECUTION_DRIFT" });
});

test("a completed workflow cannot gain more effects when replayed with the same ID", async () => {
  const { request, synthetic } = await customerRequest(false);
  const shorter = structuredClone(request.ir);
  shorter.steps.splice(-2);
  await execute({ ...request, ir: shorter });
  await assert.rejects(execute(request), { code: "R006_EXECUTION_DRIFT" });
  assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 0, tickets: 0 });
});

test("source layout, record key order and unrelated catalog changes do not invalidate a replay", async () => {
  const { request, synthetic } = await pendingRefund();
  const source = "\n# moved lines\n" + await fixture("examples/refund.expresso");
  const { ast } = parse(source);
  assert.ok(ast);
  delete request.catalog.operations["support.close_ticket"];
  const { ir } = compile(ast, request.catalog, { source });
  assert.ok(ir);
  const reordered = Object.fromEntries(Object.entries(request.input).toReversed());
  const journal = new MemoryJournal(JSON.parse(JSON.stringify(request.journal.snapshot())));
  const result = await execute({ ...request, journal, input: reordered, ir });
  assert.equal(result.journal.at(-1)?.recovered, true);
  assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
});
