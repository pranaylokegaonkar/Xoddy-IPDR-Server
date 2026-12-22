import React, { useEffect, useState } from "react";
import type { CompressionStatus } from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { CheckCircle2, FileClock, Loader2 } from "lucide-react";
import { format, parseISO } from "date-fns";
import { getToken } from "@/lib/token";

type CompressionStatusWithNas = CompressionStatus & {
  currentNasName?: string | null;
  currentNasIp?: string | null;
};

interface RecentArchiveItem {
  id: number;
  fileName: string;
  nasName: string | null;
  nasIp: string | null;
  periodStart: string;
  periodEnd: string;
  createdAt: string;
}

interface LastArchiveLogsDialogProps {
  status: CompressionStatusWithNas | undefined;
}

const RECENT_ARCHIVES_QUERY_KEY = ["archives", "recent-10"] as const;

function formatPeriod(startIso: string | null | undefined, endIso: string | null | undefined): string {
  if (!startIso || !endIso) return "—";
  return `${format(parseISO(startIso), "MMM d, HH:mm")} – ${format(parseISO(endIso), "HH:mm")}`;
}

export function LastArchiveLogsDialog({ status }: LastArchiveLogsDialogProps) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const isRunning = !!status?.running;

  const { data: recentArchives = [], isLoading, isError, refetch } = useQuery<RecentArchiveItem[]>({
    queryKey: RECENT_ARCHIVES_QUERY_KEY,
    enabled: open,
    refetchInterval: open ? (isRunning ? 2000 : 5000) : false,
    queryFn: async () => {
      const res = await fetch(`${import.meta.env.BASE_URL}api/archives/recent`, {
        headers: { Authorization: `Bearer ${getToken() ?? ""}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error(`Failed to load recent archives (${res.status})`);
      return res.json();
    },
  });

  useEffect(() => {
    if (!open) return;
    void queryClient.invalidateQueries({ queryKey: RECENT_ARCHIVES_QUERY_KEY });
  }, [open, status?.running, status?.completedCount, queryClient]);

  const activePercent = Math.min(100, Math.max(0, Math.floor(status?.progressPercent ?? 0)));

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
      <DialogContent className="max-w-xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isRunning ? (
              <Loader2 className="size-4 text-primary animate-spin" />
            ) : (
              <FileClock className="size-4 text-primary" />
            )}
            Last 10 Archive Logs
          </DialogTitle>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-3 pr-1">
          {isRunning && status && (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Loader2 className="size-4 text-primary animate-spin shrink-0" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">
                      {status.currentNasName ?? status.currentFileName ?? "Archiving…"}
                    </p>
                    <p className="text-xs font-mono text-muted-foreground truncate">
                      {status.currentNasIp ?? "—"}
                    </p>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs text-muted-foreground">
                    {formatPeriod(status.currentPeriodStart, status.currentPeriodEnd)}
                  </p>
                  <p className="text-xs font-semibold text-primary tabular-nums">{activePercent}%</p>
                </div>
              </div>
              <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-500"
                  style={{ width: `${Math.max(2, activePercent)}%` }}
                />
              </div>
            </div>
          )}

          {isLoading ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              Loading…
            </div>
          ) : isError ? (
            <div className="py-8 text-center space-y-2">
              <p className="text-sm text-destructive">Could not load archive logs.</p>
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                Try again
              </Button>
            </div>
          ) : recentArchives.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No completed archives yet.
            </div>
          ) : (
            <div className="divide-y rounded-lg border border-border overflow-hidden">
              {recentArchives.map((archive) => (
                <div
                  key={archive.id}
                  className="px-3.5 py-2.5 bg-background flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">
                        {archive.nasName ?? "All"}
                      </p>
                      <p className="text-xs font-mono text-muted-foreground truncate">
                        {archive.nasIp ?? "—"}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs text-muted-foreground whitespace-nowrap shrink-0">
                    {formatPeriod(archive.periodStart, archive.periodEnd)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
