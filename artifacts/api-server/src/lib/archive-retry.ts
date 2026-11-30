/** Cool down failed frozen manifests without changing their identity or sources.
 * This is an in-process scheduling hint, not authority to clean up any data. */
export class ArchiveRetryState {
  private failures = new Map<string, { attempts: number; retryAt: number; message: string }>();
  constructor(private readonly now: () => number = () => Date.now()) {}
  has(id: string) { return this.failures.has(id); }
  ready(id: string, manualRetry = false) {
    return manualRetry || (this.failures.get(id)?.retryAt ?? 0) <= this.now();
  }
  fail(id: string, message: string) {
    const attempts = (this.failures.get(id)?.attempts ?? 0) + 1;
    const delay = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(attempts - 1, 4));
    this.failures.set(id, { attempts, retryAt: this.now() + delay, message });
  }
  clear(id: string) { this.failures.delete(id); }
  retain(ids: Set<string>) {
    for (const id of this.failures.keys()) if (!ids.has(id)) this.failures.delete(id);
  }
  messages() {
    return [...this.failures.values()].map(failure =>
      `${failure.message}. Automatic retry after ${new Date(failure.retryAt).toISOString()}`);
  }
}
