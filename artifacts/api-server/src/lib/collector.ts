import dgram from "node:dgram";
import { eq, inArray, lt } from "drizzle-orm";
import { db, collectorReceiptsTable } from "@workspace/db";
import path from "node:path";
import { DiskSpool } from "./disk-spool";
import { PacketBatcher } from "./packet-batcher";
import { runtimeStateRoot } from "./runtime-state";
import { access } from "node:fs/promises";
import { logger } from "./logger";
import { recordExporterClock } from "./nas-clock-check";
import { stageCollectorPackets } from "./direct-stage";
import { normalizeIPv6Address, normalizeIpAddress } from "./ip-address";

export function collectorPort(): number {
  const raw = process.env.NETFLOW_PORT;
  const n = raw ? Number(raw) : 2055;
  return Number.isFinite(n) && n > 0 ? n : 2055;
}

export function collectorHost(): string {
  return process.env.NETFLOW_HOST ?? "0.0.0.0";
}

// Address the router should target. The collector binds to all interfaces, so
// the bind address (0.0.0.0) is not a usable target — advertise the reachable
// host instead, falling back to a clear placeholder the operator must replace.
export function advertisedHost(): string {
  return (
    process.env.NETFLOW_PUBLIC_HOST ??
    process.env.REPLIT_DEV_DOMAIN ??
    "<collector-ip>"
  );
}

export function advertisedIpv6Host(): string {
  return process.env.NETFLOW_PUBLIC_IPV6 ?? "2001:df7:8980::33";
}

export function collectorIpv6Host(): string {
  return process.env.NETFLOW_IPV6_HOST ?? "::";
}

export interface ParsedFlow {
  srcIp: string;
  dstIp: string;
  srcNatIp: string | null;
  dstNatIp: string | null;
  srcPort: number;
  dstPort: number;
  protocol: number;
  bytes: number;
  packets: number;
  flowVersion: string;
  startTime: Date;
  endTime: Date;
}

function ipFromBuffer(buf: Buffer, offset: number): string {
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

function ipFromIPv6Buffer(buf: Buffer, offset: number): string {
  const words = Array.from({ length: 8 }, (_, index) => buf.readUInt16BE(offset + index * 2).toString(16));
  return normalizeIPv6Address(words.join(":")) ?? "::";
}

// ---- NetFlow v1 (fixed format) ----
function parseV1(msg: Buffer): ParsedFlow[] {
  const flows: ParsedFlow[] = [];
  if (msg.length < 16) return flows;
  const count = msg.readUInt16BE(2);
  const sysUptime = msg.readUInt32BE(4);
  const unixSecs = msg.readUInt32BE(8);
  const bootTime = unixSecs * 1000 - sysUptime;
  let offset = 16;
  const RECORD_SIZE = 48;
  for (let i = 0; i < count; i++) {
    if (offset + RECORD_SIZE > msg.length) break;
    const first = msg.readUInt32BE(offset + 24);
    const last = msg.readUInt32BE(offset + 28);
    flows.push({
      srcIp: ipFromBuffer(msg, offset),
      dstIp: ipFromBuffer(msg, offset + 4),
      srcNatIp: null,
      dstNatIp: null,
      packets: msg.readUInt32BE(offset + 16),
      bytes: msg.readUInt32BE(offset + 20),
      srcPort: msg.readUInt16BE(offset + 32),
      dstPort: msg.readUInt16BE(offset + 34),
      protocol: msg.readUInt8(offset + 38),
      flowVersion: "v1",
      startTime: new Date(bootTime + first),
      endTime: new Date(bootTime + last),
    });
    offset += RECORD_SIZE;
  }
  return flows;
}

// ---- NetFlow v5 (fixed format) ----
function parseV5(msg: Buffer): ParsedFlow[] {
  const flows: ParsedFlow[] = [];
  if (msg.length < 24) return flows;
  const count = msg.readUInt16BE(2);
  const sysUptime = msg.readUInt32BE(4);
  const unixSecs = msg.readUInt32BE(8);
  const bootTime = unixSecs * 1000 - sysUptime;
  let offset = 24;
  const RECORD_SIZE = 48;
  for (let i = 0; i < count; i++) {
    if (offset + RECORD_SIZE > msg.length) break;
    const first = msg.readUInt32BE(offset + 36);
    const last = msg.readUInt32BE(offset + 40);
    flows.push({
      srcIp: ipFromBuffer(msg, offset),
      dstIp: ipFromBuffer(msg, offset + 4),
      srcNatIp: null,
      dstNatIp: null,
      packets: msg.readUInt32BE(offset + 16),
      bytes: msg.readUInt32BE(offset + 20),
      srcPort: msg.readUInt16BE(offset + 32),
      dstPort: msg.readUInt16BE(offset + 34),
      protocol: msg.readUInt8(offset + 38),
      flowVersion: "v5",
      startTime: new Date(bootTime + first),
      endTime: new Date(bootTime + last),
    });
    offset += RECORD_SIZE;
  }
  return flows;
}

// ---- NetFlow v9 / IPFIX (template based) ----
interface TemplateField {
  type: number;
  length: number;
}
type Template = TemplateField[];

// Templates are cached per exporter + observation domain so data records can be
// decoded on subsequent packets.
const templateCache = new Map<string, Template>();

function templateKey(
  exporter: string,
  domainId: number,
  templateId: number,
): string {
  return `${exporter}:${domainId}:${templateId}`;
}

function readUInt(buf: Buffer, offset: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) {
    value = value * 256 + buf[offset + i]!;
  }
  return value;
}

