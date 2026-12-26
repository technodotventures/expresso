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
