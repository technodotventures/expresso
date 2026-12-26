import { access, constants, lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";

/** @param {string} path */
async function fileInfo(path, follow = true) {
  try {
    return follow ? await stat(path, { bigint: true }) : await lstat(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** @param {string} output @param {string[]} inputs */
export async function protectInputs(output, inputs) {
  const name = basename(output);
  if (!name || name === "." || name === ".." || output.endsWith("/") || output.endsWith(sep)) {
    throw new Error(`Expected an output file at '${output}'.`);
  }
  const path = resolve(output);
  const target = await fileInfo(path, false);
  if (!target) return { path, mode: 0o600 };
  if (target.isSymbolicLink()) throw new Error(`Refusing to replace output symlink '${output}'.`);
  if (!target.isFile()) throw new Error(`Expected an output file at '${output}'.`);
  for (const input of new Set(inputs)) {
    const source = await fileInfo(input);
    if (source && target.dev === source.dev && target.ino === source.ino) {
      throw new Error(`Refusing to overwrite input file '${input}'.`);
    }
  }
  await access(path, constants.W_OK);
  return { path, mode: Number(target.mode & 0o777n) };
}

/** @param {string} output @param {object} value @param {string[]} inputs */
export async function save(output, value, inputs) {
  const { path, mode } = await protectInputs(output, inputs);
  const directory = dirname(path);
  const data = JSON.stringify(value, null, 2) + "\n";
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.expresso-${crypto.randomUUID()}.tmp`);
  const file = await open(temporary, "wx", mode);
  try {
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}
