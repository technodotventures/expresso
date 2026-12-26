import { basename, resolve, sep } from "node:path";

/** @param {Uint8Array} bytes */
export function decodeUtf8(bytes) {
  // Replacement characters could silently change a stable label or provider key.
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** @param {string | URL} path */
export async function readText(path) {
  const bytes = await Bun.file(path).bytes();
  try {
    return decodeUtf8(bytes);
  } catch (cause) {
    throw new Error(`Expected valid UTF-8 in '${path}'.`, { cause });
  }
}

/** @param {string} value */
export function filePath(value, directory = ".", kind = "input") {
  // resolve() would silently turn "file/" and "file/." into "file".
  const name = basename(value);
  if (!name || name === "." || name === ".." || value.endsWith("/") || value.endsWith(sep)) {
    throw new Error(`Expected an ${kind} file at '${value}'.`);
  }
  return resolve(directory, value);
}
