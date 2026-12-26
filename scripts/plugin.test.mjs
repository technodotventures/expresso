import metadata from "../package.json" with { type: "json" };
import assert from "node:assert/strict";
import { runScript } from "../test/helpers.mjs";
import { copyFile, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { onTestFinished, test } from "bun:test";

const pluginRoot = resolve("plugins/expresso-agent-authoring");
const checker = resolve(
  pluginRoot,
  "skills/build-expresso-agent/scripts/expresso.mjs",
);

test("plugin metadata and generated compiler version stay aligned", async () => {
  const plugin = JSON.parse(
    await readFile(resolve(pluginRoot, ".codex-plugin/plugin.json"), "utf8"),
  );
  const generated = JSON.parse(
    await readFile(
      resolve(
        pluginRoot,
        "skills/build-expresso-agent/scripts/generated/manifest.json",
      ),
      "utf8",
    ),
  );
  const marketplace = JSON.parse(
    await readFile(resolve(".agents/plugins/marketplace.json"), "utf8"),
  );
  const claudePlugin = JSON.parse(
    await readFile(resolve(pluginRoot, ".claude-plugin/plugin.json"), "utf8"),
  );
  const claudeMarketplace = JSON.parse(
    await readFile(resolve(".claude-plugin/marketplace.json"), "utf8"),
  );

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

  const checked = await runScript([checker, "check", "agent.expresso"], project);
  assert.match(checked.stdout, /VERIFIED/);
});

test("Claude marketplace plugin remains self-contained after caching", async () => {
  const cache = await mkdtemp(resolve(tmpdir(), "expresso-claude-plugin-"));
  const cachedPlugin = resolve(cache, "expresso");
  const project = resolve(cache, "project");
  onTestFinished(() => rm(cache, { recursive: true, force: true }));

  await cp(pluginRoot, cachedPlugin, { recursive: true });
  await cp(resolve("examples"), project, { recursive: true });

  const cachedManifest = JSON.parse(
    await readFile(resolve(cachedPlugin, ".claude-plugin/plugin.json"), "utf8"),
  );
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
