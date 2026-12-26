#!/usr/bin/env bun

import { checkCommand, jsonRequested, reportError } from "../src/cli/check.mjs";

const [, , command, ...args] = Bun.argv;
try {
  if (command === "check") {
    await checkCommand(args);
  } else if (command === undefined || ["help", "--help", "-h"].includes(command)) {
    console.log("Expresso authoring checker\n\n  bun expresso.mjs check <file> [--catalog <file>] [--json]");
  } else {
    throw new Error(`Unknown command '${command}'.`);
  }
} catch (error) {
  reportError(error, jsonRequested(args));
}
