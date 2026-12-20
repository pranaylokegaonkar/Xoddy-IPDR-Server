export interface BatchedPacket<F> {
  srcAddress: string;
  flows: F[];
}

export interface PacketBatcherOptions {
  /** Maximum flows per flushed spool file (aligned with 1,000-flow staging chunks). */
  maxFlowsPerBatch?: number;
  /** Hard cap on total buffered flows across all exporters to bound JS memory. */
  maxBufferedFlows?: number;
  /** Maximum time flows wait in memory before flushing to local disk. */
  flushIntervalMs?: number;
  /** Error handler for timer-driven flushes. */
  onError?: (err: unknown) => void;
}

/**
 * Strictly bounded per-exporter micro-batcher.
 * Reduces tiny per-UDP-packet files by ~50x-65x across collector, routing, and
 * staging while keeping in-memory buffering small and flushing at least every
 * second (and synchronously on stop/shutdown).
 */
export class PacketBatcher<F> {
  private readonly buffers = new Map<string, F[]>();
  private totalFlows = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly maxFlowsPerBatch: number;
  private readonly maxBufferedFlows: number;
  private readonly flushIntervalMs: number;
  private readonly onError?: (err: unknown) => void;

  constructor(
    private readonly onFlush: (batch: BatchedPacket<F>) => void,
    options?: PacketBatcherOptions,
  ) {
    this.maxFlowsPerBatch = Math.max(1, options?.maxFlowsPerBatch ?? 1000);
    this.maxBufferedFlows = Math.max(this.maxFlowsPerBatch, options?.maxBufferedFlows ?? 4000);
    this.flushIntervalMs = Math.max(50, options?.flushIntervalMs ?? 1000);
    this.onError = options?.onError;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.flushAll();
      } catch (err) {
        this.onError?.(err);
      }
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.flushAll();
    } catch (err) {
      this.onError?.(err);
    }
  }

  get bufferedFlowCount(): number {
    return this.totalFlows;
  }

  add(srcAddress: string, flows: F[]): void {
    if (flows.length === 0) return;
    let bucket = this.buffers.get(srcAddress);
    if (!bucket) {
      bucket = [];
      this.buffers.set(srcAddress, bucket);
    }
    for (const flow of flows) bucket.push(flow);
    this.totalFlows += flows.length;

    while (bucket.length >= this.maxFlowsPerBatch) {
      const chunk = bucket.splice(0, this.maxFlowsPerBatch);
      this.totalFlows -= chunk.length;
      if (bucket.length === 0) this.buffers.delete(srcAddress);
      this.onFlush({ srcAddress, flows: chunk });
    }

    while (this.totalFlows >= this.maxBufferedFlows && this.buffers.size > 0) {
      this.flushLargest();
    }
  }

  flushAll(): void {
    let firstError: unknown = undefined;
    for (const [srcAddress, bucket] of [...this.buffers.entries()]) {
      while (bucket.length > 0) {
        const chunk = bucket.splice(0, this.maxFlowsPerBatch);
        this.totalFlows -= chunk.length;
        if (bucket.length === 0) this.buffers.delete(srcAddress);
        try {
          this.onFlush({ srcAddress, flows: chunk });
        } catch (err) {
          if (firstError === undefined) firstError = err;
        }
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private flushLargest(): void {
    let largestKey: string | null = null;
    let largestBucket: F[] | null = null;
    for (const [key, bucket] of this.buffers) {
      if (!largestBucket || bucket.length > largestBucket.length) {
        largestKey = key;
        largestBucket = bucket;
      }
    }
    if (!largestKey || !largestBucket || largestBucket.length === 0) return;
    const chunk = largestBucket.splice(0, this.maxFlowsPerBatch);
    this.totalFlows -= chunk.length;
    if (largestBucket.length === 0) this.buffers.delete(largestKey);
    this.onFlush({ srcAddress: largestKey, flows: chunk });
  }
}
