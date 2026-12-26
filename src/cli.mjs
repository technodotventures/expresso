#!/usr/bin/env bun

import { constants, copyFile, mkdir, stat, unlink } from "node:fs/promises";
import { relative, resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };
import { catalogPath, checkCommand, emitResult, options, readWorkflow, reportError, singleFile } from "./cli/check.mjs";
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
      await checkCommand(args);
      break;
    case "compile":
      await compileCommand();
      break;
    case "demo":
      await demoCommand(args);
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
  const path = await catalogPath(file, requested);
  const { source, catalog, parsed } = await readWorkflow(file, path);
  if (!parsed.ast) {
    emitResult(parsed, file, json);
    return;
  }
  const result = compile(parsed.ast, catalog, { source });
  if (!result.ir) {
    emitResult(result, file, json);
    return;
  }
  if (out) {
    await protectInputs(out, [file, path ?? bundled]);
    await save(out, result.ir);
  }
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
  const rounds = flags["max-rounds"];
  if (rounds !== undefined && !/^[0-9]+$/.test(rounds)) {
    throw new Error("--max-rounds must be a positive decimal integer.");
  }
  const suite = await loadTasks(file);
  const modelCommand = flags["model-command"];
  if (flags.out) {
    const inputs = [file];
    const executable = modelCommand && Bun.which(modelCommand);
    if (executable) inputs.push(executable);
    for (const task of suite.tasks) {
      if (task.surface !== "expresso") continue;
      inputs.push(resolve(suite.tasksDirectory, task.catalog));
      if (!modelCommand && Array.isArray(task.attemptFiles)) {
        for (const path of task.attemptFiles) inputs.push(resolve(suite.tasksDirectory, path));
      }
    }
    await protectInputs(flags.out, inputs);
  }
  const result = await runExperiment({
    ...suite,
    adapter: modelCommand ? commandAdapter(modelCommand) : fixtureAdapter(suite.tasksDirectory),
    maxRounds: rounds === undefined ? undefined : Number(rounds),
  });
  if (flags.out) {
    await save(flags.out, result);
    console.log(`Wrote ${resolve(flags.out)}`);
  } else console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.totals.verified === result.totals.tasks ? 0 : 1;
}

/** @param {string} path */
async function fileInfo(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** @param {string} output @param {string[]} inputs */
async function protectInputs(output, inputs) {
  const target = await fileInfo(output);
  if (!target) return;
  if (!target.isFile()) throw new Error(`Expected an output file at '${output}'.`);
  for (const path of new Set(inputs)) {
    const source = await fileInfo(path);
    if (source && target.dev === source.dev && target.ino === source.ino) {
      throw new Error(`Refusing to overwrite input file '${path}'.`);
    }
  }
}

/** @param {string} output @param {object} value */
async function save(output, value) {
  await Bun.write(output, JSON.stringify(value, null, 2) + "\n");
}
