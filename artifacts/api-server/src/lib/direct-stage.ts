import path from "node:path";
import { createHash } from "node:crypto";
import { opendir, readFile, stat, access, unlink, mkdir, rename as renamePending } from "node:fs/promises";
import { db, nasDevicesTable, collectorReceiptsTable } from "@workspace/db";
import { and, eq, inArray, or } from "drizzle-orm";
import { atomicJson, syncDirectory, pruneEmptyParents } from "./local-archive-files";
import { runtimeStateRoot } from "./runtime-state";
import { ARCHIVE_WINDOW_MS, IST_OFFSET_MS, windowStartUtcMs } from "./archive-window";
import { withRoutingFiles } from "./routing-lock";
import { normalizeIPv6Address, normalizeIpAddress, flowIpFamily, type IpFamily } from "./ip-address";

export interface StagedFlow {
  id: string;
  nasId: number; srcIp: string; dstIp: string; srcNatIp: string | null; dstNatIp: string | null;
  srcPort: number; dstPort: number; protocol: number; bytes: number; packets: number;
  flowVersion: string; startTime: string; endTime: string; flowDate: string;
}
export type PacketFlows = { srcAddress: string; flows: Array<Omit<StagedFlow, "id" | "nasId" | "flowDate" | "startTime" | "endTime"> & {
  startTime: string | Date; endTime: string | Date;
}> };
export type PartInfo = {
  packetId: string; nasId: number; nasName: string; nasIp: string;
  ipFamily?: IpFamily;
  periodStart: number; periodEnd: number; recordCount: number;
  oldestStart: string; newestStart: string; dataBytes: number; sha256: string;
};
export type StagedPart = PartInfo & { records: StagedFlow[] };
export type PartFile = PartInfo & { file: string; meta: string };
type RoutingMarker = {
  phase: "routing" | "complete"; inputHash: string;
  nas: { id: number; name: string; ipAddress: string; ipv6Address?: string | null };
  references: Array<{ file: string; meta: string; pending: string }>;
};
export function stagingRoot() { return path.join(runtimeStateRoot(), "staging"); }

