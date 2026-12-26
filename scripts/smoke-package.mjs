import assert from "node:assert/strict";
import { constants, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { $ } from "bun";
import input from "../examples/refund.input.json" with { type: "json" };
import metadata from "../package.json" with { type: "json" };

const project = await mkdtemp(resolve(tmpdir(), "expresso-package-"));
const tarball = resolve(project, "expresso.tgz");
const installed = resolve(project, "node_modules", metadata.name);
const bun = process.execPath;

try {
  await $`${bun} pm pack --filename ${tarball} --ignore-scripts`.quiet();
  await Bun.write(resolve(project, "package.json"), '{"private":true}');
  await $`${bun} add --ignore-scripts ./expresso.tgz`.cwd(project).quiet();

  const pkg = await Bun.file(resolve(installed, "package.json")).json();
  assert.equal(pkg.name, metadata.name);
  assert.equal(pkg.version, metadata.version);
  assert.equal(pkg.bin.expresso, "src/cli.mjs");
  for (const path of [
    pkg.bin.expresso, "providers/catalog.json", "README.md", "LICENSE",
    "SECURITY.md", "SUPPORT.md", "docs/spec/language.md",
  ]) {
    assert.ok(await Bun.file(resolve(installed, path)).exists(), path);
  }
  const files = await new Bun.Archive(Bun.file(tarball)).files();
  for await (const path of new Bun.Glob("test/**/*.mjs").scan()) {
    assert.ok(files.has(`package/${path.replaceAll("\\", "/")}`), path);
  }
  for (const path of files.keys()) {
    assert.ok(path === "package/package.json" || metadata.files.some(entry =>
      entry.endsWith("/") ? path.startsWith(`package/${entry}`) : path === `package/${entry}`), path);
    assert.doesNotMatch(path, /\/(?:\.|node_modules\/)/);
  }

  await $`${bun} run expresso init`.cwd(project).quiet();
  const checked = await $`${bun} run expresso check expresso/refund.expresso`.cwd(project).text();
  assert.match(checked, /VERIFIED/);
  await $`${bun} run expresso compile expresso/refund.expresso --out refund.ir.json`.cwd(project).quiet();
  const ir = await Bun.file(resolve(project, "refund.ir.json")).json();
  assert.equal(ir.irVersion, "1");
  const catalog = await Bun.file(resolve(project, "expresso/providers.json")).json();
  assert.equal(catalog.catalogVersion, "1");

  const tests = await $`${bun} test ./test`.cwd(installed).quiet();
  assert.match(Bun.stripANSI(tests.stderr.toString()), /[1-9]\d* pass/);

  const probe = `
    import assert from "node:assert/strict";
    import { execute, MemoryJournal, OutcomeUnknownError, parse, verifyIR } from "${pkg.name}";
    import { runExperiment } from "${pkg.name}/harness";
    import { createSyntheticProviders } from "${pkg.name}/synthetic-providers";
    import catalog from "${pkg.name}/provider-catalog" with {type: "json"};
    const ir = await Bun.file("refund.ir.json").json();
    assert.equal(typeof runExperiment, "function");
    assert.ok(parse(await Bun.file("expresso/refund.expresso").text()).ast);
    assert.ok(verifyIR(ir, catalog).executable);
    const synthetic = createSyntheticProviders({ failAfterRefundOnce: true });
    const request = {
      ir, catalog, input: ${JSON.stringify(input)}, providers: synthetic.providers,
      runtimeGrants: ["ai.propose_refund", "payments.refund", "payments.lookup_refund"],
      executionId: "installed", journal: new MemoryJournal(),
    };
    await assert.rejects(execute(request), OutcomeUnknownError);
    const journal = new MemoryJournal(JSON.parse(JSON.stringify(request.journal.snapshot())));
    const resumed = await execute({ ...request, journal });
    assert.equal(resumed.journal.at(-1).recovered, true);
    const replay = await execute({ ...request, journal, providers: {} });
    assert.deepEqual(replay.journal, resumed.journal);
    assert.equal(synthetic.inspect().providerDispatches.refunds, 1);
    assert.equal(Object.keys(synthetic.inspect().refunds).length, 1);
  `;
  await $`${bun} -e ${probe}`.cwd(project).quiet();
  const releaseTarball = Bun.env.EXPRESSO_RELEASE_TARBALL;
  if (releaseTarball) await copyFile(tarball, releaseTarball, constants.COPYFILE_EXCL);
  console.log(`Package smoke test passed for ${pkg.name}@${pkg.version}.`);
} finally {
  await rm(project, { recursive: true, force: true });
}
