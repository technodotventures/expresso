import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { compileExample, operation } from "./helpers.mjs";
import { test, onTestFinished } from "bun:test";
import { fixtureAdapter } from "../src/harness/adapters.mjs";
import { loadTasks, runExperiment } from "../src/harness/run.mjs";

test("captures diagnostics and repair rounds in the generate-check-repair loop", async () => {
  const loaded = await loadTasks("experiments/tasks.json");
  const result = await runExperiment({
    ...loaded,
    adapter: fixtureAdapter(loaded.tasksDirectory),
    maxRounds: 3,
  });
  assert.equal(result.totals.tasks, 1);
  assert.equal(result.totals.verified, 1);
  assert.equal(result.totals.meanRepairRounds, 1);
  assert.deepEqual(
    result.results[0]?.rounds[0]?.diagnosticCodes,
    ["E202", "E203", "E205", "E106"],
  );
});

test("stops on an unknown contract and isolates the trusted catalog from adapters", async () => {
  const { source, catalog } = await compileExample();
  const directory = await mkdtemp(resolve(tmpdir(), "expresso-experiment-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  operation(catalog, "payments.refund").recovery = {
    mode: "unknown", evidence: { level: "unknown", source: "No contract." },
  };
  await Bun.write(resolve(directory, "providers.json"), JSON.stringify(catalog));
  const result = await runExperiment({
    tasksDirectory: directory,
    tasks: [{ id: "unknown", surface: "expresso", prompt: "Refund", catalog: "providers.json" }],
    adapter: {
      name: "fixture",
      generate(request) {
        operation(request.catalog, "payments.refund").recovery.mode = "manual";
        return source.replace("recovery reconcile", "recovery unknown");
      },
    },
  });
  assert.equal(result.results[0]?.status, "blocked");
  assert.equal(result.results[0]?.rounds.length, 1);
  assert.equal(result.totals.diagnosticFrequency.B206, 1);
});

test("rejects invalid rounds, duplicate tasks and missing fixture inputs", async () => {
  const loaded = await loadTasks("experiments/tasks.json");
  const adapter = fixtureAdapter(loaded.tasksDirectory);
  for (const maxRounds of [0, 0.5, Infinity]) {
    await assert.rejects(runExperiment({ ...loaded, adapter, maxRounds }), /positive integer/);
  }
  await assert.rejects(runExperiment({ ...loaded, adapter, tasks: [...loaded.tasks, ...loaded.tasks] }),
    /Duplicate task/);
  assert.ok(loaded.tasks[0]);
  loaded.tasks[0].attemptFiles = ["fixture.expresso", " "];
  await assert.rejects(runExperiment({ ...loaded, adapter }), /attemptFiles/);
  delete loaded.tasks[0].attemptFiles;
  await assert.rejects(runExperiment({ ...loaded, adapter }), /attemptFiles/);
});

test("stops on missing provider evidence even if an adapter guesses a stronger mode", async () => {
  const { source, catalog } = await compileExample();
  const directory = await mkdtemp(resolve(tmpdir(), "expresso-blocked-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  operation(catalog, "payments.refund").recovery = {
    mode: "unknown", evidence: { level: "unknown", source: "No evidence" },
  };
  Object.assign(operation(catalog, "ai.propose_refund"), {
    capability: { credentials: "omit-this" }, providerIdentity: { field: "omit-this" },
  });
  await Bun.write(resolve(directory, "providers.json"), JSON.stringify(catalog));
  const report = await runExperiment({
    tasksDirectory: directory,
    tasks: [{ id: "unknown", surface: "expresso", prompt: "Refund", catalog: "providers.json" }],
    adapter: {
      name: "fixture",
      generate(request) {
        assert.doesNotMatch(JSON.stringify(request.catalog), /omit-this/);
        return source;
      },
    },
  });
  assert.equal(report.results[0]?.status, "blocked");
  assert.equal(report.results[0]?.rounds.length, 1);
  assert.deepEqual(report.results[0]?.rounds[0]?.diagnosticCodes, ["E205", "B206"]);
});

test("allows repair when the authoritative catalog supplies a known mode", async () => {
  const { source } = await compileExample();
  const loaded = await loadTasks("experiments/tasks.json");
  const report = await runExperiment({
    ...loaded,
    adapter: {
      name: "fixture",
      generate({ attempt }) {
        return attempt === 1 ? source.replace("recovery reconcile", "recovery unknown") : source;
      },
    },
  });
  assert.equal(report.results[0]?.status, "verified");
  assert.deepEqual(report.results[0]?.rounds[0]?.diagnosticCodes, ["E205"]);
});

test("validates the entire suite before requesting any generation", async () => {
  const suite = await loadTasks("experiments/tasks.json");
  const [first] = suite.tasks;
  assert.ok(first);
  suite.tasks.push({ ...first, id: "bad", catalog: "missing.json" });
  let calls = 0;
  const adapter = { name: "fixture", generate() { calls++; return "workflow Test {}"; } };
  await assert.rejects(runExperiment({ ...suite, adapter }), { code: "ENOENT" });
  assert.equal(calls, 0);
});

test("uses one catalog snapshot throughout a run and keeps unrelated task data private", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "expresso-snapshot-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { source, catalog } = await compileExample();
  const file = resolve(directory, "catalog.json");
  await Bun.write(file, JSON.stringify(catalog));
  const tasks = ["one", "two"].map(id => ({
    id, surface: "expresso", prompt: "Refund", catalog: "catalog.json", privateNote: "omit",
  }));
  const result = await runExperiment({
    tasks, tasksDirectory: directory,
    adapter: {
      name: "offline",
      async generate({ task }) {
        assert.equal(Object.hasOwn(task, "privateNote"), false);
        if (task.id === "one") {
          tasks.pop();
          await Bun.write(file, "null");
        }
        return source;
      },
    },
  });
  assert.deepEqual(result.results.map(item => item.taskId), ["one", "two"]);
  assert.equal(result.totals.verified, 2);
});

test("refuses adapter metadata that cannot be preserved in a JSON experiment report", async () => {
  const suite = await loadTasks("experiments/tasks.json");
  const cycle = {};
  Object.assign(cycle, { cycle });
  for (const metadata of [1n, { nested: NaN }, cycle, new Map()]) {
    const adapter = { name: "offline", generate: () => ({ source: "workflow Example {}", metadata }) };
    await assert.rejects(runExperiment({ ...suite, adapter }), /metadata must contain only JSON/);
  }
});

test("checks synchronous adapter data before reading source or promise accessors", async () => {
  const suite = await loadTasks("experiments/tasks.json");
  for (const key of ["then", "source", "metadata"]) {
    const reply = Object.defineProperty({ source: "workflow Example {}" }, key, {
      get() { return assert.fail("read dynamic " + key); },
    });
    const adapter = { name: "offline", generate: () => reply };
    await assert.rejects(runExperiment({ ...suite, adapter }), /only JSON data/);
  }
});

test("preflight rejects dynamic task fields before reading prompts or starting an adapter", async () => {
  const suite = await loadTasks("experiments/tasks.json");
  const first = suite.tasks[0];
  assert.ok(first);
  Object.defineProperty(first, "prompt", { get: () => assert.fail("read dynamic prompt") });
  const adapter = { name: "offline", generate: () => assert.fail("unexpected generation") };
  await assert.rejects(runExperiment({ ...suite, adapter }), /plain JSON/);
});
