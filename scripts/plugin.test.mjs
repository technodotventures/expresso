import metadata from "../package.json" with { type: "json" };
import assert from "node:assert/strict";
import { runScript } from "../test/helpers.mjs";
import { copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { onTestFinished, test } from "bun:test";

const pluginRoot = resolve("plugins/expresso-agent-authoring");
const checker = resolve(
  pluginRoot,
  "skills/build-expresso-agent/scripts/expresso.mjs",
);

test("plugin metadata and generated compiler version stay aligned", async () => {
  const plugin = await Bun.file(resolve(pluginRoot, ".codex-plugin/plugin.json")).json();
  const generated = await Bun.file(resolve(pluginRoot,
    "skills/build-expresso-agent/scripts/generated/manifest.json")).json();
  const marketplace = await Bun.file(".agents/plugins/marketplace.json").json();
  const claudePlugin = await Bun.file(resolve(pluginRoot, ".claude-plugin/plugin.json")).json();
  const claudeMarketplace = await Bun.file(".claude-plugin/marketplace.json").json();

  assert.equal(plugin.name, "expresso");
  assert.equal(plugin.version, metadata.version);
  assert.equal(plugin.homepage, "https://expresso.build");
  assert.equal(plugin.author.url, "https://www.techno.ventures");
  assert.ok(plugin.interface.displayName.length <= 30);
  assert.ok(plugin.interface.shortDescription.length <= 30);
  assert.ok(
    plugin.interface.defaultPrompt.every(/** @param {string} prompt */ (prompt) => prompt.length <= 128),
  );
  assert.equal(generated.compilerPackage, "@technodotventures/expresso");
  assert.equal(generated.compilerVersion, plugin.version);
  assert.equal(marketplace.name, "expresso");
  assert.equal(marketplace.plugins[0].name, plugin.name);
  assert.equal(
    marketplace.plugins[0].source.path,
    "./plugins/expresso-agent-authoring",
  );
  assert.equal(claudePlugin.name, plugin.name);
  assert.equal(claudePlugin.version, plugin.version);
  assert.equal(claudePlugin.homepage, plugin.homepage);
  assert.equal(claudePlugin.author.url, plugin.author.url);
  assert.equal(claudePlugin.skills, "./skills/");
  assert.equal(claudeMarketplace.name, "expresso");
  assert.equal(claudeMarketplace.owner.url, plugin.author.url);
  assert.equal(claudeMarketplace.plugins[0].name, claudePlugin.name);
  assert.equal(
    claudeMarketplace.plugins[0].source,
    "./plugins/expresso-agent-authoring",
  );
});

test("bundled checker works from an unrelated project", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-plugin-test-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  await copyFile(resolve("examples/refund.expresso"), resolve(project, "agent.expresso"));

  const standalone = resolve(project, "standalone.mjs");
  await copyFile(checker, standalone);
  const checked = await runScript([standalone, "check", "agent.expresso"], project);
  assert.match(checked.stdout, /VERIFIED/);
});

test("Claude marketplace plugin remains self-contained after caching", async () => {
  const cache = await mkdtemp(resolve(tmpdir(), "expresso-claude-plugin-"));
  const cachedPlugin = resolve(cache, "expresso");
  const project = resolve(cache, "project");
  onTestFinished(() => rm(cache, { recursive: true, force: true }));

  await cp(pluginRoot, cachedPlugin, { recursive: true });
  await cp(resolve("examples"), project, { recursive: true });

  const cachedManifest = await Bun.file(resolve(cachedPlugin, ".claude-plugin/plugin.json")).json();
  assert.equal(cachedManifest.name, "expresso");

  const cachedChecker = resolve(
    cachedPlugin,
    "skills/build-expresso-agent/scripts/expresso.mjs",
  );
  const checked = await runScript([cachedChecker, "check", "refund.expresso"], project);
  assert.match(checked.stdout, /VERIFIED/);
});

test("bundled checker returns repair diagnostics for unsafe source", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-plugin-invalid-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  await copyFile(
    resolve("experiments/fixtures/refund.invalid.expresso"),
    resolve(project, "unsafe.expresso"),
  );

  const { stdout } = await runScript([checker, "check", "unsafe.expresso", "--json"], project, 1);
  const result = JSON.parse(stdout);
  const codes = new Set();
  for (const item of result.diagnostics) codes.add(item.code);
  assert.ok(codes.has("E202") && codes.has("E203"));
});

test("CLI and bundled checker honor the same catalog precedence and options", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-checkers-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const cli = resolve("src/cli.mjs");
  await runScript([cli, "init", "local"], project);
  await Bun.write(resolve(project, "local/expresso/providers.json"), "null");
  const args = ["check", "local/expresso/refund.expresso", "--json"];
  for (const entry of [cli, checker]) {
    const failure = await runScript([entry, ...args], project, 1);
    assert.equal(JSON.parse(failure.stdout).diagnostics[0].code, "C001");
    const explicit = await runScript([entry, ...args, "--catalog", resolve("providers/catalog.json")], project);
    assert.equal(JSON.parse(explicit.stdout).executable, true);
    for (const invalid of ["--catalog", "--json", "--typo"]) {
      const result = await runScript([entry, ...args, invalid], project, 1);
      assert.equal(JSON.parse(result.stdout).diagnostics[0].code, "CLI001");
    }
  }
});

test("both checkers accept the documented workflows using their bundled catalogs", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "expresso-docs-"));
  onTestFinished(() => rm(project, { recursive: true, force: true }));
  const file = resolve(project, "example.expresso");
  for (const document of [
    "README.md",
    resolve(pluginRoot, "skills/build-expresso-agent/references/language-kernel.md"),
  ]) {
    const markdown = await Bun.file(document).text();
    const examples = [...markdown.matchAll(/^```expresso\r?\n(workflow [\s\S]*?)^```/gm)];
    assert.ok(examples.length, document);
    for (const [, source] of examples) {
      assert.ok(source);
      await Bun.write(file, source);
      const args = ["check", file, "--json"];
      const cli = await runScript([resolve("src/cli.mjs"), ...args], project);
      const plugin = await runScript([checker, ...args], project);
      assert.equal(JSON.parse(cli.stdout).executable, true);
      assert.deepEqual(JSON.parse(plugin.stdout), JSON.parse(cli.stdout));
    }
  }
});