// Field type IDs shared by NetFlow v9 and IPFIX.
const F = {
  IN_BYTES: 1,
  IN_PKTS: 2,
  PROTOCOL: 4,
  L4_SRC_PORT: 7,
  IPV4_SRC_ADDR: 8,
  L4_DST_PORT: 11,
  IPV4_DST_ADDR: 12,
  IPV6_SRC_ADDR: 27,
  IPV6_DST_ADDR: 28,
  FIRST_SWITCHED: 22,
  LAST_SWITCHED: 21,
  FLOW_START_MS: 152,
  FLOW_END_MS: 153,
  FLOW_START_SECONDS: 150,
  FLOW_END_SECONDS: 151,
  POST_NAT_SRC: 225,
  POST_NAT_DST: 226,
  POST_NAT_SRC_IPV6: 281,
  POST_NAT_DST_IPV6: 282,
} as const;

function decodeDataRecord(
  buf: Buffer,
  offset: number,
  template: Template,
  version: string,
  bootTime: number,
  exportMs: number,
): ParsedFlow {
  const flow: ParsedFlow = {
    srcIp: "0.0.0.0",
    dstIp: "0.0.0.0",
    srcNatIp: null,
    dstNatIp: null,
    srcPort: 0,
    dstPort: 0,
    protocol: 0,
    bytes: 0,
    packets: 0,
    flowVersion: version,
    startTime: new Date(exportMs),
    endTime: new Date(exportMs),
  };
  let pos = offset;
  let firstSwitched: number | null = null;
  let lastSwitched: number | null = null;
  for (const field of template) {
    const { type, length } = field;
    switch (type) {
      case F.IN_BYTES:
        flow.bytes = readUInt(buf, pos, length);
        break;
      case F.IN_PKTS:
        flow.packets = readUInt(buf, pos, length);
        break;
      case F.PROTOCOL:
        flow.protocol = readUInt(buf, pos, length);
        break;
      case F.L4_SRC_PORT:
        flow.srcPort = readUInt(buf, pos, length);
        break;
      case F.L4_DST_PORT:
        flow.dstPort = readUInt(buf, pos, length);
        break;
      case F.IPV4_SRC_ADDR:
        flow.srcIp = ipFromBuffer(buf, pos);
        break;
      case F.IPV4_DST_ADDR:
        flow.dstIp = ipFromBuffer(buf, pos);
        break;
      case F.IPV6_SRC_ADDR:
        if (length === 16) flow.srcIp = ipFromIPv6Buffer(buf, pos);
        break;
      case F.IPV6_DST_ADDR:
        if (length === 16) flow.dstIp = ipFromIPv6Buffer(buf, pos);
        break;
      case F.POST_NAT_SRC:
        flow.srcNatIp = ipFromBuffer(buf, pos);
        break;
      case F.POST_NAT_DST:
        flow.dstNatIp = ipFromBuffer(buf, pos);
        break;
      case F.POST_NAT_SRC_IPV6:
        if (length === 16) flow.srcNatIp = ipFromIPv6Buffer(buf, pos);
        break;
      case F.POST_NAT_DST_IPV6:
        if (length === 16) flow.dstNatIp = ipFromIPv6Buffer(buf, pos);
        break;
      case F.FIRST_SWITCHED:
        firstSwitched = readUInt(buf, pos, length);
        break;
      case F.LAST_SWITCHED:
        lastSwitched = readUInt(buf, pos, length);
        break;
      case F.FLOW_START_MS:
        flow.startTime = new Date(readUInt(buf, pos, length));
        break;
      case F.FLOW_END_MS:
        flow.endTime = new Date(readUInt(buf, pos, length));
        break;
      case F.FLOW_START_SECONDS:
        flow.startTime = new Date(readUInt(buf, pos, length) * 1000);
        break;
      case F.FLOW_END_SECONDS:
        flow.endTime = new Date(readUInt(buf, pos, length) * 1000);
        break;
      default:
        break;
    }
    pos += length;
  }
  if (firstSwitched !== null && bootTime > 0) {
    flow.startTime = new Date(bootTime + firstSwitched);
  }
  if (lastSwitched !== null && bootTime > 0) {
    flow.endTime = new Date(bootTime + lastSwitched);
  }
  return flow;
}

