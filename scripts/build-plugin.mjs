import { resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };

const root = resolve(import.meta.dir, "..");
const scripts = resolve(root, "plugins/expresso-agent-authoring/skills/build-expresso-agent/scripts");
const checkOnly = Bun.argv.includes("--check");
const bundle = await Bun.build({
  root,
  entrypoints: [resolve(root, "scripts/plugin-entry.mjs")],
  target: "bun",
  minify: { whitespace: true, identifiers: true },
});
if (!bundle.success) throw new AggregateError(bundle.logs, "Could not bundle the authoring checker.");

const [output] = bundle.outputs;
if (!output || bundle.outputs.length !== 1) throw new Error("Expected exactly one standalone checker.");
const checker = await output.text();
const manifest = {
  compilerPackage: metadata.name,
  compilerVersion: metadata.version,
  files: { "expresso.mjs": Bun.SHA256.hash(checker, "hex") },
};
const files = new Map([
  ["expresso.mjs", checker],
  ["generated/manifest.json", JSON.stringify(manifest, null, 2) + "\n"],
]);

const stale = [];
for (const [name, expected] of files) {
  const path = resolve(scripts, name);
  if (checkOnly) {
    const current = Bun.file(path);
    if (!await current.exists() || await current.text() !== expected) stale.push(name);
  } else {
    await Bun.write(path, expected);
  }
}
for await (const name of new Bun.Glob("generated/**/*").scan({ cwd: scripts, onlyFiles: true, dot: true })) {
  if (!files.has(name.replaceAll("\\", "/"))) stale.push(name);
}
if (stale.length) throw new Error(`Stale plugin files:\n${stale.join("\n")}`);
console.log(`${checkOnly ? "Verified" : "Built"} checker for ${metadata.name}@${metadata.version}.`);
