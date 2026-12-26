import { basename, resolve, sep } from "node:path";

/** @param {string} value */
export function filePath(value, directory = ".", kind = "input") {
  // resolve() would silently turn "file/" and "file/." into "file".
  const name = basename(value);
  if (!name || name === "." || name === ".." || value.endsWith("/") || value.endsWith(sep)) {
    throw new Error(`Expected an ${kind} file at '${value}'.`);
  }
  return resolve(directory, value);
}