function recordLength(template: Template): number {
  return template.reduce((sum, f) => sum + f.length, 0);
}

function parseV9(msg: Buffer, exporter: string): ParsedFlow[] {
  const flows: ParsedFlow[] = [];
  if (msg.length < 20) return flows;
  const sysUptime = msg.readUInt32BE(4);
  const unixSecs = msg.readUInt32BE(8);
  const domainId = msg.readUInt32BE(16);
  const bootTime = unixSecs * 1000 - sysUptime;
  const exportMs = unixSecs * 1000;
  let offset = 20;

  while (offset + 4 <= msg.length) {
    const flowsetId = msg.readUInt16BE(offset);
    const flowsetLength = msg.readUInt16BE(offset + 2);
    if (flowsetLength < 4 || offset + flowsetLength > msg.length) break;
    const setEnd = offset + flowsetLength;
    let pos = offset + 4;

    if (flowsetId === 0) {
      // Template flowset
      while (pos + 4 <= setEnd) {
        const templateId = msg.readUInt16BE(pos);
        const fieldCount = msg.readUInt16BE(pos + 2);
        pos += 4;
        const fields: Template = [];
        for (let i = 0; i < fieldCount && pos + 4 <= setEnd; i++) {
          fields.push({
            type: msg.readUInt16BE(pos),
            length: msg.readUInt16BE(pos + 2),
          });
          pos += 4;
        }
        templateCache.set(templateKey(exporter, domainId, templateId), fields);
      }
    } else if (flowsetId === 1) {
      // Options template — skip body, not needed for flow data.
    } else if (flowsetId >= 256) {
      const template = templateCache.get(
        templateKey(exporter, domainId, flowsetId),
      );
      if (template) {
        const recLen = recordLength(template);
        if (recLen > 0) {
          while (pos + recLen <= setEnd) {
            flows.push(
              decodeDataRecord(msg, pos, template, "v9", bootTime, exportMs),
            );
            pos += recLen;
          }
        }
      }
    }
    offset = setEnd;
  }
  return flows;
}

function parseIpfix(msg: Buffer, exporter: string): ParsedFlow[] {
  const flows: ParsedFlow[] = [];
  if (msg.length < 16) return flows;
  const exportSecs = msg.readUInt32BE(4);
  const domainId = msg.readUInt32BE(12);
  const exportMs = exportSecs * 1000;
  let offset = 16;

  while (offset + 4 <= msg.length) {
    const setId = msg.readUInt16BE(offset);
    const setLength = msg.readUInt16BE(offset + 2);
    if (setLength < 4 || offset + setLength > msg.length) break;
    const setEnd = offset + setLength;
    let pos = offset + 4;

    if (setId === 2) {
      // Template set
      while (pos + 4 <= setEnd) {
        const templateId = msg.readUInt16BE(pos);
        const fieldCount = msg.readUInt16BE(pos + 2);
        pos += 4;
        const fields: Template = [];
        for (let i = 0; i < fieldCount && pos + 4 <= setEnd; i++) {
          const type = msg.readUInt16BE(pos);
          const length = msg.readUInt16BE(pos + 2);
          pos += 4;
          // Enterprise-specific field: skip the 4-byte enterprise number.
          if (type & 0x8000) pos += 4;
          fields.push({ type: type & 0x7fff, length });
        }
        templateCache.set(templateKey(exporter, domainId, templateId), fields);
      }
    } else if (setId === 3) {
      // Options template set — skip.
    } else if (setId >= 256) {
      const template = templateCache.get(
        templateKey(exporter, domainId, setId),
      );
      if (template) {
        const recLen = recordLength(template);
        if (recLen > 0) {
          while (pos + recLen <= setEnd) {
            flows.push(
              decodeDataRecord(msg, pos, template, "ipfix", 0, exportMs),
            );
            pos += recLen;
          }
        }
      }
    }
    offset = setEnd;
  }
  return flows;
}

export function parsePacket(msg: Buffer, exporter: string): ParsedFlow[] {
  if (msg.length < 2) return [];
  const version = msg.readUInt16BE(0);
  switch (version) {
    case 1:
      return parseV1(msg);
    case 5:
      return parseV5(msg);
    case 9:
      return parseV9(msg, exporter);
    case 10:
      return parseIpfix(msg, exporter);
    default:
      return [];
  }
}

type StagedPacket = { srcAddress: string; flows: ParsedFlow[] };

