import React, { useState, useEffect, useRef } from "react";
import { useGetNasList, getGetNasListQueryKey, useCreateNas, useUpdateNas, useDeleteNas, useDeleteNasFlows, useDeleteAllNasFlows, useSetNasStatus, useGetNasConfig, getGetNasConfigQueryKey, useGetNasFlowDeletionStatus, getGetNasFlowDeletionStatusQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Plus, Server, Edit, Trash2, Code, Terminal, CheckCircle2, XCircle, Copy, Eraser, Loader2, Search, X } from "lucide-react";
import { formatDistanceToNow, parseISO } from "date-fns";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

export default function NasList() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  
  const { data: nasList, isLoading, isError, isFetching, refetch } = useGetNasList({
    query: { queryKey: getGetNasListQueryKey(), retry: false, refetchInterval: 10_000 },
  });
  
  const setStatus = useSetNasStatus();
  const updateNas = useUpdateNas();
  const deleteNas = useDeleteNas();
  const deleteNasFlows = useDeleteNasFlows();
  const deleteAllNasFlows = useDeleteAllNasFlows();
  
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [selectedNasId, setSelectedNasId] = useState<number | null>(null);
  const [ipv6SetupNas, setIpv6SetupNas] = useState<{ id: number; name: string; ipv6Address: string | null } | null>(null);
  const [nameFilter, setNameFilter] = useState("");
  const [ipFilter, setIpFilter] = useState("");
  const [versionFilter, setVersionFilter] = useState<string>("all");

  const hasActiveFilters = nameFilter.trim() !== "" || ipFilter.trim() !== "" || versionFilter !== "all";
  const clearFilters = () => {
    setNameFilter("");
    setIpFilter("");
    setVersionFilter("all");
  };
  const copyIp = async (ip: string, label: "IPv4" | "IPv6") => {
    try {
      await navigator.clipboard.writeText(ip);
      toast({ title: `Copied ${label} address`, description: ip });
    } catch {
      toast({ title: "Copy failed", description: "Unable to write to clipboard.", variant: "destructive" });
    }
  };
  const toggleNasIpv6 = (nas: { id: number; name: string; ipv6Enabled: boolean; ipv6Address: string | null }) => {
    if (!nas.ipv6Enabled) {
      setIpv6SetupNas(nas);
      return;
    }
    updateNas.mutate({ id: nas.id, data: { ipv6Enabled: false } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
        queryClient.invalidateQueries({ queryKey: getGetNasConfigQueryKey(nas.id) });
        toast({ title: "IPv6 disabled", description: `IPv6 export disabled for ${nas.name}. The saved IPv6 address is retained.` });
      },
      onError: (error) => toast({ title: "Could not disable IPv6", description: error.message, variant: "destructive" }),
    });
  };
  const filteredNasList = (nasList ?? []).filter((nas) => {
    const nameQuery = nameFilter.trim().toLowerCase();
    const ipQuery = ipFilter.trim().toLowerCase();
    if (nameQuery && !nas.name.toLowerCase().includes(nameQuery)) return false;
    if (ipQuery && !nas.ipAddress.toLowerCase().includes(ipQuery) && !(nas.ipv6Address ?? "").toLowerCase().includes(ipQuery)) return false;
    if (versionFilter !== "all" && nas.flowVersion.toLowerCase() !== versionFilter.toLowerCase()) return false;
    return true;
  });

  // Flow-data delete dialog: pick scope (unarchived only vs everything) per NAS.
  const [flowDeleteNas, setFlowDeleteNas] = useState<{ id: number; name: string } | null>(null);
  const [flowDeleteScope, setFlowDeleteScope] = useState<"unarchived" | "all">("unarchived");

  // Live status of an in-progress unarchived-flow deletion for one NAS. Poll fast
  // while running, slow once done (the banner lingers briefly at 100%).
  const [deletingNasId, setDeletingNasId] = useState<number | null>(() => {
    try {
      const id = Number(sessionStorage.getItem("nas-flow-deletion"));
      return Number.isInteger(id) && id > 0 ? id : null;
    } catch { return null; }
  });
  const { data: deletionStatus } = useGetNasFlowDeletionStatus(deletingNasId ?? 0, {
    query: {
      queryKey: getGetNasFlowDeletionStatusQueryKey(deletingNasId ?? 0),
      enabled: deletingNasId != null,
      refetchInterval: (query) =>
        (query.state.data as { running?: boolean } | undefined)?.running ? 1500 : false,
      retry: false,
    },
  });

  // Fire the completion toast + refresh exactly once when a run finishes.
  const wasDeleting = useRef(deletingNasId != null);
  useEffect(() => {
    if (deletingNasId == null || !deletionStatus) return;
    if (wasDeleting.current && !deletionStatus.running) {
      wasDeleting.current = false;
      queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
      try { sessionStorage.removeItem("nas-flow-deletion"); } catch { /* Storage can be blocked. */ }
      if (deletionStatus.lastError || !deletionStatus.startedAt) {
        toast({ title: "Deletion not confirmed", description: deletionStatus.lastError || "No saved deletion status. Check remaining records.", variant: "destructive" });
        return; // Keep the warning visible; never display a success timer.
      } else {
        toast({
          title: deletionStatus.scope === "all" ? "All flow data deleted" : "Unarchived data deleted",
          description: `${deletionStatus.deletedCount.toLocaleString()} record(s) removed.`,
        });
      }
      const t = setTimeout(() => setDeletingNasId(null), 2500);
      return () => clearTimeout(t);
    }
    if (deletionStatus.running) wasDeleting.current = true;
    return;
  }, [deletionStatus, deletingNasId, queryClient, toast]);

  const formatDuration = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
    if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
    return `${sec}s`;
  };

  const deletingNas = nasList?.find((n) => n.id === deletingNasId);

  const handleToggleStatus = (id: number, enabled: boolean) => {
    setStatus.mutate(
      { id, data: { enabled } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
          toast({ title: enabled ? "NAS Enabled" : "NAS Disabled" });
        },
        onError: (err: any) => {
          toast({ title: "Error", description: err.message, variant: "destructive" });
        }
      }
    );
  };

  const handleDelete = (id: number) => {
    if (confirm("Are you sure you want to delete this NAS?")) {
      deleteNas.mutate(
        { id },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
            toast({ title: "NAS Deleted" });
          },
          onError: (err: any) => {
            toast({ title: "Error", description: err.message, variant: "destructive" });
          }
        }
      );
    }
  };

  const openFlowDelete = (nas: { id: number; name: string }) => {
    setFlowDeleteScope("unarchived");
    setFlowDeleteNas({ id: nas.id, name: nas.name });
  };

  const confirmFlowDelete = () => {
    if (!flowDeleteNas) return;
    const { id } = flowDeleteNas;
    const mutation = flowDeleteScope === "all" ? deleteAllNasFlows : deleteNasFlows;
    mutation.mutate(
      { id },
      {
        onSuccess: () => {
          // Clear any stale cached status from a prior run of this NAS so the
          // poller starts fresh, then begin polling for live progress.
          queryClient.removeQueries({ queryKey: getGetNasFlowDeletionStatusQueryKey(id) });
          wasDeleting.current = true;
          try { sessionStorage.setItem("nas-flow-deletion", String(id)); } catch { /* Storage can be blocked. */ }
          setDeletingNasId(id);
          setFlowDeleteNas(null);
        },
        onError: (err: any) => {
          toast({ title: "Error", description: err.message, variant: "destructive" });
        },
      },
    );
  };

  const openConfig = (id: number) => {
    setSelectedNasId(id);
    setIsConfigOpen(true);
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="flex items-center justify-between px-8 pt-8 pb-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight font-sans">NAS Devices</h1>
          <p className="text-muted-foreground text-sm mt-1">Manage routers sending NetFlow/IPFIX data. Staged counts show pending new flows, not archives or legacy database originals.</p>
        </div>
        <Button onClick={() => { setSelectedNasId(null); setIsFormOpen(true); }}>
          <Plus className="size-4 mr-2" /> Add NAS
        </Button>
      </div>

      {deletingNasId != null && deletionStatus && (
        <div className="px-8 pb-4">
          <Card className="border-amber-500/30 bg-amber-500/5 shadow-sm">
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <Loader2 className="size-4 text-amber-600 animate-spin shrink-0" />
                  <span className="text-sm font-medium">
                    {deletionStatus.running
                      ? (deletionStatus.scope === "all" ? "Deleting all flow data" : "Deleting unarchived data")
                      : (deletionStatus.lastError || !deletionStatus.startedAt ? "Deletion failed / status unknown" : "Deletion complete")}
                  </span>
                  <span className="font-mono text-xs text-amber-700 truncate">
                    {deletingNas?.name ?? `NAS #${deletingNasId}`}
                  </span>
                </div>
                <div className="flex items-center gap-4 text-xs text-muted-foreground tabular-nums">
                  <span>
                    Started{" "}
                    <span className="font-medium text-foreground">
                      {deletionStatus.elapsedSeconds != null ? `${formatDuration(deletionStatus.elapsedSeconds)} ago` : "just now"}
                    </span>
                  </span>
                  <span>
                    Remaining{" "}
                    <span className="font-medium text-foreground">
                      {deletionStatus.etaSeconds != null ? `~${formatDuration(deletionStatus.etaSeconds)}` : (deletionStatus.running ? "estimating…" : "—")}
                    </span>
                  </span>
                  <span>
                    <span className="font-medium text-foreground">{deletionStatus.deletedCount.toLocaleString()}</span>
                    {" / "}
                    {deletionStatus.totalCount.toLocaleString()} deleted
                  </span>
                  <span className="font-medium text-foreground">
                    {deletionStatus.progressPercent != null ? `${deletionStatus.progressPercent}%` : "0%"}
                  </span>
                </div>
              </div>
              {deletionStatus.lastError && (
                <div className="mt-2 flex items-start justify-between gap-3">
                  <p role="alert" className="text-sm text-destructive">{deletionStatus.lastError}</p>
                  <Button size="sm" variant="outline" onClick={() => setDeletingNasId(null)}>Dismiss</Button>
                </div>
              )}
              <div className="mt-3 h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-amber-500 transition-all duration-500"
                  style={{ width: `${Math.min(100, Math.max(2, deletionStatus.progressPercent ?? 0))}%` }}
                />
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <div className="flex-1 overflow-auto px-8 pb-8">
        {isError ? (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
            <p>Unable to refresh NAS devices.{nasList ? " Showing the last loaded device details." : " Please retry; this does not mean your devices were deleted."}</p>
            <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>Retry</Button>
          </div>
        ) : nasList?.some(nas => nas.flowCount == null) && (
          <div role="status" className="mb-4 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
            NAS device details are available. Current staged-flow counts are unavailable while statistics refresh; they are not zero. This page retries automatically.
          </div>
        )}
        <Card className="shadow-sm border-border">
          <CardContent className="p-0">
            <Table>
              <TableHeader className="bg-muted/30">
                <TableRow>
                  <TableHead className="font-mono text-xs">Status</TableHead>
                  <TableHead className="font-mono text-xs">Name</TableHead>
                  <TableHead className="font-mono text-xs">IP Address</TableHead>
                  <TableHead className="font-mono text-xs">Version</TableHead>
                  <TableHead className="font-mono text-xs">Last Seen</TableHead>
                  <TableHead className="font-mono text-xs">Staged Flows</TableHead>
                  <TableHead className="font-mono text-xs text-right">Actions</TableHead>
                </TableRow>
                <TableRow className="bg-muted/10 hover:bg-muted/10">
                  <TableHead className="py-2" />
                  <TableHead className="py-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                      <Input
                        value={nameFilter}
                        onChange={(e) => setNameFilter(e.target.value)}
                        placeholder="Name..."
                        aria-label="Filter by Name"
                        className="h-8 pl-8 text-xs font-normal bg-background"
                        data-testid="filter-nas-name"
                      />
                    </div>
                  </TableHead>
                  <TableHead className="py-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                      <Input
                        value={ipFilter}
                        onChange={(e) => setIpFilter(e.target.value)}
                        placeholder="IP..."
                        aria-label="Filter by IP Address"
                        className="h-8 pl-8 font-mono text-xs font-normal bg-background"
                        data-testid="filter-nas-ip"
                      />
                    </div>
                  </TableHead>
                  <TableHead className="py-2">
                    <Select value={versionFilter} onValueChange={setVersionFilter}>
                      <SelectTrigger
                        aria-label="Filter by Version"
                        className="h-8 w-[110px] text-xs font-normal bg-background"
                        data-testid="filter-nas-version"
                      >
                        <SelectValue placeholder="All" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All versions</SelectItem>
                        <SelectItem value="v1">V1</SelectItem>
                        <SelectItem value="v5">V5</SelectItem>
                        <SelectItem value="v9">V9</SelectItem>
                        <SelectItem value="ipfix">IPFIX</SelectItem>
                      </SelectContent>
                    </Select>
                  </TableHead>
                  <TableHead className="py-2" />
                  <TableHead className="py-2" />
                  <TableHead className="py-2 text-right">
                    {hasActiveFilters && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={clearFilters}
                        data-testid="button-clear-nas-filters"
                      >
                        <X className="size-3.5 mr-1" />
                        Clear
                      </Button>
                    )}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow><TableCell colSpan={7} className="h-24 text-center">Loading...</TableCell></TableRow>
                ) : isError && !nasList ? (
                  <TableRow><TableCell colSpan={7} className="h-24 text-center text-destructive">Could not load NAS devices. Use Retry above.</TableCell></TableRow>
                ) : nasList?.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-48 text-center">
                      <div className="flex flex-col items-center justify-center text-muted-foreground">
                        <Server className="size-10 mb-2 opacity-20" />
                        <p>No NAS devices configured</p>
                        <Button variant="link" onClick={() => setIsFormOpen(true)} className="mt-2">Add your first NAS</Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : filteredNasList.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-36 text-center">
                      <div className="flex flex-col items-center justify-center text-muted-foreground">
                        <p className="text-sm">No NAS devices match the current filters</p>
                        <Button variant="link" onClick={clearFilters} className="mt-1">Clear filters</Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredNasList.map((nas) => (
                    <TableRow key={nas.id}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <Switch 
                            checked={nas.enabled} 
                            onCheckedChange={(checked) => handleToggleStatus(nas.id, checked)} 
                            disabled={setStatus.isPending}
                          />
                          {nas.status === 'active' ? (
                            <CheckCircle2 className="size-4 text-green-500" />
                          ) : nas.status === 'inactive' ? (
                            <XCircle className="size-4 text-red-500" />
                          ) : (
                            <span className="flex size-4 items-center justify-center rounded-full bg-muted text-[10px] font-bold text-muted-foreground">?</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="font-medium">{nas.name}</TableCell>
                      <TableCell className="font-mono text-xs">
                        <div className="flex items-center gap-1.5">
                          <span>{nas.ipAddress}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-5 w-5 text-muted-foreground hover:text-foreground shrink-0"
                            onClick={() => void copyIp(nas.ipAddress, "IPv4")}
                            title="Copy IPv4 address"
                            aria-label={`Copy IPv4 address for ${nas.name}`}
                            data-testid={`button-copy-nas-ipv4-${nas.id}`}
                          >
                            <Copy className="size-3" />
                          </Button>
                        </div>
                        {nas.ipv6Address && (
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span
                              className={`text-[11px] ${nas.ipv6Enabled ? "text-sky-600 dark:text-sky-400" : "text-muted-foreground line-through"}`}
                              title={nas.ipv6Enabled ? "IPv6 enabled" : "IPv6 saved (disabled)"}
                              data-testid={`text-nas-ipv6-${nas.id}`}
                            >
                              {nas.ipv6Address}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-5 w-5 text-muted-foreground hover:text-foreground shrink-0"
                              onClick={() => void copyIp(nas.ipv6Address!, "IPv6")}
                              title="Copy IPv6 address"
                              aria-label={`Copy IPv6 address for ${nas.name}`}
                              data-testid={`button-copy-nas-ipv6-${nas.id}`}
                            >
                              <Copy className="size-3" />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-xs uppercase">{nas.flowVersion}</Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {nas.lastSeenAt ? formatDistanceToNow(parseISO(nas.lastSeenAt), { addSuffix: true }) : 'Never'}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{nas.flowCount == null ? <span className="text-muted-foreground">Unavailable</span> : nas.flowCount.toLocaleString()}</TableCell>
                      <TableCell className="text-right whitespace-nowrap space-x-2">
                        <Button
                          type="button"
                          variant="ghost"
                          className={`h-7 min-w-8 px-1.5 text-[10px] font-bold tracking-tight ${nas.ipv6Enabled ? "bg-sky-500/10 text-sky-600 hover:bg-sky-500/20 hover:text-sky-700" : "text-muted-foreground"}`}
                          onClick={() => toggleNasIpv6(nas)}
                          disabled={updateNas.isPending}
                          title={nas.ipv6Enabled ? "Disable IPv6" : "Enable IPv6"}
                          aria-label={`${nas.ipv6Enabled ? "Disable" : "Enable"} IPv6 for ${nas.name}`}
                          aria-pressed={nas.ipv6Enabled}
                          data-testid={`button-toggle-nas-ipv6-${nas.id}`}
                        >
                          IPv6
                        </Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-primary" onClick={() => openConfig(nas.id)} title="View Config">
                          <Terminal className="size-4" />
                        </Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => { setSelectedNasId(nas.id); setIsFormOpen(true); }}>
                          <Edit className="size-4" />
                        </Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-amber-600" onClick={() => openFlowDelete(nas)} disabled={deleteNasFlows.isPending || deleteAllNasFlows.isPending || deletingNasId === nas.id} title="Delete flow data">
                          {deletingNasId === nas.id && deletionStatus?.running ? <Loader2 className="size-4 animate-spin" /> : <Eraser className="size-4" />}
                        </Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive" onClick={() => handleDelete(nas.id)} title="Delete NAS">
                          <Trash2 className="size-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      <Dialog open={flowDeleteNas != null} onOpenChange={(o) => { if (!o) setFlowDeleteNas(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete flow data</DialogTitle>
            <DialogDescription>
              Choose what to remove for <span className="font-medium text-foreground">{flowDeleteNas?.name}</span>. This runs in the background and cannot be undone.
              {" "}Ready staged files and the chosen legacy database records are removed; archive files, queued packets and new arrivals are kept.
            </DialogDescription>
          </DialogHeader>
          <RadioGroup value={flowDeleteScope} onValueChange={(v) => setFlowDeleteScope(v as "unarchived" | "all")} className="gap-3 py-2">
            <Label htmlFor="scope-unarchived" className="flex items-start gap-3 rounded-md border p-3 cursor-pointer">
              <RadioGroupItem value="unarchived" id="scope-unarchived" className="mt-0.5" />
              <span className="space-y-1">
                <span className="block text-sm font-medium">Unarchived only</span>
                <span className="block text-xs text-muted-foreground font-normal">Removes records not yet compressed. Already-archived batches are kept. (If everything is already archived, nothing will be removed.)</span>
              </span>
            </Label>
            <Label htmlFor="scope-all" className="flex items-start gap-3 rounded-md border p-3 cursor-pointer">
              <RadioGroupItem value="all" id="scope-all" className="mt-0.5" />
              <span className="space-y-1">
                <span className="block text-sm font-medium">Everything</span>
                <span className="block text-xs text-muted-foreground font-normal">Permanently removes all original flow records (archived + unarchived) present when deletion starts. Archive files are kept. Unarchived records without a backup will be lost.</span>
              </span>
            </Label>
          </RadioGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFlowDeleteNas(null)}>Cancel</Button>
            <Button variant="destructive" onClick={confirmFlowDelete} disabled={deleteNasFlows.isPending || deleteAllNasFlows.isPending}>
              {flowDeleteScope === "all" ? "Delete everything" : "Delete unarchived"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isFormOpen && (
        <NasFormModal 
          isOpen={isFormOpen} 
          onClose={() => setIsFormOpen(false)} 
          nasId={selectedNasId} 
          existingNas={nasList?.find(n => n.id === selectedNasId)}
        />
      )}

      {ipv6SetupNas && (
        <NasIpv6SetupModal
          nas={ipv6SetupNas}
          onClose={() => setIpv6SetupNas(null)}
        />
      )}

      {isConfigOpen && selectedNasId && (
        <NasConfigModal
          isOpen={isConfigOpen}
          onClose={() => setIsConfigOpen(false)}
          nasId={selectedNasId}
        />
      )}
    </div>
  );
}

function NasFormModal({ isOpen, onClose, nasId, existingNas }: any) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const createNas = useCreateNas();
  const updateNas = useUpdateNas();

  const [formData, setFormData] = useState({
    name: existingNas?.name || "",
    ipAddress: existingNas?.ipAddress || "",
    location: existingNas?.location || "",
    description: existingNas?.description || "",
    flowVersion: existingNas?.flowVersion || "v9",
    enabled: existingNas?.enabled ?? true
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (nasId) {
      updateNas.mutate({ id: nasId, data: formData as any }, {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
          toast({ title: "NAS Updated" });
          onClose();
        },
        onError: (err: any) => toast({ title: "Error", description: err.message, variant: "destructive" })
      });
    } else {
      createNas.mutate({ data: formData as any }, {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
          toast({ title: "NAS Created" });
          onClose();
        },
        onError: (err: any) => toast({ title: "Error", description: err.message, variant: "destructive" })
      });
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{nasId ? 'Edit NAS' : 'Add NAS'}</DialogTitle>
          <DialogDescription>Configure details for the router emitting flow data.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label>NAS Name <span className="text-destructive">*</span></Label>
            <Input required value={formData.name} onChange={e => setFormData({...formData, name: e.target.value})} placeholder="e.g. Core-Router-NY" />
          </div>
          <div className="space-y-2">
            <Label>IP Address <span className="text-destructive">*</span></Label>
            <Input required value={formData.ipAddress} onChange={e => setFormData({...formData, ipAddress: e.target.value})} placeholder="e.g. 10.0.0.1" />
            <p className="text-[10px] text-muted-foreground">The source IP address of the incoming flow packets.</p>
          </div>
          <div className="space-y-2">
            <Label>Flow Version</Label>
            <Select value={formData.flowVersion} onValueChange={(val: any) => setFormData({...formData, flowVersion: val})}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="v1">NetFlow v1</SelectItem>
                <SelectItem value="v5">NetFlow v5</SelectItem>
                <SelectItem value="v9">NetFlow v9</SelectItem>
                <SelectItem value="ipfix">IPFIX</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>Location</Label>
              <Input value={formData.location} onChange={e => setFormData({...formData, location: e.target.value})} />
            </div>
            <div className="flex items-center space-x-2 pt-8">
              <Switch id="enabled" checked={formData.enabled} onCheckedChange={checked => setFormData({...formData, enabled: checked})} />
              <Label htmlFor="enabled">Enabled</Label>
            </div>
          </div>
          <div className="space-y-2">
            <Label>Description</Label>
            <Textarea value={formData.description} onChange={e => setFormData({...formData, description: e.target.value})} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={createNas.isPending || updateNas.isPending}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NasIpv6SetupModal({
  nas,
  onClose,
}: {
  nas: { id: number; name: string; ipv6Address: string | null };
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const updateNas = useUpdateNas();
  const [ipv6Address, setIpv6Address] = useState(nas.ipv6Address ?? "");

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    updateNas.mutate({ id: nas.id, data: { ipv6Address: ipv6Address.trim(), ipv6Enabled: true } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetNasListQueryKey() });
        queryClient.invalidateQueries({ queryKey: getGetNasConfigQueryKey(nas.id) });
        toast({ title: "IPv6 enabled", description: `IPv6 commands are ready for ${nas.name}.` });
        onClose();
      },
      onError: (error) => toast({ title: "Could not enable IPv6", description: error.message, variant: "destructive" }),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !updateNas.isPending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Enable IPv6 for {nas.name}</DialogTitle>
          <DialogDescription>Enter the MikroTik router’s IPv6 source address. Use one address without a prefix length such as /126.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="nas-ipv6-address">MikroTik IPv6 address</Label>
            <Input
              id="nas-ipv6-address"
              value={ipv6Address}
              onChange={(event) => setIpv6Address(event.target.value)}
              placeholder="e.g. 2001:df7:8980::2"
              autoComplete="off"
              required
              aria-label="MikroTik IPv6 address"
              data-testid={`input-nas-ipv6-address-${nas.id}`}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={updateNas.isPending}>Cancel</Button>
            <Button type="submit" disabled={updateNas.isPending} data-testid={`button-save-nas-ipv6-${nas.id}`}>
              {updateNas.isPending ? "Saving..." : "Enable IPv6"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NasConfigModal({ isOpen, onClose, nasId }: { isOpen: boolean, onClose: () => void, nasId: number }) {
  const { data: config, isLoading } = useGetNasConfig(nasId, { query: { enabled: isOpen && !!nasId, queryKey: getGetNasConfigQueryKey(nasId) } });
  const { toast } = useToast();

  const handleCopy = async (commands: string[], label: "IPv4" | "IPv6") => {
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
      toast({ title: `Copied ${label} commands` });
    } catch {
      toast({ title: "Copy failed", description: "Unable to write to clipboard.", variant: "destructive" });
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Router Configuration</DialogTitle>
          <DialogDescription>Run these commands on your MikroTik router to start sending flow data.</DialogDescription>
        </DialogHeader>
        
        {isLoading ? (
          <div className="p-8 text-center">Loading...</div>
        ) : config ? (
          <div className="space-y-4">
            <div className="rounded-md bg-zinc-950 p-4 font-mono text-sm text-zinc-50 overflow-auto space-y-5">
              <div className="relative pr-10">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">IPv4 Commands</p>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute top-0 right-0 text-zinc-400 hover:text-white hover:bg-white/10 h-8 w-8"
                  onClick={() => void handleCopy(config.commands, "IPv4")}
                  title="Copy IPv4 commands"
                  aria-label="Copy IPv4 commands"
                  data-testid={`button-copy-ipv4-config-${nasId}`}
                >
                  <Copy className="size-4" />
                </Button>
                <pre className="whitespace-pre-wrap">{config.commands.join("\n")}</pre>
              </div>
              {config.ipv6Commands.length > 0 && (
                <div className="relative border-t border-white/10 pt-4 pr-10">
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-sky-300">IPv6 Commands</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute top-3 right-0 text-sky-300 hover:text-white hover:bg-white/10 h-8 w-8"
                    onClick={() => void handleCopy(config.ipv6Commands, "IPv6")}
                    title="Copy IPv6 commands"
                    aria-label="Copy IPv6 commands"
                    data-testid={`button-copy-ipv6-config-${nasId}`}
                  >
                    <Copy className="size-4" />
                  </Button>
                  <pre className="whitespace-pre-wrap">{config.ipv6Commands.join("\n")}</pre>
                </div>
              )}
            </div>
            {config.ipv6Commands.length === 0 && (
              <p className="text-sm text-muted-foreground">IPv6 is disabled for this NAS. Enable it from the table to generate IPv6 commands.</p>
            )}
            {config.notes && (
              <p className="text-sm text-muted-foreground">{config.notes}</p>
            )}
          </div>
        ) : (
          <div className="text-center text-destructive">Failed to load configuration</div>
        )}
        
        <DialogFooter>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
