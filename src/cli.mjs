#!/usr/bin/env bun

import { constants, copyFile, mkdir, stat, unlink } from "node:fs/promises";
import { relative, resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };
import { checkCommand, emitResult, options, readWorkflow, reportError, singleFile } from "./cli/check.mjs";
import { demoCommand } from "./cli/demo.mjs";
import { formatDiagnostic } from "./core/diagnostics.mjs";
import { compile } from "./compiler/compile.mjs";
import { commandAdapter, fixtureAdapter } from "./harness/adapters.mjs";
import { loadTasks, runExperiment } from "./harness/run.mjs";

const root = resolve(import.meta.dir, "..");
const bundled = resolve(root, "providers/catalog.json");
const [, , command, ...args] = Bun.argv;

try {
  switch (command) {
    case "init":
      await initCommand();
      break;
    case "check":
      await checkCommand(args, bundled);
      break;
    case "compile":
      await compileCommand();
      break;
    case "demo":
      await demoCommand(args, bundled);
      break;
    case "experiment":
      await experimentCommand();
      break;
    case "version":
    case "--version":
    case "-v":
      if (args.length) throw new Error("version does not accept arguments.");
      console.log(metadata.version);
      break;
    case "help":
    case "--help":
    case "-h":
    case undefined:
      console.log(`Expresso language compiler and runtime CLI

Usage:
  expresso init [directory]
  expresso check <file> [--catalog <file>] [--json]
  expresso compile <file> [--catalog <file>] [--out <file>] [--json]
  expresso demo lost-response
  expresso demo customer-resolution [--json]
  expresso experiment <tasks.json> [--model-command <executable>] [--max-rounds <n>] [--out <file>]
  expresso --version`);
      break;
    default:
      throw new Error(`Unknown command '${command}'. Run 'expresso help'.`);
  }
} catch (error) {
  reportError(error, (command === "check" || command === "compile") && args.includes("--json"));
}

async function initCommand() {
  const { positional } = options(args);
  if (positional.length > 1) throw new Error("init accepts at most one target directory.");
  const directory = resolve(positional[0] ?? ".", "expresso");
  const workflow = resolve(directory, "refund.expresso");
  const catalog = resolve(directory, "providers.json");
  await mkdir(directory, { recursive: true });
  let created = false;
  try {
    await copyFile(resolve(root, "examples/refund.expresso"), workflow, constants.COPYFILE_EXCL);
    created = true;
    await copyFile(bundled, catalog, constants.COPYFILE_EXCL);
  } catch (error) {
    if (created) await unlink(workflow);
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing Expresso files in ${directory}.`, { cause: error });
    }
    throw error;
  }
  console.log(`Initialized Expresso in ${directory}\n`);
  console.log(`  bunx ${metadata.name} check ${JSON.stringify(relative(process.cwd(), workflow))}`);
}

async function compileCommand() {
  const { positional, json, catalog: requested, out } = options(args, ["catalog", "json", "out"]);
  const file = singleFile(positional, "compile");
  const { source, catalog, path, parsed } = await readWorkflow(file, requested, bundled);
  if (!parsed.ast) {
    emitResult(parsed, file, json);
    return;
  }
  const result = compile(parsed.ast, catalog, { source });
  if (!result.ir) {
    emitResult(result, file, json);
    return;
  }
  if (out) await save(out, result.ir, [file, path]);
  if (json) {
    emitResult(result, file, true);
    return;
  }
  if (out) console.log(`Wrote ${resolve(out)}`);
  else console.log(JSON.stringify(result.ir, null, 2));
  for (const issue of result.diagnostics) console.error(formatDiagnostic(issue, file));
  process.exitCode = result.executable ? 0 : 2;
}

async function experimentCommand() {
  const flags = options(args, ["model-command", "max-rounds", "out"]);
  const file = singleFile(flags.positional, "experiment");
  const suite = await loadTasks(file);
  const modelCommand = flags["model-command"];
  const result = await runExperiment({
    ...suite,
    adapter: modelCommand ? commandAdapter(modelCommand) : fixtureAdapter(suite.tasksDirectory),
    maxRounds: flags["max-rounds"] === undefined ? undefined : Number(flags["max-rounds"]),
  });
  if (flags.out) {
    await save(flags.out, result, [file]);
    console.log(`Wrote ${resolve(flags.out)}`);
  } else console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.totals.verified === result.totals.tasks ? 0 : 1;
}

/** @param {string} output @param {object} value @param {string[]} inputs */
async function save(output, value, inputs) {
  const target = await stat(output).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (target) {
    for (const path of inputs) {
      const source = await stat(path);
      if (target.dev === source.dev && target.ino === source.ino) {
        throw new Error(`Refusing to overwrite input file '${path}'.`);
      }
    }
  }
  await Bun.write(output, JSON.stringify(value, null, 2) + "\n");
}
