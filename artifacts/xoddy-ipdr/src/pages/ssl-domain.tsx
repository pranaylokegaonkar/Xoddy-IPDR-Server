import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import {
  useGetSslDomainSettings,
  getGetSslDomainSettingsQueryKey,
  useSaveSslDomainSettings,
  useApplySslDomainSettings,
  useDisableSslDomainSettings,
} from "@workspace/api-client-react";
import type { SslDomainInput, SslDomainStatus } from "@workspace/api-client-react";
import { AlertTriangle, ExternalLink, FileKey, Globe, Lock, RefreshCw, ShieldCheck, ShieldOff, Upload } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { useCurrentUser } from "@/lib/auth";
import NotFound from "@/pages/not-found";

const CERT_MAX = 65536;
const KEY_MAX = 16384;

const hostnameRe = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const schema = z.object({
  hostname: z
    .string()
    .trim()
    .min(3, "Enter a hostname")
    .max(253)
    .refine((v) => !v.includes("*"), "Use a concrete hostname, not a wildcard")
    .refine((v) => !/[:/]/.test(v), "No scheme, port, or path - hostname only")
    .refine((v) => hostnameRe.test(v), "Not a valid hostname"),
  certificateType: z.enum(["normal", "wildcard"]),
  redirectToDomain: z.boolean(),
});
type FormValues = z.infer<typeof schema>;

function errMsg(e: unknown, fallback: string): string {
  const x = e as { data?: { error?: string }; message?: string } | null;
  return x?.data?.error ?? x?.message ?? fallback;
}

function fmt(ts?: string | null): string {
  if (!ts) return "-";
  try {
    return format(parseISO(ts), "dd MMM yyyy, HH:mm");
  } catch {
    return ts;
  }
}

function readFile(file: File, max: number): Promise<string> {
  if (file.size > max) return Promise.reject(new Error(`${file.name} exceeds ${Math.round(max / 1024)} KB`));
  return file.text();
}

