import assert from "node:assert/strict";
import { test } from "bun:test";
import { execute, MemoryJournal, OutcomeUnknownError, RuntimeError } from "../src/index.mjs";
import { customerRequest, refundRequest } from "./runtime-fixtures.mjs";

/** @import { Entry } from "../src/runtime/journal.mjs" */

test("a faulty write cannot authorize the next observation or effect", async () => {
  const baseline = await execute((await customerRequest(false)).request);
  for (const mode of ["missing", "changed", "duplicate", "replaced", "reordered"]) {
    for (const [index, expected] of baseline.journal.entries()) {
      if (mode === "reordered" && index === 0) continue;
      const { request, synthetic } = await customerRequest(false);
      /** @type {Entry[]} */
      const saved = [];
      const journal = {
        snapshot: async () => structuredClone(saved),
        /** @param {Entry} event */
        append(event) {
          if (saved.length !== index) {
            saved.push(event);
            return;
          }
          if (mode === "missing") return;
          if (mode === "changed") event.operation = "wrong";
          if (mode === "duplicate") saved.push(event);
          saved.push(event);
          if (mode === "replaced") saved[0] = { ...event, structuralIdentity: "wrong/Flow/observe:a" };
          if (mode === "reordered") saved.reverse();
        },
      };
      let observations = 0;
      const proposal = request.providers["ai.propose_refund"];
      assert.ok(proposal);
      request.providers["ai.propose_refund"] = (...args) => {
        observations++;
        return proposal(...args);
      };
      await assert.rejects(execute({ ...request, journal }), error => expected.type === "ActionCompleted"
        ? error instanceof OutcomeUnknownError : error instanceof RuntimeError && error.code === "R003_JOURNAL");
      const dispatched = baseline.journal.slice(0, index).filter(entry => entry.type === "ActionDispatched");
      const counts = Object.values(synthetic.inspect().providerDispatches);
      assert.equal(observations, index === 0 ? 0 : 1);
      assert.deepEqual(counts, [0, 1, 2].map(i => Number(i < dispatched.length)), mode + " at " + index);
    }
  }
});

test("a missing completion recovers from the provider before allowing later actions", async () => {
  const { request, synthetic } = await customerRequest(false);
  const journal = {
    snapshot: () => request.journal.snapshot(),
    /** @param {Entry} event */
    append(event) {
      if (event.type !== "ActionCompleted") request.journal.append(event);
    },
  };
  await assert.rejects(execute({ ...request, journal }), OutcomeUnknownError);
  assert.equal(request.journal.snapshot().at(-1)?.type, "ActionOutcomeUnknown");
  const result = await execute(request);
  assert.equal(result.journal.find(e => e.type === "ActionCompleted")?.recovered, true);
  assert.deepEqual(synthetic.inspect().providerDispatches, { refunds: 1, confirmations: 1, tickets: 1 });
});

test("rejects malformed snapshots before filtering events by execution ID", async () => {
  const { request } = await refundRequest();
  let reads = 0;
  let writes = 0;
  const event = { type: "ObservationPlanned", get structuralIdentity() { reads++; return "other/F/observe:b"; } };
  const dynamic = Object.defineProperty([event], "0", { get() { reads++; return event; } });
  const revoked = Proxy.revocable([event], {});
  revoked.revoke();
  for (const data of [Array(3), [event], dynamic, revoked.proxy]) {
    assert.throws(() => new MemoryJournal(data), { code: "R003_JOURNAL" });
    const journal = { snapshot: () => data, append() { writes++; } };
    await assert.rejects(execute({ ...request, journal }), { code: "R003_JOURNAL" });
  }
  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("individually valid receipts stay replayable when their combined expansion is large", async () => {
  for (const external of [false, true]) {
    const { request } = await customerRequest(false);
    /** @type {object} */
    let receipt = { id: "ok" };
    for (let i = 0; i < 17; i++) receipt = { left: receipt, right: receipt };
    for (const op of ["payments.refund", "messages.send_confirmation", "support.close_ticket"]) {
      request.providers[op] = () => receipt;
    }
    const journal = external ? {
      snapshot: () => request.journal.snapshot(),
      append: request.journal.append.bind(request.journal),
    } : request.journal;
    const result = await execute({ ...request, journal });
    const restored = new MemoryJournal(result.journal);
    for (const store of [journal, restored]) {
      assert.equal((await execute({ ...request, journal: store, providers: {} })).status, "completed");
    }
  }
});

test("an unexpected concurrent journal append stops the active execution", async () => {
  const { request, synthetic } = await refundRequest();
  const propose = request.providers["ai.propose_refund"];
  assert.ok(propose);
  request.providers["ai.propose_refund"] = (...args) => {
    const plan = request.journal.snapshot()[0];
    assert.ok(plan);
    request.journal.append(plan);
    return propose(...args);
  };
  await assert.rejects(execute(request), { code: "R003_JOURNAL" });
  assert.equal(synthetic.inspect().providerDispatches.refunds, 0);
});
