import * as React from "react";

export function ArchiveFailureNotice({ message, running }: { message: string | null; running: boolean }) {
  if (!message) return null;
  return (
    <div className="px-8 pb-4">
      <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
        <p className="font-semibold">Archive processing needs attention</p>
        <p className="mt-1 break-words">{message}</p>
        <p className="mt-2 text-xs text-muted-foreground">
          Source cleanup requires a verified archive. Do not remove staging files to clear this error.
          {running
            ? " Wait for the current operation to finish before retrying."
            : " Automatic retries use a cooldown. After correcting the cause, Compress Now retries the same frozen batch."}
        </p>
      </div>
    </div>
  );
}
