import path from "node:path";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat, rmdir } from "node:fs/promises";
import { runtimeStateRoot } from "./runtime-state";

export function localArchiveRoot() { return path.join(runtimeStateRoot(), "archives"); }
export function localArchivePath(key: string) {
  if (!/^[A-Za-z0-9_./-]+\.json\.gz$/.test(key) || key.split("/").some(p => !p || p === "." || p === "..")) {
    throw new Error("Invalid local archive key");
  }
  const root = localArchiveRoot();
  const result = path.resolve(root, key);
  if (!result.startsWith(root + path.sep)) throw new Error("Invalid local archive path");
  return result;
}
export function streamLocalArchive(key: string) { return createReadStream(localArchivePath(key)); }
export async function deleteLocalArchive(key: string) {
  const file = localArchivePath(key);
  await rm(file, { force: true });
  await pruneEmptyParents(file, localArchiveRoot());
}
export async function localArchiveSize(key: string) { return (await stat(localArchivePath(key))).size; }
export async function syncDirectory(directory: string) {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function pruneEmptyParents(file: string, stop: string) {
  let directory = path.dirname(file);
  while (directory !== stop && directory.startsWith(stop + path.sep)) {
    try {
      await rmdir(directory); // Only empty directories, never recursive data removal.
      await syncDirectory(path.dirname(directory));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") break;
      if (code !== "ENOENT") throw error;
    }
    directory = path.dirname(directory);
  }
}

export async function atomicJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, file);
  // Persist the directory entry as well as the contents on supported local FS.
  await syncDirectory(path.dirname(file));
}
