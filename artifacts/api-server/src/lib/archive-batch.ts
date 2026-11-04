import { gzip } from "node:zlib";
import { promisify } from "node:util";

export const ARCHIVE_BATCH_RECORDS = 5000;
const gzipAsync = promisify(gzip);

export async function encodeArchiveBatch(rows: unknown[]) {
  if (rows.length === 0 || rows.length > ARCHIVE_BATCH_RECORDS) {
    throw new Error(`Archive batch must contain 1–${ARCHIVE_BATCH_RECORDS} records`);
  }
  const serialized = JSON.stringify(rows);
  const originalBytes = Buffer.byteLength(serialized, "utf8");
  const compressed = await gzipAsync(serialized);
  return { originalBytes, compressed, compressedBytes: compressed.length };
}
