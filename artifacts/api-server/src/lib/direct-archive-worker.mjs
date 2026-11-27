import { parentPort, workerData } from "node:worker_threads";
import { readFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, Writable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";

// Never build a complete archive array or uncompressed archive buffer.
// At most one bounded staging file is parsed/packed at a time; stream
// backpressure bounds queued chunks. Parsing stays off the UDP/API event loop.
async function run() {
  const { sources, destination, limits } = workerData;
  if (!Array.isArray(sources) || !sources.length || sources.length > limits.sourceFiles) {
    throw new Error("Invalid archive source count; originals retained");
  }
  let inputBytes = 0, recordCount = 0, originalBytes = 0;
  async function* chunks() {
    yield Buffer.from("[");
    for (const source of sources) {
      const size = (await stat(source.file)).size;
      if (size > limits.sourceBytes || size > limits.inputBytes - inputBytes) {
        throw new Error("Archive input exceeds its byte limit; originals retained");
      }
      const content = await readFile(source.file);
      inputBytes += content.length;
      if (content.length !== size || content.length > limits.sourceBytes || inputBytes > limits.inputBytes) {
        throw new Error("Archive input size changed or exceeded its byte limit; originals retained");
      }
      if (createHash("sha256").update(content).digest("hex") !== source.sha256) throw new Error("Staged source checksum mismatch");
      const rows = JSON.parse(content.toString("utf8"));
      if (!Array.isArray(rows) || !rows.length || rows.length !== source.recordCount) throw new Error("Staged source count mismatch");
      for (const row of rows) {
        const start = Date.parse(row.startTime), end = Date.parse(row.endTime);
        if (row.nasId !== source.nasId || !Number.isFinite(start) || start > end ||
            !(end >= source.periodStart && end < source.periodEnd)) throw new Error("Staged source NAS or hourly boundaries differ");
        for (const field of ["bytes", "packets", "srcPort", "dstPort", "protocol"]) {
          if (!Number.isSafeInteger(row[field]) || row[field] < 0) throw new Error(`Invalid staged ${field}; originals retained`);
        }
      }
      const json = JSON.stringify(rows);
      const chunk = Buffer.from((recordCount ? "," : "") + json.slice(1, -1));
      recordCount += rows.length;
      yield chunk;
    }
    yield Buffer.from("]");
  }
  const hash = createHash("sha256");
  const checksum = new Transform({
    transform(chunk, _encoding, callback) {
      originalBytes += chunk.length;
      if (originalBytes > limits.inputBytes) {
        callback(new Error("Serialized archive exceeds its byte limit; originals retained"));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.tmp`;
  try {
    await pipeline(
      Readable.from(chunks(), { objectMode: false, highWaterMark: 64 * 1024 }),
      checksum, createGzip(),
      createWriteStream(temporary, { flags: "w", mode: 0o600 }),
    );
    const digest = hash.digest("hex");
    const handle = await open(temporary, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    const check = createHash("sha256");
    let verifiedBytes = 0;
    await pipeline(createReadStream(temporary), createGunzip(), new Writable({
      write(chunk, _encoding, callback) { verifiedBytes += chunk.length; check.update(chunk); callback(); },
    }));
    if (verifiedBytes !== originalBytes || check.digest("hex") !== digest) throw new Error("Archive read-back checksum mismatch");
    const compressedBytes = (await stat(temporary)).size;
    await rename(temporary, destination);
    const directory = await open(path.dirname(destination), "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return { recordCount, originalBytes, compressedBytes, digest };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
run().then(
  result => { parentPort.postMessage({ result }); parentPort.close(); },
  error => { parentPort.postMessage({ error: error.message }); parentPort.close(); },
);
