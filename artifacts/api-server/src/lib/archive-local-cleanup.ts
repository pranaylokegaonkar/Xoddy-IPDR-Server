import path from "node:path";
import { readFile, rm } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { db, flowArchivesTable, type FlowArchiveRow } from "@workspace/db";
import { atomicJson, deleteLocalArchive, syncDirectory } from "./local-archive-files";
import { runtimeStateRoot } from "./runtime-state";
import { walkFiles } from "./direct-stage";
import { withArchiveDeletionLocks, ArchiveLockedError } from "./archive-locks";

const root = () => path.join(runtimeStateRoot(), "archive-offloads");
export function prepareArchiveOffload(id: number, localStorageKey: string) {
  return atomicJson(path.join(root(), `${id}.json`), { id, localStorageKey });
}
// Journaled after-share cleanup: a crash between the DB pointer update and
// unlink must not accumulate orphaned local archives on the Ubuntu SSD.
export async function cleanupArchiveOffloads(durable: (archive: FlowArchiveRow) => Promise<boolean>) {
  for await (const file of walkFiles(root())) {
    if (!file.endsWith(".json")) continue;
    const pending = JSON.parse(await readFile(file, "utf8")) as { id: number; localStorageKey: string };
    try {
      await withArchiveDeletionLocks([pending.id], async tx => {
        const [archive] = await tx.select().from(flowArchivesTable).where(eq(flowArchivesTable.id, pending.id));
        if (archive?.localStorageKey) return; // Copy transaction did not commit.
        if (archive && !(await durable(archive))) {
          // Restore access to the still-verified local copy if the share
          // disappears after its pointer update but before local cleanup.
          if (await durable({ ...archive, storageKey: null, localStorageKey: pending.localStorageKey })) {
            await tx.update(flowArchivesTable).set({ localStorageKey: pending.localStorageKey, shareSyncedAt: null })
              .where(eq(flowArchivesTable.id, archive.id));
          }
          return;
        }
        // No row means the user deleted this archive; never recreate its entry.
        await deleteLocalArchive(pending.localStorageKey);
        await rm(file, { force: true });
        await syncDirectory(root());
      });
    } catch (error) { if (!(error instanceof ArchiveLockedError)) throw error; }
  }
}