function StatusPill({ status }: { status: SslDomainStatus }) {
  const applied = status.applied;
  const unknown = applied === null;
  const enabled = !!applied?.enabled;
  const pending = !!status.config && (!enabled || applied?.revision !== status.config.revision);
  const amber = "border-amber-500/50 bg-amber-500/10 text-amber-700";
  return (
    <div className="flex flex-wrap gap-2">
      <Badge data-testid="status-https" variant="outline" className={unknown ? amber : enabled ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700" : "border-border text-muted-foreground"}>
        {unknown ? "Managed HTTPS status unconfirmed" : enabled ? "HTTPS configured" : "Managed HTTPS disabled"}
      </Badge>
      {status.config && (
        <Badge data-testid="status-pending" variant="outline" className={pending ? amber : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700"}>
          {unknown ? "Saved, activation not confirmed" : pending ? (enabled ? "Saved changes not applied" : "Saved, not applied") : "Applied matches saved"}
        </Badge>
      )}
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-3 py-1.5 text-sm border-b border-border/50 last:border-0">
      <span className="text-muted-foreground text-xs uppercase tracking-wider pt-0.5">{label}</span>
      <span className={`break-all ${mono ? "font-mono text-xs" : ""}`}>{value}</span>
    </div>
  );
}

export default function SslDomainPage() {
  const user = useCurrentUser();
  if (user.userType !== "admin") return <NotFound />;
  return <div className="flex-1 overflow-auto p-4 md:p-8"><SslDomainSettings /></div>;
}

function SslDomainSettings() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const query = useGetSslDomainSettings({ query: { queryKey: getGetSslDomainSettingsQueryKey(), enabled: true } });
  const save = useSaveSslDomainSettings({ mutation: { gcTime: 0, retry: false } });
  const apply = useApplySslDomainSettings();
  const disable = useDisableSslDomainSettings();

  const certRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const [certFile, setCertFile] = useState<File | null>(null);
  const [keyFile, setKeyFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "apply" | "disable">(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [readingFiles, setReadingFiles] = useState(false);
  const secureUpload =
    window.location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { hostname: "", certificateType: "normal", redirectToDomain: false },
  });

  const status = query.data;
  const initRev = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    const rev = status.config?.revision ?? null;
    if (initRev.current === rev) return;
    // only reset when form has no in-progress edits (or on first load)
    if (initRev.current !== undefined && form.formState.isDirty) return;
    initRev.current = rev;
    form.reset({
      hostname: status.config?.hostname ?? "",
      certificateType: status.config?.certificateType ?? "normal",
      redirectToDomain: status.config?.redirectToDomain ?? false,
    });
  }, [status, form]);

  const setStatus = (s: SslDomainStatus) => queryClient.setQueryData(getGetSslDomainSettingsQueryKey(), s);

  const busy = readingFiles || save.isPending || apply.isPending || disable.isPending;
  const hasUnsaved = form.formState.isDirty || !!certFile || !!keyFile;
  const config = status?.config ?? null;
  const applied = status?.applied ?? null;
  const pending = !!config && (!applied?.enabled || applied.revision !== config.revision);
  const canApply = !!config && !!status?.applySupported && !hasUnsaved && !busy && pending;
  const canDisable = !!applied?.enabled && !!status?.applySupported && !busy;

  const clearFiles = () => {
    setCertFile(null);
    setKeyFile(null);
    if (certRef.current) certRef.current.value = "";
    if (keyRef.current) keyRef.current.value = "";
  };

  const onSubmit = async (values: FormValues) => {
    if (busy) return;
    setFileError(null);
    setActionError(null);
    if (!!certFile !== !!keyFile) {
      setFileError("Select both the certificate and the private key, or neither to keep the saved certificate.");
      return;
    }
    if (!certFile && !config) {
      setFileError("A certificate and private key are required for the first save.");
      return;
    }
    const data: SslDomainInput = { ...values, hostname: values.hostname.trim().toLowerCase() };
    if (certFile && keyFile) {
      if (!secureUpload) {
        setFileError("Private key upload is blocked over plain HTTP. Use HTTPS or an SSH tunnel to localhost.");
        return;
      }
      setReadingFiles(true);
      try {
        data.certificatePem = await readFile(certFile, CERT_MAX);
        data.privateKeyPem = await readFile(keyFile, KEY_MAX);
      } catch (e) {
        setFileError(errMsg(e, "Could not read file"));
        return;
      } finally {
        setReadingFiles(false);
      }
    }
    save.mutate(
      { data },
      {
        onSuccess: (s) => {
          clearFiles();
          initRev.current = s.config?.revision ?? null;
          form.reset({
            hostname: s.config?.hostname ?? values.hostname,
            certificateType: s.config?.certificateType ?? values.certificateType,
            redirectToDomain: s.config?.redirectToDomain ?? values.redirectToDomain,
          });
          setStatus(s);
          toast({ title: "Settings saved", description: "Validated and stored. Not active until you apply." });
        },
        onError: (e) => setActionError(errMsg(e, "Save failed")),
        onSettled: () => save.reset(),
      },
    );
  };

  const runApply = () => {
    if (!config) return;
    setConfirm(null);
    setActionError(null);
    apply.mutate(
      { data: { confirm: true, revision: config.revision } },
      {
        onSuccess: (s) => {
          setStatus(s);
          toast({ title: "HTTPS applied", description: `Open https://${config.hostname} to verify.` });
        },
        onError: (e) => setActionError(errMsg(e, "Apply failed. If the connection dropped, the redirect may already be active.")),
      },
    );
  };

  const runDisable = () => {
    setConfirm(null);
    setActionError(null);
    disable.mutate(
      { data: { confirm: true } },
      {
        onSuccess: (s) => {
          setStatus(s);
          toast({ title: "HTTPS disabled", description: "HTTP access restored. Saved certificate kept." });
        },
        onError: (e) => setActionError(errMsg(e, "Disable failed")),
      },
    );
  };

  const certType = form.watch("certificateType");

  return (
    <div className="space-y-6 max-w-6xl">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-mono uppercase tracking-wider text-muted-foreground">API / SSL & Domain</p>
          <h1 className="text-2xl font-bold tracking-tight">SSL & Domain</h1>
          <p className="text-sm text-muted-foreground mt-1">Save validates and stores. Apply is a separate, confirmed step.</p>
        </div>
        {status && <StatusPill status={status} />}
      </div>

      {query.isLoading && (
        <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
          <Skeleton className="h-[460px]" />
          <Skeleton className="h-[460px]" />
        </div>
      )}

      {query.isError && !status && (
        <Alert variant="destructive" data-testid="alert-load-error">
          <AlertTriangle className="size-4" />
          <AlertTitle>Could not load SSL settings</AlertTitle>
          <AlertDescription className="flex items-center justify-between gap-4">
            <span>{errMsg(query.error, "Request failed")}</span>
            <Button size="sm" variant="outline" onClick={() => query.refetch()} data-testid="button-retry">
              <RefreshCw className="size-3.5 mr-1.5" /> Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {status && (
        <>
          {!status.applySupported && (
            <Alert data-testid="alert-unsupported" className="border-amber-500/40 bg-amber-500/5">
              <AlertTriangle className="size-4 text-amber-600" />
              <AlertTitle>Apply is not available on this server</AlertTitle>
              <AlertDescription>{status.supportMessage || "The HTTPS helper is not installed. You can still save settings."}</AlertDescription>
            </Alert>
          )}
          {status.lastError && (
            <Alert variant="destructive" data-testid="alert-last-error">
              <AlertTriangle className="size-4" />
              <AlertTitle>Last operation failed</AlertTitle>
              <AlertDescription>{status.lastError}</AlertDescription>
            </Alert>
          )}
          {actionError && (
            <Alert variant="destructive" data-testid="alert-action-error">
              <AlertTriangle className="size-4" />
              <AlertTitle>Request failed</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-4">
                <span>{actionError}</span>
                <Button size="sm" variant="outline" onClick={() => query.refetch()} disabled={query.isFetching} data-testid="button-refresh-status">
                  <RefreshCw className={`size-3.5 mr-1.5 ${query.isFetching ? "animate-spin" : ""}`} /> Refresh status
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr] items-start">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base"><Globe className="size-4 text-primary" /> Domain & certificate</CardTitle>
                <CardDescription>Stored configuration. Changes here do not affect live traffic until applied.</CardDescription>
              </CardHeader>
              <CardContent>
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-5">
                    <FormField
                      control={form.control}
                      name="hostname"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Hostname</FormLabel>
                          <FormControl>
                            <Input {...field} disabled={busy} placeholder="ipdr.example.net" className="font-mono" autoComplete="off" data-testid="input-hostname" />
                          </FormControl>
                          <FormDescription>Concrete name only. No wildcard, scheme, port, or path.</FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="certificateType"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Certificate type</FormLabel>
                          <FormControl>
                            <RadioGroup disabled={busy} value={field.value} onValueChange={field.onChange} className="grid grid-cols-2 gap-2">
                              {(["normal", "wildcard"] as const).map((t) => (
                                <label key={t} className={`flex items-center gap-2 rounded-md border px-3 py-2.5 text-sm cursor-pointer ${field.value === t ? "border-primary bg-primary/5" : "border-border"}`}>
                                  <RadioGroupItem value={t} data-testid={`radio-type-${t}`} />
                                  {t === "normal" ? "Single hostname" : "Wildcard"}
                                </label>
                              ))}
                            </RadioGroup>
                          </FormControl>
                          {certType === "wildcard" && (
                            <p className="text-xs text-muted-foreground rounded-md bg-muted/60 p-2.5 leading-relaxed">
                              <span className="font-mono">*.example.com</span> covers <span className="font-mono">app.example.com</span>, but not the apex <span className="font-mono">example.com</span> or deeper names like <span className="font-mono">a.b.example.com</span>. Still enter the concrete hostname above.
                            </p>
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="redirectToDomain"
                      render={({ field }) => (
                        <FormItem className="flex items-start justify-between gap-4 rounded-md border p-3">
                          <div>
                            <FormLabel>Redirect to domain</FormLabel>
                            <FormDescription>When applied, IP and HTTP requests are redirected to the HTTPS hostname.</FormDescription>
                          </div>
                          <FormControl>
                            <Switch disabled={busy} checked={field.value} onCheckedChange={field.onChange} data-testid="switch-redirect" />
                          </FormControl>
                        </FormItem>
                      )}
                    />

                    <div className="space-y-2">
                      <div className="text-sm font-medium">Certificate files</div>
                      <p className="text-xs text-muted-foreground">
                        {config ? "Select both to replace the saved certificate, or neither to keep it." : "Both files required."} Files are read in your browser only when you save.
                      </p>
                      <div className="grid sm:grid-cols-2 gap-2">
                        <FilePick
                          label="Certificate chain (PEM)"
                          icon={Upload}
                          file={certFile}
                          inputRef={certRef}
                          accept=".pem,.crt,.cer"
                          max={CERT_MAX}
                          testId="input-certificate"
                          onPick={(f, err) => { setFileError(err); setCertFile(f); }}
                          disabled={busy || !secureUpload}
                        />
                        <FilePick
                          label="Private key (PEM)"
                          icon={FileKey}
                          file={keyFile}
                          inputRef={keyRef}
                          accept=".pem,.key"
                          max={KEY_MAX}
                          testId="input-private-key"
                          onPick={(f, err) => { setFileError(err); setKeyFile(f); }}
                          disabled={busy || !secureUpload}
                        />
                      </div>
                      {!secureUpload && (
                        <p className="text-xs text-amber-700 rounded-md bg-amber-500/10 p-2.5" data-testid="text-insecure-upload">
                          Private key uploads require HTTPS or a localhost SSH tunnel. File upload is disabled on this plain HTTP connection; you can still save hostname and redirect changes with the existing certificate.
                        </p>
                      )}
                      {fileError && <p className="text-sm text-destructive" data-testid="text-file-error">{fileError}</p>}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 pt-2 border-t">
                      <Button type="submit" disabled={busy || !hasUnsaved} data-testid="button-save">
                        {readingFiles ? "Reading files..." : save.isPending ? "Validating..." : "Save settings"}
                      </Button>
                      {hasUnsaved && (
                        <>
                          <Button type="button" variant="ghost" disabled={busy} onClick={() => { clearFiles(); setFileError(null); initRev.current = undefined; form.reset(); queryClient.invalidateQueries({ queryKey: getGetSslDomainSettingsQueryKey() }); }} data-testid="button-discard">
                            Discard
                          </Button>
                          <span className="text-xs text-amber-700" data-testid="text-unsaved">Unsaved edits</span>
                        </>
                      )}
                    </div>
                  </form>
                </Form>
              </CardContent>
            </Card>

            <div className="space-y-6">
              <Card className={pending ? "border-amber-500/40" : ""}>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base"><Lock className="size-4 text-primary" /> Activation</CardTitle>
                  <CardDescription>Applied state on this server versus saved revision.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div>
                    <Row label="Saved rev" value={config?.revision ?? "None"} mono />
                    <Row label="Applied rev" value={applied === null ? "Unconfirmed" : applied.enabled ? applied.revision : "Not active"} mono />
                    <Row label="Live host" value={applied?.enabled ? applied.hostname : "-"} mono />
                    <Row label="Redirect" value={applied?.enabled ? (applied.redirectToDomain ? "On" : "Off") : "-"} />
                    <Row label="Applied at" value={fmt(applied?.appliedAt)} />
                  </div>
                  {hasUnsaved && config && <p className="text-xs text-amber-700">Save or discard edits before applying.</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => setConfirm("apply")} disabled={!canApply} data-testid="button-apply">
                      <ShieldCheck className="size-4 mr-1.5" /> {apply.isPending ? "Applying..." : "Apply HTTPS"}
                    </Button>
                    <Button variant="outline" onClick={() => setConfirm("disable")} disabled={!canDisable} className="text-destructive" data-testid="button-disable">
                      <ShieldOff className="size-4 mr-1.5" /> {disable.isPending ? "Disabling..." : "Disable HTTPS"}
                    </Button>
                  </div>
                  {config && (
                    <a href={`https://${config.hostname}/`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline font-mono" data-testid="link-https-domain">
                      https://{config.hostname}/ <ExternalLink className="size-3.5" />
                    </a>
                  )}
                  {applied?.enabled === false && applied.hostname && (
                    <a href={`http://${applied.hostname}/`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline font-mono">
                      Open HTTP console <ExternalLink className="size-3.5" />
                    </a>
                  )}
                  <ul className="text-xs text-muted-foreground space-y-1 list-disc pl-4">
                    <li>Point the DNS A record here and open TCP 443. Add AAAA only if an administrator has separately configured working IPv6 HTTPS.</li>
                    <li>Public trust of the certificate is not checked.</li>
                    <li>No automatic renewal. Upload a new certificate before it expires.</li>
                  </ul>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Saved certificate</CardTitle>
                  <CardDescription>Metadata only. The private key is never returned.</CardDescription>
                </CardHeader>
                <CardContent>
                  {config ? (
                    <div data-testid="panel-certificate">
                      <Row label="Subject" value={config.certificate.subject} mono />
                      <Row label="Issuer" value={config.certificate.issuer} mono />
                      <Row label="SANs" value={config.certificate.sans} mono />
                      <Row label="Valid from" value={fmt(config.certificate.validFrom)} />
                      <Row label="Valid to" value={fmt(config.certificate.validTo)} />
                      <Row label="Chain" value={`${config.certificate.chainLength} cert${config.certificate.chainLength === 1 ? "" : "s"}`} />
                      <Row label="SHA-256" value={config.certificate.fingerprint} mono />
                      <Row label="Saved at" value={fmt(config.savedAt)} />
                    </div>
                  ) : (
                    <div className="text-center py-8 text-sm text-muted-foreground">
                      <FileKey className="size-6 mx-auto mb-2 opacity-50" />
                      No certificate saved yet.
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </div>
        </>
      )}

      <AlertDialog open={confirm === "apply"} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply HTTPS for {config?.hostname}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>Revision <span className="font-mono">{config?.revision}</span> will be activated.</p>
                {config?.redirectToDomain && (
                  <p className="text-amber-700">Redirect is on. If you are using this console by IP, the connection may drop. Reopen it at https://{config.hostname}/.</p>
                )}
                <p>Confirm DNS and port 443 are ready. You will not be redirected automatically.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-apply">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={runApply} data-testid="button-confirm-apply">Apply HTTPS</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirm === "disable"} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable HTTPS and redirect?</AlertDialogTitle>
            <AlertDialogDescription>
              Managed HTTPS and the domain redirect will be removed. This HTTPS connection may stop working; reopen the console using HTTP. HTTP access is preserved and the saved certificate stays stored for later re-apply.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-disable">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={runDisable} className="bg-destructive text-destructive-foreground hover:bg-destructive/90" data-testid="button-confirm-disable">
              Disable HTTPS
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function FilePick(props: {
  label: string;
  icon: typeof Upload;
  file: File | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  accept: string;
  max: number;
  testId: string;
  disabled: boolean;
  onPick: (f: File | null, err: string | null) => void;
}) {
  const Icon = props.icon;
  return (
    <label className={`flex items-center gap-2.5 rounded-md border border-dashed px-3 py-3 text-sm cursor-pointer hover:bg-muted/50 ${props.file ? "border-primary/60 bg-primary/5" : ""}`}>
      <Icon className="size-4 text-muted-foreground shrink-0" />
      <span className="min-w-0">
        <span className="block text-xs text-muted-foreground">{props.label}</span>
        <span className="block truncate font-mono text-xs" data-testid={`text-${props.testId}-name`}>{props.file ? props.file.name : "Choose file"}</span>
      </span>
      <input
        ref={props.inputRef}
        type="file"
        accept={props.accept}
        className="sr-only"
        disabled={props.disabled}
        data-testid={props.testId}
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          if (f && f.size > props.max) {
            e.target.value = "";
            props.onPick(null, `${f.name} exceeds ${Math.round(props.max / 1024)} KB limit`);
            return;
          }
          props.onPick(f, null);
        }}
      />
    </label>
  );
}
