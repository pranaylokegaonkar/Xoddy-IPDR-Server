let tail: Promise<void> = Promise.resolve();
// A NAS deletion freezes only routed files. Pause routing (not UDP receipt)
// briefly while freezing so no publication marker can point into moved files.
export async function withRoutingFiles<T>(work: () => Promise<T>): Promise<T> {
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}
