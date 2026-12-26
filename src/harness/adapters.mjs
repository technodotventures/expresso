import { resolve } from "node:path";
import { isNonempty, isRecord } from "../language/grammar.mjs";

/** @import { Adapter } from "./run.mjs" */

/** @param {string} tasksDirectory @returns {Adapter} */
export function fixtureAdapter(tasksDirectory) {
  return {
    name: "fixture",
    async generate({ task, attempt }) {
      const files = task.attemptFiles;
      if (!Array.isArray(files) || files.length === 0 || !files.every(isNonempty)) {
        throw new Error(`Task '${task.id}' requires a nonempty attemptFiles list.`);
      }
      return Bun.file(resolve(tasksDirectory, files[Math.min(attempt, files.length) - 1])).text();
    },
  };
}

/** @param {string} command @returns {Adapter} */
export function commandAdapter(command) {
  return {
    name: command,
    async generate({ task: { id, surface, prompt }, attempt, diagnostics, catalog }) {
      const request = { task: { id, surface, prompt }, attempt, diagnostics, catalog };
      const child = Bun.spawn([command], {
        stdin: new Blob([JSON.stringify(request)]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error(`Model command exited ${code}: ${stderr.trim()}`);
      let response;
      try {
        response = JSON.parse(stdout);
      } catch {
        throw new Error("Model command returned invalid JSON.");
      }
      if (!isRecord(response) || typeof response.source !== "string") {
        throw new Error("Model command must return JSON containing a source string.");
      }
      return { source: response.source, metadata: response.metadata };
    },
  };
}
