import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { runtimeStateRoot } from "./runtime-state";

export async function saveDeletionCheckpoint(nasId: number, state: object): Promise<void> {
  const directory = path.join(runtimeStateRoot(), "nas-deletions");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${nasId}.json`);
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

export async function readDeletionCheckpoint<T>(nasId: number): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path.join(runtimeStateRoot(), "nas-deletions", `${nasId}.json`), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function interruptedDeletion<T extends { running: boolean; lastError: string | null }>(state: T): T {
  return state.running ? {
    ...state,
    running: false,
    lastError: "Deletion interrupted by an application restart. Some batches may already be deleted; progress is the last saved checkpoint. Check remaining records before retrying.",
  } : state;
}
