import { resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };

const root = resolve(import.meta.dir, "..");
const scripts = resolve(root, "plugins/expresso-agent-authoring/skills/build-expresso-agent/scripts");
const checkOnly = Bun.argv.includes("--check");
const bundle = await Bun.build({
  root,
  entrypoints: [resolve(root, "scripts/plugin-entry.mjs")],
  target: "bun",
});
if (!bundle.success) throw new AggregateError(bundle.logs, "Could not bundle the authoring checker.");

const files = new Map([
  ["expresso.mjs", await bundle.outputs[0].text()],
  ["generated/providers/catalog.json", await Bun.file(resolve(root, "providers/catalog.json")).text()],
]);
const manifest = {
  compilerPackage: metadata.name,
  compilerVersion: metadata.version,
  files: Object.fromEntries(files.entries().map(([path, text]) => [path, Bun.SHA256.hash(text, "hex")])),
};
files.set("generated/manifest.json", JSON.stringify(manifest, null, 2) + "\n");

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
