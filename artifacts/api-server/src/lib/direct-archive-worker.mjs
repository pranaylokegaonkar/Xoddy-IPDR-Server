import { parentPort, workerData } from "node:worker_threads";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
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
  let totalInputBytes = 0;
  for (const source of sources) {
    if (!Number.isSafeInteger(source.dataBytes) || source.dataBytes < 2 ||
        source.dataBytes > limits.sourceBytes || source.dataBytes > limits.inputBytes - totalInputBytes) {
      throw new Error("Archive input exceeds its byte limit; originals retained");
    }
    totalInputBytes += source.dataBytes;
  }
  let inputBytes = 0, recordCount = 0, originalBytes = 0;
  let processedSourceFiles = 0, lastReport = 0;
  function report(phase, percent, force = false) {
    const now = Date.now();
    if (!force && now - lastReport < 500) return;
    lastReport = now;
    parentPort.postMessage({ progress: {
      phase, processedSourceFiles, totalSourceFiles: sources.length,
      inputBytes, totalInputBytes, percent: Math.min(99, percent),
    } });
  }
  report("reading staged sources", 0, true);
  async function load(source) {
    const handle = await open(source.file, "r");
    try {
      const size = (await handle.stat()).size;
      if (size > limits.sourceBytes || size > limits.inputBytes) {
        throw new Error("Archive input exceeds its byte limit; originals retained");
      }
      if (size !== source.dataBytes) throw new Error("Archive input size changed; originals retained");
      // Read at most the frozen size plus one byte, even if a damaged source
      // grows after stat. The extra byte detects growth without unbounded reads.
      const content = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < content.length) {
        const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size) throw new Error("Archive input size changed; originals retained");
      return content.subarray(0, size);
    } finally {
      await handle.close();
    }
  }
  async function* chunks() {
    // Four bounded reads overlap filesystem latency, not JSON parsing or output.
    // Fulfilled error envelopes prevent an out-of-order failed prefetch from
    // becoming an unhandled rejection. Never load the complete part at once.
    const pending = [];
    let next = 0;
    const prefetch = () => {
      if (next < sources.length) {
        pending.push(load(sources[next++]).then(content => ({ content }), error => ({ error })));
      }
    };
    for (let n = 0; n < Math.min(4, sources.length); n++) prefetch();
    try {
      yield Buffer.from("[");
      for (const source of sources) {
      const loaded = await pending.shift();
      if (loaded.error) throw loaded.error;
      const content = loaded.content;
      inputBytes += content.length;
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
      processedSourceFiles++;
      report("compressing staged sources", 80 * inputBytes / totalInputBytes);
      yield chunk;
      prefetch();
      }
      yield Buffer.from("]");
    } finally {
      await Promise.all(pending);
    }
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
    report("syncing compressed archive to disk", 82, true);
    const handle = await open(temporary, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    const check = createHash("sha256");
    let verifiedBytes = 0;
    report("verifying compressed archive", 85, true);
    await pipeline(createReadStream(temporary), createGunzip(), new Writable({
      write(chunk, _encoding, callback) {
        verifiedBytes += chunk.length; check.update(chunk);
        report("verifying compressed archive", 85 + 10 * verifiedBytes / originalBytes);
        callback();
      },
    }));
    if (verifiedBytes !== originalBytes || check.digest("hex") !== digest) throw new Error("Archive read-back checksum mismatch");
    const compressedBytes = (await stat(temporary)).size;
    report("publishing verified archive", 96, true);
    await rename(temporary, destination);
    const directory = await open(path.dirname(destination), "r");
    try { await directory.sync(); } finally { await directory.close(); }
    report("archive verified", 99, true);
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
