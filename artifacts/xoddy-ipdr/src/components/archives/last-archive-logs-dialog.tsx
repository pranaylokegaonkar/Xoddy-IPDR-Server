import React, { useEffect, useState } from "react";
import {
  useGetArchiveLogs,
  getGetArchiveLogsQueryKey,
  type CompressionStatus,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertTriangle,
  CheckCircle2,
  FileClock,
  Loader2,
} from "lucide-react";
import { format, parseISO } from "date-fns";

interface LastArchiveLogsDialogProps {
  status: CompressionStatus | undefined;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

export function LastArchiveLogsDialog({ status }: LastArchiveLogsDialogProps) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const isRunning = !!status?.running;

  const { data, isLoading, isError, refetch } = useGetArchiveLogs(
    { page: 1, pageSize: 10 },
    {
      query: {
        queryKey: getGetArchiveLogsQueryKey({ page: 1, pageSize: 10 }),
        enabled: open,
        refetchInterval: open ? (isRunning ? 2000 : 5000) : false,
      },
    },
  );

  // Refresh the last 10 list as soon as a compression run finishes or completes another part.
  useEffect(() => {
    if (!open) return;
    void queryClient.invalidateQueries({
      queryKey: getGetArchiveLogsQueryKey({ page: 1, pageSize: 10 }),
    });
  }, [open, status?.running, status?.completedCount, queryClient]);

  const logs = data?.items ?? [];

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="outline"
          className={isRunning ? "border-primary/50 bg-primary/5 text-primary hover:bg-primary/10" : undefined}
        >
          {isRunning ? (
            <Loader2 className="size-4 mr-2 animate-spin" />
          ) : (
            <FileClock className="size-4 mr-2" />
          )}
          Last 10 Archive Logs
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isRunning ? (
              <Loader2 className="size-4 text-primary animate-spin" />
            ) : (
              <FileClock className="size-4 text-primary" />
            )}
            Last 10 Archive Logs
          </DialogTitle>
          <DialogDescription>
            Live compression progress and the 10 most recent archive log entries.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-3 pr-1">
          {isRunning && status && (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <Loader2 className="size-4 text-primary animate-spin shrink-0" />
                  <span className="text-sm font-medium">Compressing</span>
                  <span className="font-mono text-xs text-primary truncate">
                    {status.currentFileName ?? "preparing…"}
                  </span>
                </div>
                <Badge variant="outline" className="border-primary/40 bg-primary/10 text-primary text-xs tabular-nums">
                  {status.progressPercent != null ? `${Math.floor(status.progressPercent)}%` : "Running"}
                </Badge>
              </div>
              <div className="mt-2 flex items-center justify-between gap-3 flex-wrap text-xs text-muted-foreground tabular-nums">
                <span>
                  {status.currentPeriodStart && status.currentPeriodEnd
                    ? `${format(parseISO(status.currentPeriodStart), "MMM d HH:mm")} – ${format(parseISO(status.currentPeriodEnd), "HH:mm")}`
                    : "Current archive batch"}
                </span>
                <div className="flex items-center gap-3 flex-wrap">
                  <span>
                    Started{" "}
                    <span className="font-medium text-foreground">
                      {status.elapsedSeconds != null ? `${formatDuration(status.elapsedSeconds)} ago` : "just now"}
                    </span>
                  </span>
                  <span>
                    Remaining{" "}
                    <span className="font-medium text-foreground">
                      {status.etaSeconds != null ? `~${formatDuration(status.etaSeconds)}` : "estimating…"}
                    </span>
                  </span>
                  <span>
                    <span className="font-medium text-foreground">{status.completedCount}</span> completed
                  </span>
                </div>
              </div>
              <div className="mt-3 h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-500"
                  style={{ width: `${Math.min(100, Math.max(2, status.progressPercent ?? 0))}%` }}
                />
              </div>
            </div>
          )}

          {!isRunning && status?.finishedAt && status.completedCount > 0 && (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/60 dark:bg-emerald-950/30 p-3.5">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-4 shrink-0" />
                  <span className="text-sm font-medium">
                    Compression complete ({status.completedCount} archive{status.completedCount === 1 ? "" : "s"})
                  </span>
                </div>
                <span className="text-xs text-muted-foreground">
                  {format(parseISO(status.finishedAt), "MMM d, yyyy HH:mm:ss")}
                </span>
              </div>
              <div className="mt-2.5 h-2 w-full rounded-full bg-emerald-100 dark:bg-emerald-950 overflow-hidden">
                <div className="h-full w-full rounded-full bg-emerald-500" />
              </div>
            </div>
          )}

          {isLoading ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              Loading archive logs…
            </div>
          ) : isError ? (
            <div className="py-8 text-center space-y-2">
              <p className="text-sm text-destructive">Could not load archive logs.</p>
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                Try again
              </Button>
            </div>
          ) : logs.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No archive activity recorded yet.
            </div>
          ) : (
            <div className="divide-y rounded-lg border border-border overflow-hidden">
              {logs.map((log) => {
                const isErrorLevel = log.level === "error";
                const isWarningLevel = log.level === "warning";
                return (
                  <div key={log.id} className="p-3 bg-background hover:bg-muted/30 transition-colors">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        {isErrorLevel ? (
                          <AlertTriangle className="size-4 text-destructive shrink-0 mt-0.5" />
                        ) : isWarningLevel ? (
                          <AlertTriangle className="size-4 text-amber-500 shrink-0 mt-0.5" />
                        ) : (
                          <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 space-y-0.5">
                          <p className="text-sm text-foreground break-words">{log.message}</p>
                          {log.detail && (
                            <p className="text-xs text-muted-foreground break-words">{log.detail}</p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {format(parseISO(log.createdAt), "MMM d, yyyy HH:mm:ss")}
                          </p>
                        </div>
                      </div>
                      <Badge
                        variant={isErrorLevel ? "destructive" : "outline"}
                        className={
                          isErrorLevel
                            ? "text-[11px] shrink-0"
                            : isWarningLevel
                              ? "text-[11px] shrink-0 border-amber-500 text-amber-600"
                              : "text-[11px] shrink-0 border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400"
                        }
                      >
                        {isErrorLevel ? "Error" : isWarningLevel ? "Warning" : "Complete"}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
