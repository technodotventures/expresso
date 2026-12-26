import metadata from "../package.json" with { type: "json" };
import assert from "node:assert/strict";
import { runScript } from "./helpers.mjs";
import { link, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { onTestFinished, test } from "bun:test";

const cli = resolve("src/cli.mjs");

test("reports the package version", async () => {
  const result = await runScript([cli, "--version"]);
  assert.equal(result.stdout.trim(), metadata.version);
});

test("initializes and checks a workflow in a blank project", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-cli-test-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));

  const initialized = await runScript([cli, "init"], project);
  assert.match(initialized.stdout, /Initialized Expresso/);

  const workflow = await Bun.file(resolve(project, "expresso/refund.expresso")).text();
  assert.match(workflow, /workflow RefundCustomer/);

  const checked = await runScript([cli, "check", "expresso/refund.expresso"], project);
  assert.match(checked.stdout, /VERIFIED/);

  assert.match((await runScript([cli, "init"], project, 1)).stderr,
    /Refusing to overwrite existing Expresso files/);
});

test("initializes a named project and resolves its adjacent catalog", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-cli-target-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));

  const initialized = await runScript([cli, "init", "sample"], project);
  assert.match(initialized.stdout, /sample.*expresso.*refund\.expresso/s);

  const checked = await runScript([cli, "check", "sample/expresso/refund.expresso"], project);
  assert.match(checked.stdout, /VERIFIED/);
});

test("init prints a usable check command for special characters and leading dashes", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-cli-quoted-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const name = "-demo $HOME";
  const workflow = join(name, "expresso", "refund.expresso");
  const result = await runScript([cli, "init", "--", name], project);
  assert.ok(result.stdout.trimEnd().endsWith(`check -- ${Bun.$.escape(workflow)}`));
  const checked = await runScript([cli, "check", "--", workflow], project);
  assert.match(checked.stdout, /VERIFIED/);
});

test("rejects unknown and incomplete command options", async () => {
  assert.match((await runScript([cli, "init", "--force"], undefined, 1)).stderr,
    /Unknown option '--force'/);
  assert.match((await runScript([cli, "check", "examples/refund.expresso", "--catalog"], undefined, 1)).stderr,
    /Option '--catalog' requires a value/);
});

test("emits a machine-readable customer-resolution recovery trace", async () => {
  const result = await runScript([cli, "demo", "customer-resolution", "--json"]);
  const trace = JSON.parse(result.stdout);

  assert.equal(trace.scenario, "customer-resolution");
  assert.deepEqual(trace.interruption.providerDispatches, {
    refunds: 1,
    confirmations: 0,
    tickets: 0,
  });
  assert.equal(trace.interruption.journalOutcome, "unresolved");
  assert.deepEqual(
    trace.recovery.actions,
    [
      { operation: "payments.refund", status: "completed", recovered: true, dispatches: 1 },
      {
        operation: "messages.send_confirmation",
        status: "completed",
        recovered: false,
        dispatches: 1,
      },
      { operation: "support.close_ticket", status: "completed", recovered: false, dispatches: 1 },
    ],
  );
});

test("limits machine-readable demo output to customer-resolution", async () => {
  assert.match((await runScript([cli, "demo", "lost-response", "--json"], undefined, 1)).stderr,
    /--json.*customer-resolution/);
});

test("prints a human-readable customer-resolution demo by default", async () => {
  const result = await runScript([cli, "demo", "customer-resolution"]);

  assert.match(result.stdout, /Attempt 1: refund succeeded, response was lost\./);
  assert.match(result.stdout, /Attempt 2: refund reconciled/);
  assert.match(
    result.stdout,
    /Result: Refunded once\. Customer told\. Ticket closed\./,
  );
  assert.doesNotMatch(result.stdout, /\n\s*\{/);
});

test("documents JSON output only for the customer-resolution demo", async () => {
  const result = await runScript([cli, "--help"]);

  assert.match(result.stdout, /expresso demo lost-response/);
  assert.match(
    result.stdout,
    /expresso demo customer-resolution \[--json\]/,
  );
  assert.doesNotMatch(
    result.stdout,
    /demo <lost-response\|customer-resolution> \[--json\]/,
  );
});

test("init rolls back its own workflow on a catalog conflict", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-conflict-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const catalog = resolve(project, "expresso/providers.json");
  await Bun.write(catalog, "preserve me");
  await runScript([cli, "init"], project, 1);
  assert.equal(await Bun.file(catalog).text(), "preserve me");
  assert.equal(await Bun.file(resolve(project, "expresso/refund.expresso")).exists(), false);
});

test("compile writes raw IR, reports JSON diagnostics and protects inputs", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-compile-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  await runScript([cli, "init"], project);
  const file = "expresso/refund.expresso";
  const args = [cli, "compile", file, "--json", "--out"];
  const success = await runScript([...args, "workflow.json"], project);
  const compiled = JSON.parse(success.stdout);
  assert.equal(compiled.executable, true);
  assert.deepEqual(await Bun.file(resolve(project, "workflow.json")).json(), compiled.ir);
  for (const path of [file, "expresso/providers.json"]) {
    const result = await runScript([...args, path], project, 1);
    assert.match(JSON.parse(result.stdout).diagnostics[0].message, /overwrite input/);
  }
  const catalog = resolve(project, "expresso/providers.json");
  const data = await Bun.file(catalog).json();
  data.operations["payments.refund"].recovery = {
    mode: "unknown", evidence: { level: "unknown", source: "No evidence" },
  };
  await Bun.write(catalog, JSON.stringify(data));
  const source = await Bun.file(resolve(project, file)).text();
  await Bun.write(resolve(project, file), source.replace("recovery reconcile", "recovery unknown"));
  const blocked = await runScript([...args, "blocked.json"], project, 2);
  assert.equal(JSON.parse(blocked.stdout).diagnostics[0].code, "B206");
  await Bun.write(catalog, "{");
  const invalid = await runScript([cli, "check", file, "--json"], project, 1);
  assert.equal(JSON.parse(invalid.stdout).diagnostics[0].code, "C001");
});

