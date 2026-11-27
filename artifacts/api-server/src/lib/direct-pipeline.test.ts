import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { localArchivePath, localArchiveRoot } from "./local-archive-files";
import { normalizeArchivedFlow } from "./old-search-records";

test("local archive paths reject absolute paths, traversal and non-gzip suffixes", () => {
  for (const key of ["", "../x.json.gz", "/etc/x.json.gz", "a/../x.json.gz", "a//x.json.gz", "a\\x.json.gz", "x.json", "./x.json.gz"]) {
    assert.throws(() => localArchivePath(key), /Invalid/);
  }
  assert.equal(localArchivePath("nas-1/2026-11-27/19-00_IST/part.json.gz"),
    path.join(localArchiveRoot(), "nas-1/2026-11-27/19-00_IST/part.json.gz"));
});

test("archive records accept old numeric IDs and stable direct UUID/offset IDs, not arbitrary strings", () => {
  const row = { id: 42, nasId: 1, srcIp: "192.0.2.1", dstIp: "198.51.100.1",
    srcPort: 1, dstPort: 443, protocol: 6, bytes: 10, packets: 1, flowVersion: "v9",
    startTime: "2026-11-27T00:00:00Z", endTime: "2026-11-27T00:00:01Z", flowDate: "2026-11-27" };
  assert.equal(normalizeArchivedFlow(row, "Test").id, 42);
  const id = "12345678-1234-1234-1234-123456789abc:5000";
  assert.equal(normalizeArchivedFlow({ ...row, id }, "Test").id, id);
  for (const invalid of ["42", "../../file", "bad:1", -1]) {
    assert.throws(() => normalizeArchivedFlow({ ...row, id: invalid }, "Test"), /invalid id/);
  }
});

test("actual collector wiring uses hourly staging, while NAS requests never aggregate the legacy flow table", async () => {
  const [collector, nas, build] = await Promise.all([
    readFile(new URL("./collector.ts", import.meta.url), "utf8"),
    readFile(new URL("../routes/nas.ts", import.meta.url), "utf8"),
    readFile(new URL("../../build.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(collector, /stageCollectorPackets/);
  assert.doesNotMatch(collector, /insert\(flowRecordsTable\)|persistPackets/);
  const counts = nas.slice(nas.indexOf("async function flowCountsByNas"), nas.indexOf("function buildConfigCommands"));
  assert.match(counts, /getPipelineMetrics/);
  assert.doesNotMatch(counts, /flowRecordsTable|count\(\*\)/);
  assert.match(build, /copyFile.*direct-archive-worker\.mjs/);
});
