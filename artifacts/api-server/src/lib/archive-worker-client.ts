import type { Worker } from "node:worker_threads";

export type ArchiveWorkerResult = {
  recordCount: number; originalBytes: number; compressedBytes: number; digest: string;
};
export type ArchiveWorkerProgress = {
  phase: string; processedSourceFiles: number; totalSourceFiles: number;
  inputBytes: number; totalInputBytes: number; percent: number;
};

/** A timeout must not release the source lock while the old worker can still
 * write the same destination. Never treat a progress message as a result. */
export function waitForArchiveWorker(
  worker: Worker, timeoutMs: number,
  onProgress: (progress: ArchiveWorkerProgress) => void = () => {},
  onTimeout: (error: Error) => void = () => {},
): Promise<ArchiveWorkerResult> {
  return new Promise((resolve, reject) => {
    let settled = false, stopping = false;
    let last: ArchiveWorkerProgress | undefined;
    let exited!: () => void;
    const exit = new Promise<void>(done => { exited = done; });
    const stop = async (error: Error) => {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(timer);
      try { await worker.terminate(); }
      catch { await exit; } // Do not allow recovery until termination is confirmed.
      settled = true;
      reject(error);
    };
    const timer = setTimeout(() => {
      const duration = timeoutMs === 300_000 ? "5 minutes" : `${timeoutMs} ms`;
      const detail = last
        ? `${last.phase} (${last.processedSourceFiles}/${last.totalSourceFiles} files, ${last.inputBytes}/${last.totalInputBytes} input bytes)`
        : "worker startup";
      let error = new Error(`Direct archive worker exceeded ${duration} during ${detail}; sources retained`);
      try { onTimeout(error); }
      catch (cause) { error = new Error(`${error.message}; timeout reporting failed`, { cause }); }
      void stop(error);
    }, timeoutMs);
    worker.on("message", message => {
      if (settled || stopping) return;
      if (message?.progress) {
        const p = message.progress as ArchiveWorkerProgress;
        if (typeof p.phase !== "string" ||
          ![p.processedSourceFiles, p.totalSourceFiles, p.inputBytes, p.totalInputBytes, p.percent]
            .every(value => Number.isFinite(value) && value >= 0) ||
          p.percent > 99 || p.processedSourceFiles > p.totalSourceFiles || p.inputBytes > p.totalInputBytes) {
          void stop(new Error("Invalid archive worker progress; sources retained"));
          return;
        }
        last = p;
        try { onProgress(p); } catch (error) {
          void stop(error instanceof Error ? error : new Error("Unable to report archive progress"));
        }
      } else if (typeof message?.error === "string") {
        void stop(new Error(message.error));
      } else {
        const result = message?.result as ArchiveWorkerResult | undefined;
        if (!result || ![result.recordCount, result.originalBytes, result.compressedBytes]
          .every(value => Number.isSafeInteger(value) && value > 0) ||
          typeof result.digest !== "string" || !/^[a-f0-9]{64}$/.test(result.digest)) {
          void stop(new Error("Invalid archive worker result; sources retained"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    });
    worker.once("error", error => {
      void stop(error instanceof Error ? error : new Error("Archive worker failed; sources retained"));
    });
    worker.once("exit", code => {
      exited();
      if (!settled && !stopping) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Archive worker exited ${code} without returning a result; sources retained`));
      }
    });
  });
}