export async function* walkFiles(directory: string, descend?: (directory: string) => boolean): AsyncGenerator<string> {
  let entries;
  try { entries = await opendir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for await (const entry of entries) {
    const name = path.join(directory, entry.name);
    if (entry.isDirectory() && (!descend || descend(name))) yield* walkFiles(name, descend);
    else if (entry.isFile()) yield name;
  }
}
async function* walkFilesSortedDirs(directory: string, descend?: (directory: string) => boolean): AsyncGenerator<string> {
  let entries;
  try { entries = await opendir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const subdirs: string[] = [];
  for await (const entry of entries) {
    const name = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!descend || descend(name)) subdirs.push(name);
    } else if (entry.isFile()) {
      yield name;
    }
  }
  subdirs.sort();
  for (const subdir of subdirs) yield* walkFilesSortedDirs(subdir, descend);
}
export async function* stagedParts(nasId?: number, beforeEnd?: number, includeUnready = false): AsyncGenerator<PartFile> {
  const root = nasId === undefined ? stagingRoot() : path.join(stagingRoot(), `nas-${nasId}`);
  for await (const meta of walkFilesSortedDirs(root, directory => {
    const match = /\/(\d{4}-\d{2}-\d{2})\/(\d{2})-00_IST$/.exec(directory);
    return beforeEnd === undefined || !match ||
      Date.parse(`${match[1]}T${match[2]}:00:00+05:30`) + ARCHIVE_WINDOW_MS <= beforeEnd;
  })) {
    if (!meta.endsWith(".meta.json") && !(includeUnready && meta.endsWith(".meta.pending"))) continue;
    let info: PartInfo;
    try { info = JSON.parse(await readFile(meta, "utf8")) as PartInfo; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const file = meta.replace(/\.meta\.(json|pending)$/, ".json");
    // A raw packet is removed only after ALL of its hourly groups are staged.
    // Until then archiving must not consume any group, or a replay could
    // recreate a source already archived during a partial routing operation.
    if (!includeUnready) {
      try { await access(path.join(runtimeStateRoot(), "collector", `${info.packetId}.json`)); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    try { await stat(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try { await access(meta); } catch (missing) { if ((missing as NodeJS.ErrnoException).code === "ENOENT") continue; throw missing; }
      }
      throw error;
    }
    yield { ...info, file, meta };
  }
}

export async function stageCollectorPackets(packets: Array<{ id: string; value: PacketFlows }>) {
  return withRoutingFiles(async () => {
  if (!packets.length) return;
  const ids = packets.map(p => p.id);
  // Compatibility: a raw packet may already have been inserted by the previous
  // release, which committed its receipt but crashed before unlinking the file.
  const receipts = await db.select({ id: collectorReceiptsTable.id }).from(collectorReceiptsTable)
    .where(inArray(collectorReceiptsTable.id, ids));
  const old = new Set(receipts.map(row => row.id));
  const sourceAddresses = [...new Set(packets.map(p => p.value.srcAddress))];
  const devices = await db.select().from(nasDevicesTable)
    .where(or(
      inArray(nasDevicesTable.ipAddress, sourceAddresses),
      and(
        eq(nasDevicesTable.ipv6Enabled, true),
        inArray(nasDevicesTable.ipv6Address, sourceAddresses),
      ),
    ));
  const byAddress = new Map<string, typeof devices[number]>();
  for (const device of devices) {
    if (!device.enabled) continue;
    if (!normalizeIPv6Address(device.ipAddress)) {
      byAddress.set(normalizeIpAddress(device.ipAddress), device);
    }
    if (device.ipv6Enabled && device.ipv6Address) {
      byAddress.set(normalizeIpAddress(device.ipv6Address), device);
    }
  }
  const seen = new Set<number>();
  for (const packet of packets) {
    if (old.has(packet.id)) continue;
    if (!/^[0-9a-f-]{36}$/.test(packet.id)) throw new Error("Invalid collector packet ID");
    const markerPath = path.join(runtimeStateRoot(), "routing", `${packet.id}.json`);
    let marker: RoutingMarker | undefined;
    try { marker = JSON.parse(await readFile(markerPath, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const nas = marker?.nas ?? byAddress.get(normalizeIpAddress(packet.value.srcAddress));
    if (!nas) continue; // New packets from unknown/disabled exporters are ignored.
    const inputHash = createHash("sha256").update(JSON.stringify(packet.value)).digest("hex");
    if (marker && marker.inputHash !== inputHash) throw new Error("Pending packet changed during routing; files retained");
    // Preserve the accepted NAS identity across configuration changes/restarts.
    // Never strand a partially routed packet because its NAS was then disabled.
    const nasSnapshot = {
      id: nas.id,
      name: nas.name,
      ipAddress: nas.ipAddress,
      ipv6Address: "ipv6Address" in nas ? (nas.ipv6Address ?? null) : null,
    };
    if (!marker) await atomicJson(markerPath, {
      phase: "routing", inputHash, nas: nasSnapshot, references: [],
    } satisfies RoutingMarker);
    const groups = new Map<string, { window: number; family: IpFamily; records: StagedFlow[] }>();
    const references: Array<{ file: string; meta: string; pending: string }> = [];
    for (const [index, flow] of packet.value.flows.entries()) {
      const start = new Date(flow.startTime), end = new Date(flow.endTime);
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) throw new Error("Invalid exporter flow time");
      const window = windowStartUtcMs(end.getTime());
      const family = flowIpFamily(flow);
      const groupKey = `${window}:${family}`;
      const bucket = groups.get(groupKey) ?? { window, family, records: [] };
      bucket.records.push({ ...flow, id: `${packet.id}:${index}`, nasId: nas.id,
        startTime: start.toISOString(), endTime: end.toISOString(), flowDate: start.toISOString().slice(0, 10) });
      groups.set(groupKey, bucket);
    }
    for (const { window, family, records: group } of groups.values()) {
      const nasIp = family === "ipv6" && nasSnapshot.ipv6Address ? nasSnapshot.ipv6Address : nasSnapshot.ipAddress;
      for (let offset = 0; offset < group.length; offset += 1000) {
      const records = group.slice(offset, offset + 1000);
      const ist = new Date(window + IST_OFFSET_MS).toISOString();
      const directory = path.join(stagingRoot(), `nas-${nas.id}`, ist.slice(0, 10), `${ist.slice(11, 13)}-00_IST`);
      const file = path.join(directory, `${packet.id}-${family}-${offset}.json`);
      const meta = file.slice(0, -5) + ".meta.json";
      const pendingMeta = file.slice(0, -5) + ".meta.pending";
      const data = JSON.stringify(records);
      const starts = records.map(row => row.startTime).sort();
      const info: PartInfo = { packetId: packet.id, nasId: nas.id, nasName: nas.name, nasIp,
        ipFamily: family,
        periodStart: window, periodEnd: window + ARCHIVE_WINDOW_MS, recordCount: records.length,
        oldestStart: starts[0], newestStart: starts.at(-1)!,
        dataBytes: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      let existing: string | undefined;
      try { existing = await readFile(file, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (existing !== undefined && createHash("sha256").update(existing).digest("hex") !== info.sha256) {
        throw new Error("Staged packet replay differs from its saved source; originals retained");
      }
      if (existing === undefined) await atomicJson(file, records);
      await atomicJson(pendingMeta, info);
      references.push({ file, meta, pending: pendingMeta });
      }
    }
    // Publication is separate from packet removal: all groups are durable
    // before this marker, and none become archive-eligible before raw unlink.
    await atomicJson(markerPath, {
      phase: "complete", inputHash, nas: nasSnapshot, references,
    } satisfies RoutingMarker);
    seen.add(nas.id);
  }
  if (seen.size) await db.update(nasDevicesTable).set({ lastSeenAt: new Date() })
    .where(inArray(nasDevicesTable.id, [...seen]));
  });
}

export async function removeStagedParts(parts: PartFile[]) {
  // Metadata is removed first for every part: a crash must not make scanning
  // treat a deleted source as still pending. Sync and prune each unique parent
  // directory once instead of fsyncing on every individual file.
  const touched = new Map<string, number>();
  for (const part of parts) {
    await unlink(part.meta).catch(error => { if (error.code !== "ENOENT") throw error; });
    await unlink(part.file).catch(error => { if (error.code !== "ENOENT") throw error; });
    touched.set(path.dirname(part.file), part.nasId);
  }
  for (const [directory, nasId] of touched) {
    await syncDirectory(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
    await pruneEmptyParents(path.join(directory, "_"), path.join(stagingRoot(), `nas-${nasId}`));
  }
}

export async function removeStagedPart(part: PartFile) {
  await removeStagedParts([part]);
}

export async function finalizeStagedPackets() {
  const issues: string[] = [], blockedNas: number[] = [];
  const collectorDir = path.join(runtimeStateRoot(), "collector");
  const routingDir = path.join(runtimeStateRoot(), "routing");
  const ready: Array<{ marker: string; saved: RoutingMarker }> = [];
  for await (const marker of walkFiles(routingDir)) {
    if (!marker.endsWith(".json")) continue;
    const packetId = path.basename(marker, ".json");
    try { await access(path.join(collectorDir, `${packetId}.json`)); continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const saved = JSON.parse(await readFile(marker, "utf8")) as RoutingMarker;
    if (saved.phase !== "complete") {
      issues.push(`NAS ${saved.nas.id}: raw packet missing before routing completed; partial sources retained`);
      blockedNas.push(saved.nas.id);
      continue;
    }
    ready.push({ marker, saved });
  }
  if (!ready.length) return { issues, blockedNas };
  // Make raw removal durable once before publishing any hourly parts.
  await syncDirectory(collectorDir);
  const touchedDirs = new Set<string>();
  for (const { saved } of ready) {
    for (const ref of saved.references) {
      if (!ref.file.startsWith(stagingRoot() + path.sep) || ref.meta !== ref.file.slice(0, -5) + ".meta.json" ||
          ref.pending !== ref.file.slice(0, -5) + ".meta.pending") throw new Error("Invalid routing marker");
      await stat(ref.file);
      try { await renamePending(ref.pending, ref.meta); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await stat(ref.meta); // Recover a crash midway through publication.
      }
      touchedDirs.add(path.dirname(ref.file));
    }
  }
  for (const directory of touchedDirs) await syncDirectory(directory);
  for (const { marker } of ready) await unlink(marker);
  await syncDirectory(routingDir);
  return { issues, blockedNas };
}
