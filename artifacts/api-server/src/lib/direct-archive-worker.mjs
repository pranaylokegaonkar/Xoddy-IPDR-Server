import { parentPort, workerData } from "node:worker_threads";
import { readFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { createReadStream } from "node:fs";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzip, createGunzip } from "node:zlib";
import { promisify } from "node:util";

// Bounded work only. The main process supplies at most 5000 records / 8 MiB
// of inputs. JSON parsing and packing stay off the UDP/API event loop.
async function run() {
  const { sources, destination } = workerData;
  const records = [];
  let inputBytes = 0;
  for (const source of sources) {
    if ((await stat(source.file)).size > 8 * 1024 * 1024 - inputBytes) throw new Error("Archive input exceeds 8 MiB");
    const content = await readFile(source.file);
    inputBytes += content.length;
    if (inputBytes > 8 * 1024 * 1024) throw new Error("Archive input exceeds 8 MiB");
    if (createHash("sha256").update(content).digest("hex") !== source.sha256) throw new Error("Staged source checksum mismatch");
    const rows = JSON.parse(content.toString("utf8"));
    if (!Array.isArray(rows) || rows.length !== source.recordCount) throw new Error("Staged source count mismatch");
    for (const row of rows) {
      const start = Date.parse(row.startTime), end = Date.parse(row.endTime);
      if (row.nasId !== source.nasId || !Number.isFinite(start) || start > end ||
          !(end >= source.periodStart && end < source.periodEnd)) throw new Error("Staged source NAS or hourly boundaries differ");
      for (const field of ["bytes", "packets", "srcPort", "dstPort", "protocol"]) {
        if (!Number.isSafeInteger(row[field]) || row[field] < 0) throw new Error(`Invalid staged ${field}; originals retained`);
      }
    }
    records.push(...rows);
    if (records.length > 5000) throw new Error("Archive part exceeds 5000 records");
  }
  if (!records.length) throw new Error("Empty direct archive");
  const original = Buffer.from(JSON.stringify(records));
  const digest = createHash("sha256").update(original).digest("hex");
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.tmp`;
  try {
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(await promisify(gzip)(original));
      await handle.sync();
    } finally { await handle.close(); }
    const check = createHash("sha256");
    let verifiedBytes = 0;
    await pipeline(createReadStream(temporary), createGunzip(), new Writable({
      write(chunk, _encoding, callback) { verifiedBytes += chunk.length; check.update(chunk); callback(); },
    }));
    if (verifiedBytes !== original.length || check.digest("hex") !== digest) throw new Error("Archive read-back checksum mismatch");
    const compressedBytes = (await stat(temporary)).size;
    await rename(temporary, destination);
    const directory = await open(path.dirname(destination), "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return { recordCount: records.length, originalBytes: original.length, compressedBytes, digest };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
run().then(
  result => { parentPort.postMessage({ result }); parentPort.close(); },
  error => { parentPort.postMessage({ error: error.message }); parentPort.close(); },
);
