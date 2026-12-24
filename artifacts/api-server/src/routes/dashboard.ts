import { Router, type IRouter } from "express";
import os from "node:os";
import { statfs, readFile } from "node:fs/promises";
import { sql, eq, desc } from "drizzle-orm";
import {
  db,
  flowRecordsTable,
  nasDevicesTable,
  notificationsTable,
  flowArchivesTable,
} from "@workspace/db";
import { nasStatus } from "../lib/serializers";
import { collectorPort } from "../lib/collector";
import { CpuUsageSampler } from "../lib/cpu-usage";
import { getDiskDayAverage } from "../lib/disk-day-average";
import { ipNetworkLookup, parseNetworkIps } from "../lib/ip-network";
import { getDashboardFlowMetrics } from "../lib/dashboard-flows";
import { GetDashboardFlowsResponse, GetDashboardSummaryResponse, GetDashboardStorageResponse } from "@workspace/api-zod";
import { GetPipelineStatsResponse } from "@workspace/api-zod";
import { getPipelineMetrics } from "../lib/pipeline-metrics";
import { analyzePipelineTalkers } from "../lib/pipeline-top-talkers";

const router: IRouter = Router();
const cpuSampler = new CpuUsageSampler();

router.get("/dashboard/pipeline", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  try { res.json(GetPipelineStatsResponse.parse(await getPipelineMetrics())); }
  catch (error) {
    req.log.warn({ err: error }, "Pipeline metrics unavailable");
    res.status(503).json({ error: "Staging statistics are initializing or unavailable. Retry shortly." });
  }
});

router.get("/dashboard/storage", async (_req, res) => {
  // Only archive metadata is scanned. PostgreSQL relation sizing uses filesystem
  // metadata rather than scanning the growing live-flow table.
  const [storage] = await db.select({
      archiveBytes: sql<string>`coalesce(sum(${flowArchivesTable.compressedBytes}), 0)`,
      currentBytes: sql<string>`pg_total_relation_size('flow_records'::regclass)`,
    }).from(flowArchivesTable);
  res.setHeader("Cache-Control", "no-store");
  res.json(GetDashboardStorageResponse.parse({
    archiveBytes: Number(storage.archiveBytes),
    currentBytes: Number(storage.currentBytes),
  }));
});

router.get("/dashboard/flows", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(GetDashboardFlowsResponse.parse(await getDashboardFlowMetrics()));
  } catch (error) {
    req.log.warn({ err: error }, "Dashboard flow metrics unavailable");
    res.status(503).json({ error: "Flow statistics could not be read within the database deadline. Retry shortly." });
  }
});

router.get("/dashboard/top-talkers", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const rows = await analyzePipelineTalkers();
    res.json(rows.map((row) => ({ ...row, ...ipNetworkLookup.get(row.ip) })));
  } catch (error) {
    req.log.warn({ err: error }, "On-demand archive/staging analysis unavailable");
    res.status(503).json({ error: error instanceof Error ? error.message : "Traffic analysis unavailable. No partial results returned." });
  }
});

router.get("/dashboard/ip-networks", (req, res) => {
  const ips = parseNetworkIps(req.query.ips);
  if (!ips) {
    res.status(400).json({ error: "Provide up to ten valid IP addresses." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(ips.map((ip) => ({ ip, ...ipNetworkLookup.get(ip) })));
});

router.get("/dashboard/summary", async (_req, res) => {
  const [nasRows, [unread]] =
    await Promise.all([
      db.select().from(nasDevicesTable),
      db
        .select({ c: sql<number>`cast(count(*) as int)` })
        .from(notificationsTable)
        .where(eq(notificationsTable.read, false)),
    ]);

  let activeNas = 0;
  let inactiveNas = 0;
  for (const n of nasRows) {
    if (nasStatus(n) === "active") activeNas += 1;
    else inactiveNas += 1;
  }

  res.setHeader("Cache-Control", "no-store");
  res.json(GetDashboardSummaryResponse.parse({
    totalNas: nasRows.length,
    activeNas,
    inactiveNas,
    unreadNotifications: unread?.c ?? 0,
    collectorPort: collectorPort(),
  }));
});

// Read accurate memory figures from /proc/meminfo when available (Linux):
// MemAvailable reflects memory actually reclaimable for new work, so it matches
// what `free -h` reports far better than os.freemem() (which excludes cache and
// makes "used" look alarmingly high). Falls back to os.* on non-Linux hosts.
async function readMemory(): Promise<{
  total: number;
  used: number;
  free: number;
}> {
  try {
    const text = await readFile("/proc/meminfo", "utf8");
    const kb = (key: string) => {
      const m = text.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"));
      return m ? Number(m[1]) * 1024 : null;
    };
    const total = kb("MemTotal");
    const available = kb("MemAvailable");
    if (total != null && available != null) {
      const free = Math.min(available, total);
      return { total, used: total - free, free };
    }
  } catch {
    // fall through to os.* below
  }
  const total = os.totalmem();
  const free = os.freemem();
  return { total, used: total - free, free };
}

router.get("/dashboard/system-resources", async (_req, res) => {
  // Disk usage of the filesystem hosting the running app (its data dir). statfs
  // is available in Node 18.15+/19.6+ (Node 24 here). "free" uses bavail (space
  // available to unprivileged processes, matching `df`'s Avail column).
  const [disk, memory, cpu] = await Promise.all([
    (async () => {
      try {
        const s = await statfs(process.cwd());
        const total = s.blocks * s.bsize;
        const free = s.bavail * s.bsize;
        const used = total - s.bfree * s.bsize;
        return { total, used, free };
      } catch {
        return { total: 0, used: 0, free: 0 };
      }
    })(),
    readMemory(),
    cpuSampler.read().catch((err) => {
      _req.log.warn({ err }, "CPU utilization sample failed");
      return null;
    }),
  ]);

  // Percent over used+free (not total) so it matches `df`'s Use% column: on a
  // filesystem with root-reserved blocks, total > used+free, and `df` reports
  // used/(used+avail). For memory used+free === total, so this is equivalent.
  const withPercent = (r: { total: number; used: number; free: number }) => {
    const denom = r.used + r.free;
    return { ...r, percent: denom > 0 ? (r.used / denom) * 100 : 0 };
  };

  res.setHeader("Cache-Control", "no-store");
  res.json({ disk: withPercent(disk), memory: withPercent(memory), cpu, diskDayAverage: getDiskDayAverage() });
});

export default router;
