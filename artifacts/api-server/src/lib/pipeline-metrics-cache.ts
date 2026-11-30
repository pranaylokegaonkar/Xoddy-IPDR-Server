/** Read-only statistics must not make the app depend on an archive finishing.
 * A failed or blocked refresh retains its original timestamp, never fake zeroes. */
export function createPipelineMetricsCache<T extends { updatedAt: string }>(
  read: () => Promise<T>,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
) {
  let snapshot: T | undefined;
  let failed = false;
  let refreshing: Promise<void> | undefined;
  const refresh = (): Promise<void> => refreshing ??= Promise.resolve()
    .then(read)
    .then(value => { snapshot = value; failed = false; })
    .catch(error => { failed = true; onError(error); })
    .finally(() => { refreshing = undefined; });
  return {
    refresh,
    get() {
      if (!snapshot) {
        void refresh();
        throw new Error("Staging statistics are initializing or unavailable");
      }
      const stale = failed || now() - Date.parse(snapshot.updatedAt) > 30_000;
      if (stale) void refresh();
      return {
        ...snapshot,
        stale,
        metricsError: failed
          ? "Statistics refresh failed; showing the last successful snapshot."
          : stale ? "Statistics are refreshing; showing the last successful snapshot." : null,
      };
    },
  };
}
