import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { opendir, readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * Disk-backed, single-consumer queue. The callback must commit idempotently:
 * a crash after its commit but before unlink can replay the same item.
 * No array of pending packets or database promises is kept in the JS heap.
 */
export class DiskSpool<T> {
  private draining = false;
  constructor(
    private readonly directory: string,
    private readonly consume: (id: string, value: T) => Promise<void>,
    private readonly afterRemove?: (ids: string[]) => Promise<void>,
    private readonly consumeBatch?: (items: { id: string; value: T }[]) => Promise<void>,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  enqueue(value: T): string {
    const id = randomUUID();
    const pending = path.join(this.directory, `${id}.tmp`);
    const ready = path.join(this.directory, `${id}.json`);
    // Synchronous staging deliberately bounds receive-side JS memory. These
    // small local writes must never target a slow Windows/SMB archive share.
    writeFileSync(pending, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(pending, ready);
    return id;
  }

  async drain(limit = 64): Promise<number> {
    if (this.draining) return 0;
    this.draining = true;
    let processed = 0;
    try {
      const batch: { id: string; value: T; file: string }[] = [];
      let bytes = 0;
      const directory = await opendir(this.directory);
      for await (const entry of directory) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const file = path.join(this.directory, entry.name);
        const text = await readFile(file, "utf8");
        bytes += Buffer.byteLength(text);
        batch.push({ id: entry.name.slice(0, -5), value: JSON.parse(text) as T, file });
        if (batch.length >= limit || bytes >= 8 * 1024 * 1024) break;
      }
      if (batch.length === 0) return 0;
      if (this.consumeBatch) await this.consumeBatch(batch);
      else for (const item of batch) await this.consume(item.id, item.value);
      for (const item of batch) { await unlink(item.file); processed++; }
      await this.afterRemove?.(batch.map((item) => item.id));
      return processed;
    } finally {
      this.draining = false;
    }
  }
}
