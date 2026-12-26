import { decodeUtf8, filePath, readText } from "../core/files.mjs";
import { isRecord } from "../core/data.mjs";
import { isNonempty } from "../language/grammar.mjs";

/** @import { Adapter } from "./run.mjs" */

const maxOutput = 4 * 1024 * 1024;
const maxErrorPreview = 2048;

/** @param {string} tasksDirectory @returns {Adapter} */
export function fixtureAdapter(tasksDirectory) {
  return {
    name: "fixture",
    async generate({ task, attempt }) {
      const files = task.attemptFiles;
      const file = files?.[Math.min(attempt, files.length) - 1];
      if (!isNonempty(file)) {
        throw new Error(`Task '${task.id}' requires a nonempty attemptFiles list.`);
      }
      return readText(filePath(file, tasksDirectory));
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
        maxBuffer: maxOutput,
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).bytes(), new Response(child.stderr).bytes(),
      ]);
      if (stdout.length + stderr.length > maxOutput) {
        throw new Error("Model command exceeded the 4 MiB output limit.");
      }
      if (code !== 0) {
        const preview = new TextDecoder().decode(stderr.subarray(0, maxErrorPreview)).trim();
        const suffix = stderr.length > maxErrorPreview ? "…" : "";
        throw new Error(`Model command exited ${code}${preview ? ": " + preview + suffix : ""}`);
      }
      let response;
      try {
        response = JSON.parse(decodeUtf8(stdout));
      } catch {
        throw new Error("Model command returned invalid JSON. Expected UTF-8.");
      }
      if (!isRecord(response) || typeof response.source !== "string") {
        throw new Error("Model command must return JSON containing a source string.");
      }
      return Object.hasOwn(response, "metadata") ? { source: response.source, metadata: response.metadata }
        : response.source;
    },
  };
}
