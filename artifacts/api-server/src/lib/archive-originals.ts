import { inArray } from "drizzle-orm";
import { db, flowArchivesTable, flowRecordsTable, type FlowRecordRow } from "@workspace/db";
import { encodeArchiveBatch } from "./archive-batch";
import { isArchiveDurable } from "./archive-storage";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ArchiveMetadata = {
  fileName: string; nasId: number; nasName: string; nasIp: string;
  storageKey: string | null; periodStart: Date; periodEnd: Date;
};

/**
 * The caller owns the transaction. Persist and read back a bounded gzip,
 * validate its CRC, then delete ONLY the frozen source IDs. A failure at any
 * step rolls back both the archive insertion and original-row deletion.
 */
export async function archiveAndDeleteOriginals(
  tx: Transaction,
  rows: FlowRecordRow[],
  metadata: ArchiveMetadata,
  verify: typeof isArchiveDurable = isArchiveDurable,
) {
  if (rows.some((row) => row.nasId !== metadata.nasId)) {
    throw new Error("An archive part must contain records for its own NAS only");
  }
  if (rows.some((row) => row.endTime < metadata.periodStart || row.endTime >= metadata.periodEnd)) {
    throw new Error("An archive part must contain only completed records inside its half-open time window");
  }
  const { originalBytes, compressed, compressedBytes } = await encodeArchiveBatch(rows);
  const [saved] = await tx.insert(flowArchivesTable).values({
    ...metadata, recordCount: rows.length, originalBytes, compressedBytes,
    payload: compressed.toString("base64"),
  }).returning({
    id: flowArchivesTable.id,
    payload: flowArchivesTable.payload,
    storageKey: flowArchivesTable.storageKey,
    compressedBytes: flowArchivesTable.compressedBytes,
    createdAt: flowArchivesTable.createdAt,
  });
  if (!saved || !(await verify(saved))) {
    throw new Error("Saved archive failed verification; original flow rows were kept");
  }
  for (let offset = 0; offset < rows.length; offset += 1000) {
    await tx.delete(flowRecordsTable).where(
      inArray(flowRecordsTable.id, rows.slice(offset, offset + 1000).map((row) => row.id)),
    );
  }
  return {
    id: saved.id, fileName: metadata.fileName, recordCount: rows.length,
    originalBytes, compressedBytes, periodStart: metadata.periodStart,
    periodEnd: metadata.periodEnd, createdAt: saved.createdAt,
  };
}