test("malformed UTF-8 cannot silently change an action label or catalog", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-utf8-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  await runScript([cli, "init"], project);
  const file = resolve(project, "expresso/refund.expresso");
  const catalog = resolve(project, "expresso/providers.json");
  const source = await Bun.file(file).text();
  const args = [cli, "compile", file, "--json", "--out", "workflow.json"];
  for (const [path, marker] of new Map([[file, "issue-refund"], [catalog, "Local synthetic"]])) {
    const bytes = Buffer.from(await Bun.file(path).bytes());
    const index = bytes.indexOf(marker);
    assert.ok(index >= 0);
    bytes[index] = 0xff;
    await Bun.write(path, bytes);
    const result = await runScript(args, project, 1);
    const [error] = JSON.parse(result.stdout).diagnostics;
    assert.equal(error.code, path === file ? "CLI001" : "C001");
    assert.match(error.message, /UTF-8/);
    assert.equal(await Bun.file(resolve(project, "workflow.json")).exists(), false);
    if (path === file) {
      await Bun.write(file, source.replace("issue-refund", "返金-\uFFFD"));
      await runScript([cli, "check", file], project);
    }
  }
});

test("experiment protects suites, catalogs and fixture inputs from output collisions", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-experiment-output-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const suite = [{ id: "task", surface: "expresso", prompt: "test",
    catalog: "providers.json", attemptFiles: ["fixture.expresso"] }];
  await Bun.write(resolve(project, "suite.json"), JSON.stringify(suite));
  await Bun.write(resolve(project, "providers.json"), Bun.file("providers/catalog.json"));
  await Bun.write(resolve(project, "fixture.expresso"), "workflow Test {}");
  for (const file of ["suite.json", "providers.json", "fixture.expresso"]) {
    const result = await runScript([cli, "experiment", "suite.json", "--out", file], project, 1);
    assert.match(result.stderr, /overwrite input file/);
  }
  const collision = await runScript([cli, "experiment", "suite.json", "--out", "fixture.expresso",
    "--model-command", "unused-command"], project, 1);
  assert.match(collision.stderr, /overwrite input file/);
  assert.equal(await Bun.file(resolve(project, "fixture.expresso")).text(), "workflow Test {}");
  await runScript([cli, "experiment", "suite.json", "--out", "result.json"], project);
  assert.equal((await Bun.file(resolve(project, "result.json")).json()).totals.verified, 1);
});

test("requires decimal round counts before starting an experiment", async () => {
  for (const count of ["1e2", "0x10", "2.0", "0", "9007199254740992"]) {
    const result = await runScript([cli, "experiment", "experiments/tasks.json", "--max-rounds", count],
      undefined, 1);
    assert.match(result.stderr, /--max-rounds must be a positive/);
  }
});

test("replaces only the requested output file and preserves hard-linked inputs", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-save-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  await runScript([cli, "init"], project);
  const workflow = resolve(project, "expresso/refund.expresso");
  const output = resolve(project, "build/workflow.json");
  const previous = resolve(project, "previous.json");
  const args = [cli, "compile", workflow, "--out", output];
  await runScript(args, project);
  assert.equal((await Bun.file(output).json()).irVersion, "1");
  await link(output, previous);
  await Bun.write(previous, "previous");
  for (const suffix of ["/", "/.", "/nested/.."]) {
    const invalid = await runScript([cli, "compile", workflow, "--out", output + suffix], project, 1);
    assert.match(invalid.stderr, /Expected an output file/);
    assert.equal(await Bun.file(output).text(), "previous");
  }
  await runScript(args, project);
  assert.equal(await Bun.file(previous).text(), "previous");
  assert.equal((await Bun.file(output).json()).irVersion, "1");
  assert.deepEqual(await readdir(resolve(project, "build")), ["workflow.json"]);
  await rm(output);
  await link(workflow, output);
  const failure = await runScript(args, project, 1);
  assert.match(failure.stderr, /overwrite input/);
  assert.match(await Bun.file(workflow).text(), /^workflow RefundCustomer/);
});

test("treats --json after an option terminator as a filename on errors", async () => {
  const { stdout, stderr } = await runScript([cli, "check", "--", "--json"], undefined, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /ERROR:/);
});

test("requires file paths for workflows, explicit catalogs, experiment suites and fixtures", async () => {
  for (const args of [
    ["check", "examples/refund.expresso/"],
    ["compile", "examples/refund.expresso", "--catalog", "providers/catalog.json/."],
    ["experiment", "experiments/tasks.json/"],
  ]) {
    const result = await runScript([cli, ...args], undefined, 1);
    assert.match(result.stderr, /Expected an input file/);
  }
  const project = await mkdtemp(resolve(tmpdir(), "expresso-fixtures-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const suite = [{ id: "a", surface: "expresso", prompt: "test", catalog: resolve("providers/catalog.json"),
    attemptFiles: ["missing.expresso"] }];
  await Bun.write(resolve(project, "tasks.json"), JSON.stringify(suite));
  const collision = await runScript([cli, "experiment", "tasks.json", "--model-command", "unused-command",
    "--out", "missing.expresso"], project, 1);
  assert.match(collision.stderr, /overwrite input file/);
  assert.deepEqual(await readdir(project), ["tasks.json"]);
});
