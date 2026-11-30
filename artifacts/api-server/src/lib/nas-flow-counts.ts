import { getPipelineMetrics } from "./pipeline-metrics";

type NasMetrics = { stale: boolean; nasCounts: Array<{ nasId: number; count: number }> };
export const nasMetricsReader: { read: () => Promise<NasMetrics> } = { read: getPipelineMetrics };

/** Device configuration remains readable when staging is busy or unavailable. */
export async function flowCountsByNas(
  nasIds: number[],
  readMetrics: () => Promise<NasMetrics> = nasMetricsReader.read,
): Promise<Map<number, number | null>> {
  const result = new Map<number, number | null>(nasIds.map(id => [id, null]));
  if (!nasIds.length) return result;
  try {
    const metrics = await readMetrics();
    if (metrics.stale) return result;
    const counts = new Map(metrics.nasCounts.map(nas => [nas.nasId, nas.count]));
    for (const id of nasIds) result.set(id, counts.get(id) ?? 0);
  } catch {
    // Unknown is explicit in the response, not silently converted into zero.
    // The statistics refresh logs its own failure; NAS reads must still work.
  }
  return result;
}
