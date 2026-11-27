import { eq } from "drizzle-orm";
import { db, flowArchivesTable } from "@workspace/db";
import { ArchiveDeletionJob } from "./archive-deletion-job";
import { deleteArchiveFromShare } from "./archive-storage";
import { logger } from "./logger";
import { deleteLocalArchive } from "./local-archive-files";
import { withArchiveDeletionLocks } from "./archive-locks";

export const archiveDeletion = new ArchiveDeletionJob({
  async deleteOne(id, setFileName) {
    // Never fetch the compressed payload. Delete one selected archive per
    // statement so large TOAST payloads do not form a single huge transaction.
    const row = await withArchiveDeletionLocks([id], async (tx) => {
    const [found] = await tx.select({
      id: flowArchivesTable.id,
      fileName: flowArchivesTable.fileName,
      storageKey: flowArchivesTable.storageKey,
      localStorageKey: flowArchivesTable.localStorageKey,
    }).from(flowArchivesTable).where(eq(flowArchivesTable.id, id));
    if (!found) return null;
    setFileName(found.fileName);
    const deleted = await tx.delete(flowArchivesTable)
      .where(eq(flowArchivesTable.id, id)).returning({ id: flowArchivesTable.id });
    return deleted.length ? found : null;
    });
    if (!row) return "missing";
    if (row.localStorageKey) {
      try { await deleteLocalArchive(row.localStorageKey); }
      catch (error) { logger.error({ err: error, archiveId: id }, "Local archive cleanup failed"); return "cleanup-failed"; }
    }
    if (row.storageKey) {
      try { await deleteArchiveFromShare(row.storageKey); }
      catch (error) {
        logger.error({ err: error, archiveId: id }, "Archive entry deleted but share file cleanup failed");
        return "cleanup-failed";
      }
    }
    return "deleted";
  },
  onError(error, id) {
    logger.error({ err: error, archiveId: id }, "Archive deletion job error");
  },
});
