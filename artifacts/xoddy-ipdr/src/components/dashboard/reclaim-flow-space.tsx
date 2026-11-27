import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useReclaimEmptyFlowStorage, getGetDashboardStorageQueryKey,
  getGetDashboardFlowsQueryKey, getGetSystemResourcesQueryKey,
} from "@workspace/api-client-react";
import { Loader2, HardDrive } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useCurrentUser } from "@/lib/auth";

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  const power = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length);
  return `${(value / 1024 ** power).toFixed(2)} ${units[power - 1]}`;
}

function errorText(error: unknown) {
  const data = (error as { data?: { error?: unknown } })?.data;
  return typeof data?.error === "string" ? data.error
    : "Cleanup could not be confirmed. Refresh storage and check the result before trying again.";
}

export function ReclaimFlowSpace() {
  const user = useCurrentUser();
  const client = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const reclaim = useReclaimEmptyFlowStorage({ mutation: { retry: false } });
  const refresh = () => Promise.all([
    client.invalidateQueries({ queryKey: getGetDashboardStorageQueryKey() }),
    client.invalidateQueries({ queryKey: getGetDashboardFlowsQueryKey() }),
    client.invalidateQueries({ queryKey: getGetSystemResourcesQueryKey() }),
  ]);
  if (user.userType !== "admin") return null;

  const confirm = () => {
    if (reclaim.isPending) return;
    reclaim.mutate({ data: { confirmation: "RECLAIM_EMPTY_FLOW_TABLE" } }, {
      onSuccess: (result) => {
        setOpen(false);
        void refresh();
        toast({
          title: "Empty-table cleanup complete",
          description: `${bytes(result.reclaimedBytes)} reclaimed. Flow table allocation: ${bytes(result.afterBytes)}. Archives kept.`,
        });
      },
      onError: (error) => {
        // A lost HTTP response does not prove COMMIT failed.
        void refresh();
        toast({ title: "Cleanup not completed or not confirmed", description: errorText(error), variant: "destructive" });
      },
    });
  };

  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}
        disabled={reclaim.isPending} data-testid="button-reclaim-flow-space">
        {reclaim.isPending ? <Loader2 className="size-4 mr-2 animate-spin" /> : <HardDrive className="size-4 mr-2" />}
        {reclaim.isPending ? "Reclaiming…" : "Reclaim Empty Table Space"}
      </Button>
      <p className="text-xs text-muted-foreground">Only when no flow records remain. Archives are kept.</p>
      {reclaim.isSuccess && (
        <p className="text-xs text-muted-foreground" role="status">
          Last cleanup: {bytes(reclaim.data.reclaimedBytes)} reclaimed
          {" · "}{bytes(reclaim.data.beforeBytes)} → {bytes(reclaim.data.afterBytes)}
        </p>
      )}
      <Dialog open={open} onOpenChange={(next) => { if (!reclaim.isPending) setOpen(next); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reclaim empty flow-table space?</DialogTitle>
            <DialogDescription>
              This releases unused database storage only if the flow table is empty.
              The server locks and checks it before cleanup. If records remain or the table is busy,
              cleanup is refused. No flow records, archives, NAS settings, or users will be deleted.
              Hourly staging and queued packets are not deleted. Legacy database writes may briefly wait.
              A small amount of table/index storage may remain.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={reclaim.isPending}>Cancel</Button>
            <Button onClick={confirm} disabled={reclaim.isPending} data-testid="button-confirm-reclaim">
              {reclaim.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
              {reclaim.isPending ? "Checking and reclaiming…" : "Confirm Empty-Table Cleanup"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