export function startCollector(): void {
  const sockets = [
    { socket: dgram.createSocket("udp4"), family: "IPv4" as const, host: collectorHost() },
    {
      socket: dgram.createSocket({ type: "udp6", ipv6Only: true }),
      family: "IPv6" as const,
      host: collectorIpv6Host(),
    },
  ];
  // Decode templates at receipt time, then stage decoded data locally. This
  // avoids losing exporter template context when a pending packet is replayed.
  const spool = new DiskSpool<StagedPacket>(
    path.join(runtimeStateRoot(), "collector"),
    async (packetId, packet) => {
      await stageCollectorPackets([{ id: packetId, value: packet }]);
    },
    async (packetIds) => {
      await db.delete(collectorReceiptsTable).where(inArray(collectorReceiptsTable.id, packetIds));
    },
    stageCollectorPackets,
    {
      onQuarantine: (info) => {
        logger.warn(
          { packetId: info.id, quarantinedTo: info.quarantinedTo, bytes: info.bytes, reason: info.reason },
          "Quarantined malformed collector spool file; remaining backlog continues",
        );
      },
    },
  );
  let lastStageError = 0;
  const logStageError = (err: unknown) => {
    if (Date.now() - lastStageError > 5000) {
      lastStageError = Date.now();
      logger.error({ err }, "Failed to decode/stage flow packet; check local disk space and permissions");
    }
  };
  const batcher = new PacketBatcher<ParsedFlow>(
    (batch) => { spool.enqueue(batch); },
    { maxFlowsPerBatch: 1000, maxBufferedFlows: 4000, flushIntervalMs: 1000, onError: logStageError },
  );
  batcher.start();
  let lastDrainError = 0;
  const drain = () => void spool.drain().catch((err) => {
    // Retain staged files for retry; do not create an unbounded promise backlog
    // or flood the log while PostgreSQL is unavailable.
    if (Date.now() - lastDrainError > 10000) {
      lastDrainError = Date.now();
      logger.error({ err }, "Collector backlog retained on local disk; hourly staging will retry");
    }
  });
  const drainTimer = setInterval(drain, 100);
  drainTimer.unref();
  drain();
  // A crash between unlink and receipt cleanup can leave a receipt behind.
  // Never expire a receipt for a packet that is still waiting on disk.
  let pruning = false;
  const pruneReceipts = async () => {
    if (pruning) return;
    pruning = true;
    try {
      const stale = await db.select({ id: collectorReceiptsTable.id })
        .from(collectorReceiptsTable)
        .where(lt(collectorReceiptsTable.createdAt, new Date(Date.now() - 86400000)))
        .limit(100);
      for (const receipt of stale) {
        try {
          await access(path.join(runtimeStateRoot(), "collector", `${receipt.id}.json`));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          await db.delete(collectorReceiptsTable).where(eq(collectorReceiptsTable.id, receipt.id));
        }
      }
    } catch (err) {
      logger.warn({ err }, "Collector receipt cleanup deferred");
    } finally { pruning = false; }
  };
  setInterval(() => void pruneReceipts(), 60000).unref();

  const handleMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
    try {
      const exporter = normalizeIpAddress(rinfo.address);
      recordExporterClock(exporter, msg);
      const flows = parsePacket(msg, exporter);
      if (flows.length > 0) batcher.add(exporter, flows);
    } catch (err) {
      logStageError(err);
    }
  };

  const flushAndExit = (signal: NodeJS.Signals) => {
    batcher.stop();
    for (const { socket } of sockets) {
      try { socket.close(); } catch { /* ignore */ }
    }
    process.kill(process.pid, signal);
  };
  process.once("SIGTERM", () => flushAndExit("SIGTERM"));
  process.once("SIGINT", () => flushAndExit("SIGINT"));

  for (const { socket, family, host } of sockets) {
    socket.on("message", handleMessage);
    socket.on("error", (err) => {
      if (family === "IPv6") {
        logger.warn({ err, family }, "IPv6 collector socket unavailable; IPv4 collection continues");
      } else {
        logger.error({ err, family }, "IPv4 NetFlow collector socket error");
      }
    });
    socket.bind(collectorPort(), host, () => {
      try {
        socket.setRecvBufferSize(16 * 1024 * 1024);
        const receiveBufferBytes = socket.getRecvBufferSize();
        logger.info({ family, receiveBufferBytes }, "Collector UDP receive buffer");
        if (receiveBufferBytes < 16 * 1024 * 1024) {
          logger.warn({ family }, "UDP receive buffer was capped by the OS; review net.core.rmem_max on the collector host");
        }
      } catch (err) {
        logger.warn({ err, family }, "Unable to increase UDP receive buffer; using the OS default");
      }
      logger.info({ family, host, port: collectorPort() }, `${family} NetFlow/IPFIX collector listening (UDP)`);
    });
  }
}
