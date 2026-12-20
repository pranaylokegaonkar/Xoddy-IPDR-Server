import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, opendir, readFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

export interface QuarantineInfo {
  id: string;
  file: string;
  quarantinedTo: string;
  reason: string;
  bytes: number;
}

export interface DiskSpoolOptions {
  quarantineDir?: string;
  onQuarantine?: (info: QuarantineInfo) => void;
}

/**
 * Disk-backed, single-consumer queue. The callback must commit idempotently:
 * a crash after its commit but before unlink can replay the same item.
 * No array of pending packets or database promises is kept in the JS heap.
 */
export class DiskSpool<T> {
  private draining = false;
  private readonly quarantineDir: string;
  private readonly onQuarantine?: (info: QuarantineInfo) => void;

  constructor(
    private readonly directory: string,
    private readonly consume: (id: string, value: T) => Promise<void>,
    private readonly afterRemove?: (ids: string[]) => Promise<void>,
    private readonly consumeBatch?: (items: { id: string; value: T }[]) => Promise<void>,
    options?: DiskSpoolOptions,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.quarantineDir = options?.quarantineDir ?? path.join(directory, "quarantine");
    this.onQuarantine = options?.onQuarantine;
  }

  enqueue(value: T): string {
    const id = randomUUID();
    const pending = path.join(this.directory, `${id}.tmp`);
    const ready = path.join(this.directory, `${id}.json`);
    // Synchronous staging deliberately bounds receive-side JS memory. These
    // small local writes must never target a slow Windows/SMB archive share.
    try {
      writeFileSync(pending, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      renameSync(pending, ready);
    } catch (err) {
      try { unlinkSync(pending); } catch { /* best-effort cleanup of incomplete .tmp */ }
      throw err;
    }
    return id;
  }

  private async quarantineFile(name: string, file: string, bytes: number, reason: string): Promise<void> {
    await mkdir(this.quarantineDir, { recursive: true, mode: 0o700 });
    const quarantinedTo = path.join(this.quarantineDir, name);
    try {
      await rename(file, quarantinedTo);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      this.onQuarantine?.({
        id: name.slice(0, -5),
        file,
        quarantinedTo,
        reason,
        bytes,
      });
    } catch {
      // Never let a logging callback block queue recovery.
    }
  }

  async drain(limit = 64): Promise<number> {
    if (this.draining) return 0;
    this.draining = true;
    let processed = 0;
    try {
      const batch: { id: string; value: T; file: string }[] = [];
      let bytes = 0;
      let quarantined = 0;
      const directory = await opendir(this.directory);
      for await (const entry of directory) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const file = path.join(this.directory, entry.name);
        let text: string;
        try {
          text = await readFile(file, "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        const fileBytes = Buffer.byteLength(text);
        if (fileBytes === 0) {
          await this.quarantineFile(entry.name, file, 0, "Empty (0-byte) spool file");
          quarantined++;
          if (quarantined >= limit) break;
          continue;
        }
        let parsed: T;
        try {
          parsed = JSON.parse(text) as T;
        } catch (err) {
          if (err instanceof SyntaxError) {
            await this.quarantineFile(entry.name, file, fileBytes, err.message);
            quarantined++;
            if (quarantined >= limit) break;
            continue;
          }
          throw err;
        }
        bytes += fileBytes;
        batch.push({ id: entry.name.slice(0, -5), value: parsed, file });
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
