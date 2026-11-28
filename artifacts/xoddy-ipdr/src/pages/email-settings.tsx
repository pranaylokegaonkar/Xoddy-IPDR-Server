import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import {
  useGetEmailSettings,
  getGetEmailSettingsQueryKey,
  useSaveEmailSettings,
  useSendEmailTest,
} from "@workspace/api-client-react";
import type { EmailSettingsInput, EmailSettingsStatus, EmailTestResult } from "@workspace/api-client-react";
import { AlertTriangle, BellRing, Inbox, KeyRound, Mail, PauseCircle, RefreshCw, Send, Server } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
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

const emailRe = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const hostRe = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const POLL_MS = 15000;
const POLL_WINDOW_MS = 5 * 60 * 1000;
const COOLDOWN_MS = 60000;

function parseList(v: string): string[] {
  return v.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
}

const schema = z
  .object({
    provider: z.enum(["gmail", "custom"]),
    host: z.string().trim().min(1, "Enter the SMTP host").max(253).refine((v) => hostRe.test(v) || /^[0-9a-f]*:[0-9a-f:]+$/i.test(v), "Hostname or IP only, no scheme, path or port"),
    port: z.coerce.number().int().min(1).max(65535),
    security: z.enum(["tls", "starttls"]),
    username: z.string().trim().max(254),
    password: z.string().max(1024),
    removePassword: z.boolean(),
    fromEmail: z.string().trim().max(254).refine((v) => emailRe.test(v), "Plain address only, e.g. alerts@isp.example"),
    fromName: z.string().trim().max(100).refine((v) => !/[<>"\r\n]/.test(v), "No angle brackets, quotes or line breaks"),
    recipients: z.string(),
    alertsEnabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    const list = parseList(v.recipients);
    if (list.length > 20) ctx.addIssue({ code: "custom", path: ["recipients"], message: `Maximum 20 recipients (${list.length} entered)` });
    const bad = list.find((r) => !emailRe.test(r) || r.length > 254);
    if (bad) ctx.addIssue({ code: "custom", path: ["recipients"], message: `Not a plain address: ${bad}` });
    if (v.alertsEnabled && list.length === 0) ctx.addIssue({ code: "custom", path: ["recipients"], message: "Add at least one recipient before enabling alerts" });
    if (v.removePassword && v.password) ctx.addIssue({ code: "custom", path: ["password"], message: "Either enter a new password or remove the saved one, not both" });
    if (v.provider === "gmail" && v.host.toLowerCase() !== "smtp.gmail.com") ctx.addIssue({ code: "custom", path: ["host"], message: "Gmail preset requires smtp.gmail.com" });
  });
type FormValues = z.infer<typeof schema>;

const EMPTY: FormValues = {
  provider: "gmail", host: "smtp.gmail.com", port: 587, security: "starttls", username: "", password: "",
  removePassword: false, fromEmail: "", fromName: "Xoddy IPDR", recipients: "", alertsEnabled: false,
};

function fromStatus(s: EmailSettingsStatus | undefined): FormValues {
  const c = s?.config;
  if (!c) return EMPTY;
  return {
    provider: c.provider, host: c.host, port: c.port, security: c.security, username: c.username, password: "",
    removePassword: false, fromEmail: c.fromEmail, fromName: c.fromName, recipients: c.alertRecipients.join("\n"), alertsEnabled: c.alertsEnabled,
  };
}

function errMsg(e: unknown, fallback: string): string {
  const x = e as { data?: { error?: string }; message?: string } | null;
  return x?.data?.error ?? x?.message ?? fallback;
}
function errStatus(e: unknown): number | undefined {
  return (e as { status?: number } | null)?.status;
}
function fmt(ts?: string | null): string {
  if (!ts) return "-";
  try { return format(parseISO(ts), "dd MMM yyyy, HH:mm:ss"); } catch { return ts; }
}

function Row({ label, value, mono, testId }: { label: string; value: React.ReactNode; mono?: boolean; testId?: string }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-3 py-1.5 text-sm border-b border-border/50 last:border-0">
      <span className="text-muted-foreground text-xs uppercase tracking-wider pt-0.5">{label}</span>
      <span className={`break-all ${mono ? "font-mono text-xs" : ""}`} data-testid={testId}>{value}</span>
    </div>
  );
}

const amber = "border-amber-500/50 bg-amber-500/10 text-amber-700";
const green = "border-emerald-500/40 bg-emerald-500/10 text-emerald-700";
const red = "border-destructive/40 bg-destructive/10 text-destructive";

function TestBadge({ t }: { t: EmailTestResult }) {
  const cls = t.state === "accepted" ? green : t.state === "failed" ? red : amber;
  const label = t.state === "accepted" ? "Accepted by SMTP server" : t.state === "failed" ? "Failed" : "Outcome unknown";
  return <Badge variant="outline" className={cls} data-testid="status-test-state">{label}</Badge>;
}

export default function EmailSettingsPage() {
  const user = useCurrentUser();
  if (user.userType !== "admin") return <NotFound />;
  return <div className="flex-1 overflow-auto p-4 md:p-8"><EmailSettings /></div>;
}

function EmailSettings() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const pollUntil = useRef(Date.now() + POLL_WINDOW_MS);
  const query = useGetEmailSettings({
    query: {
      queryKey: getGetEmailSettingsQueryKey(),
      refetchInterval: () => (Date.now() < pollUntil.current ? POLL_MS : false),
    },
  });
  const save = useSaveEmailSettings({ mutation: { gcTime: 0, retry: false } });
  const test = useSendEmailTest({ mutation: { gcTime: 0, retry: false } });

  const secureCtx =
    window.location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

  const form = useForm<FormValues>({ resolver: zodResolver(schema), defaultValues: EMPTY });
  const status = query.data;
  const config = status?.config ?? null;

  const initRev = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    const rev = status.config?.revision ?? null;
    if (initRev.current === rev) return;
    if (initRev.current !== undefined && form.formState.isDirty) return;
    initRev.current = rev;
    form.reset(fromStatus(status));
  }, [status, form]);

  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmEnable, setConfirmEnable] = useState<FormValues | null>(null);
  const [confirmTest, setConfirmTest] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<EmailTestResult | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (cooldownUntil <= now) return;
    const t = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [cooldownUntil, now]);

  // Prefill test recipient only if user has not chosen one.
  useEffect(() => {
    if (!recipient && config?.alertRecipients[0]) setRecipient(config.alertRecipients[0]);
  }, [config, recipient]);

  const provider = form.watch("provider");
  const security = form.watch("security");
  const password = form.watch("password");
  const removePassword = form.watch("removePassword");
  const alertsEnabled = form.watch("alertsEnabled");
  const recipientsRaw = form.watch("recipients");
  const recipientCount = parseList(recipientsRaw).length;

  const dirty = form.formState.isDirty;
  const busy = save.isPending || test.isPending;
  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  const recipientValid = emailRe.test(recipient.trim());
  const canTest = !!config && !dirty && !busy && !status?.sendingPaused && cooldownLeft === 0 && recipientValid;

  const setGmailMode = (mode: "starttls" | "tls") => {
    const o = { shouldDirty: true, shouldValidate: true };
    form.setValue("host", "smtp.gmail.com", o);
    form.setValue("security", mode, o);
    form.setValue("port", mode === "tls" ? 465 : 587, o);
  };

  const doSave = (values: FormValues) => {
    setActionError(null);
    if (values.password && !secureCtx) {
      setActionError("Passwords cannot be sent over plain HTTP. Use HTTPS or an SSH tunnel to localhost.");
      return;
    }
    const data: EmailSettingsInput = {
      provider: values.provider,
      host: values.host.trim().toLowerCase(),
      port: Number(values.port),
      security: values.security,
      username: values.username.trim(),
      fromEmail: values.fromEmail.trim(),
      fromName: values.fromName.trim(),
      alertRecipients: parseList(values.recipients),
      alertsEnabled: values.alertsEnabled,
    };
    if (values.password) data.password = values.password;
    if (values.removePassword) data.removePassword = true;
    save.mutate(
      { data },
      {
        onSuccess: (s) => {
          initRev.current = s.config?.revision ?? null;
          form.reset(fromStatus(s));
          queryClient.setQueryData(getGetEmailSettingsQueryKey(), s);
          pollUntil.current = Date.now() + POLL_WINDOW_MS;
          setTestResult(null);
          toast({ title: "Email settings saved", description: "Stored only. No test email was sent." });
        },
        onError: (e) => {
          form.setValue("password", "");
          setActionError(errMsg(e, "Save failed"));
        },
        onSettled: () => save.reset(),
      },
    );
  };

  const onSubmit = (values: FormValues) => {
    if (busy) return;
    if (values.alertsEnabled && !config?.alertsEnabled) {
      setConfirmEnable(values);
      return;
    }
    doSave(values);
  };

  const runTest = () => {
    if (!config) return;
    setConfirmTest(false);
    setTestError(null);
    setTestResult(null);
    setCooldownUntil(Date.now() + COOLDOWN_MS);
    setNow(Date.now());
    test.mutate(
      { data: { confirm: true, recipient: recipient.trim(), revision: config.revision } },
      {
        onSuccess: (r) => {
          setTestResult(r);
          pollUntil.current = Date.now() + POLL_WINDOW_MS;
          queryClient.invalidateQueries({ queryKey: getGetEmailSettingsQueryKey() });
        },
        onError: (e) => {
          setTestError(errStatus(e) === 429 ? `Rate limited: ${errMsg(e, "too many test requests")}. Wait before trying again.` : errMsg(e, "Test request failed"));
        },
        onSettled: () => test.reset(),
      },
    );
  };

  const discard = () => {
    setActionError(null);
    initRev.current = status?.config?.revision ?? null;
    form.reset(fromStatus(status));
  };

  const q = status?.queue ?? null;
  const shownTest = testResult ?? status?.lastTest ?? null;

  return (
    <div className="space-y-6 max-w-6xl">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-mono uppercase tracking-wider text-muted-foreground">API / Email</p>
          <h1 className="text-2xl font-bold tracking-tight">Email</h1>
          <p className="text-sm text-muted-foreground mt-1">Outgoing SMTP for system alerts. Saving never sends a test.</p>
        </div>
        {status && (
          <div className="flex flex-wrap gap-2">
            <Badge variant="outline" data-testid="status-configured" className={config ? green : "text-muted-foreground"}>
              {config ? `Saved rev ${config.revision.slice(0, 8)}` : "Not configured"}
            </Badge>
            <Badge variant="outline" data-testid="status-alerts" className={config?.alertsEnabled ? green : "text-muted-foreground"}>
              {config?.alertsEnabled ? "Alerts on" : "Alerts off"}
            </Badge>
            {status.sendingPaused && <Badge variant="outline" className={amber} data-testid="status-paused">Sending paused</Badge>}
            {dirty && <Badge variant="outline" className={amber} data-testid="status-unsaved">Unsaved edits</Badge>}
          </div>
        )}
      </div>

      {query.isLoading && (
        <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
          <Skeleton className="h-[620px]" />
          <Skeleton className="h-[620px]" />
        </div>
      )}

      {query.isError && !status && (
        <Alert variant="destructive" data-testid="alert-load-error">
          <AlertTriangle className="size-4" />
          <AlertTitle>Could not load email settings</AlertTitle>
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
          {query.isError && (
            <p className="text-xs text-amber-700" data-testid="text-refresh-error">Status refresh failed; showing last known data. {errMsg(query.error, "")}</p>
          )}
          {status.sendingPaused && (
            <Alert className="border-amber-500/40 bg-amber-500/5" data-testid="alert-paused">
              <PauseCircle className="size-4 text-amber-600" />
              <AlertTitle>Sending is paused on this server</AlertTitle>
              <AlertDescription>
                Settings can be saved, but no alert or test email will leave this instance. This is normal in preview environments; sending runs on the installed Ubuntu server.
              </AlertDescription>
            </Alert>
          )}
          {!secureCtx && (
            <Alert className="border-amber-500/40 bg-amber-500/5" data-testid="alert-insecure">
              <KeyRound className="size-4 text-amber-600" />
              <AlertTitle>Plain HTTP connection</AlertTitle>
              <AlertDescription>Password entry is disabled. Use HTTPS or an SSH tunnel to localhost to set an SMTP password. Other fields can still be saved.</AlertDescription>
            </Alert>
          )}
          {actionError && (
            <Alert variant="destructive" data-testid="alert-action-error">
              <AlertTriangle className="size-4" />
              <AlertTitle>Save failed</AlertTitle>
              <AlertDescription>{actionError}</AlertDescription>
            </Alert>
          )}

          <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr] items-start">
            <Card className={dirty ? "border-amber-500/40" : ""}>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base"><Server className="size-4 text-primary" /> SMTP configuration</CardTitle>
                <CardDescription>
                  {config ? <>Last saved {fmt(config.savedAt)}. Saving cancels pending emails queued under older revisions.</> : "Nothing saved yet."}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-5" autoComplete="off">
                    <FormField control={form.control} name="provider" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Provider</FormLabel>
                        <FormControl>
                          <RadioGroup disabled={busy} value={field.value} onValueChange={(v) => { field.onChange(v); if (v === "gmail") setGmailMode(security === "tls" ? "tls" : "starttls"); }} className="grid grid-cols-2 gap-2">
                            {(["gmail", "custom"] as const).map((p) => (
                              <label key={p} className={`flex items-center gap-2 rounded-md border px-3 py-2.5 text-sm cursor-pointer ${field.value === p ? "border-primary bg-primary/5" : "border-border"}`}>
                                <RadioGroupItem value={p} data-testid={`radio-provider-${p}`} />
                                {p === "gmail" ? "Gmail / Workspace" : "Custom SMTP"}
                              </label>
                            ))}
                          </RadioGroup>
                        </FormControl>
                        {provider === "gmail" ? (
                          <p className="text-xs text-muted-foreground rounded-md bg-muted/60 p-2.5 leading-relaxed" data-testid="text-gmail-guidance">
                            Uses an app password, not Google sign-in. The account needs 2-Step Verification and app-password eligibility; some Workspace admins disable it. The sender address must be the account or a verified alias.
                          </p>
                        ) : (
                          <p className="text-xs text-muted-foreground rounded-md bg-muted/60 p-2.5 leading-relaxed">
                            Your own domain or another provider. Encryption is mandatory and certificates are always verified.
                          </p>
                        )}
                        <FormMessage />
                      </FormItem>
                    )} />

                    {provider === "gmail" ? (
                      <div className="space-y-2">
                        <div className="text-sm font-medium">Connection</div>
                        <div className="grid grid-cols-2 gap-2">
                          {([["starttls", "587 STARTTLS"], ["tls", "465 Implicit TLS"]] as const).map(([m, label]) => (
                            <button type="button" key={m} disabled={busy} onClick={() => setGmailMode(m)} data-testid={`button-gmail-${m}`}
                              className={`rounded-md border px-3 py-2 text-sm font-mono text-left ${security === m ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"}`}>
                              smtp.gmail.com:{label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="grid grid-cols-[1fr_110px] gap-3">
                        <FormField control={form.control} name="host" render={({ field }) => (
                          <FormItem>
                            <FormLabel>Host</FormLabel>
                            <FormControl><Input {...field} disabled={busy} placeholder="smtp.example.net" className="font-mono" data-testid="input-host" /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )} />
                        <FormField control={form.control} name="port" render={({ field }) => (
                          <FormItem>
                            <FormLabel>Port</FormLabel>
                            <FormControl><Input {...field} type="number" min={1} max={65535} disabled={busy} className="font-mono" data-testid="input-port" /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )} />
                        <FormField control={form.control} name="security" render={({ field }) => (
                          <FormItem className="col-span-2">
                            <FormLabel>Encryption</FormLabel>
                            <FormControl>
                              <RadioGroup disabled={busy} value={field.value} onValueChange={field.onChange} className="grid grid-cols-2 gap-2">
                                {([["starttls", "STARTTLS (usually 587)"], ["tls", "Implicit TLS (usually 465)"]] as const).map(([s, label]) => (
                                  <label key={s} className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm cursor-pointer ${field.value === s ? "border-primary bg-primary/5" : "border-border"}`}>
                                    <RadioGroupItem value={s} data-testid={`radio-security-${s}`} /> {label}
                                  </label>
                                ))}
                              </RadioGroup>
                            </FormControl>
                            <FormDescription>Unencrypted SMTP is not offered.</FormDescription>
                          </FormItem>
                        )} />
                      </div>
                    )}

                    <div className="grid sm:grid-cols-2 gap-3">
                      <FormField control={form.control} name="username" render={({ field }) => (
                        <FormItem>
                          <FormLabel>Username {provider === "custom" && <span className="text-muted-foreground font-normal">(optional)</span>}</FormLabel>
                          <FormControl><Input {...field} disabled={busy} className="font-mono" autoComplete="off" data-testid="input-username" /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )} />
                      <FormField control={form.control} name="password" render={({ field }) => (
                        <FormItem>
                          <FormLabel className="flex items-center justify-between">
                            <span>{provider === "gmail" ? "App password" : "Password"}</span>
                            <span className="text-[11px] font-mono text-muted-foreground" data-testid="text-password-state">
                              {config?.hasPassword ? "saved" : "none saved"}
                            </span>
                          </FormLabel>
                          <FormControl>
                            <Input {...field} type="password" autoComplete="new-password" disabled={busy || !secureCtx || removePassword}
                              placeholder={config?.hasPassword ? "Leave blank to keep saved" : "Not set"} className="font-mono" data-testid="input-password" />
                          </FormControl>
                          <FormDescription>Write-only. Never shown again after saving.</FormDescription>
                          <FormMessage />
                        </FormItem>
                      )} />
                    </div>
                    {config?.hasPassword && (
                      <FormField control={form.control} name="removePassword" render={({ field }) => (
                        <FormItem className="flex items-center gap-2 space-y-0">
                          <FormControl>
                            <Checkbox checked={field.value} disabled={busy || !!password} onCheckedChange={(c) => field.onChange(c === true)} data-testid="checkbox-remove-password" />
                          </FormControl>
                          <FormLabel className="font-normal text-sm">Remove saved password on save</FormLabel>
                        </FormItem>
                      )} />
                    )}

                    <div className="grid sm:grid-cols-2 gap-3">
                      <FormField control={form.control} name="fromEmail" render={({ field }) => (
                        <FormItem>
                          <FormLabel>From address</FormLabel>
                          <FormControl><Input {...field} disabled={busy} placeholder="alerts@isp.example" className="font-mono" data-testid="input-from-email" /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )} />
                      <FormField control={form.control} name="fromName" render={({ field }) => (
                        <FormItem>
                          <FormLabel>Sender name</FormLabel>
                          <FormControl><Input {...field} disabled={busy} placeholder="Xoddy IPDR" data-testid="input-from-name" /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )} />
                    </div>

                    <FormField control={form.control} name="recipients" render={({ field }) => (
                      <FormItem>
                        <FormLabel className="flex items-center justify-between">
                          <span>Alert recipients</span>
                          <span className={`text-[11px] font-mono ${recipientCount > 20 ? "text-destructive" : "text-muted-foreground"}`} data-testid="text-recipient-count">{recipientCount}/20</span>
                        </FormLabel>
                        <FormControl><Textarea {...field} disabled={busy} rows={4} placeholder={"noc@isp.example\nonduty@isp.example"} className="font-mono text-xs" data-testid="input-recipients" /></FormControl>
                        <FormDescription>One plain address per line. No display names.</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )} />

                    <FormField control={form.control} name="alertsEnabled" render={({ field }) => (
                      <FormItem className={`flex items-start justify-between gap-4 rounded-md border p-3 ${field.value ? "border-primary/50 bg-primary/5" : ""}`}>
                        <div>
                          <FormLabel>Send system alert emails</FormLabel>
                          <FormDescription>
                            {field.value
                              ? "Once saved, new alerts are queued to every recipient."
                              : "Off. Disabling stops further queued sends; a send already in progress cannot be recalled."}
                          </FormDescription>
                        </div>
                        <FormControl><Switch disabled={busy} checked={field.value} onCheckedChange={field.onChange} data-testid="switch-alerts" /></FormControl>
                      </FormItem>
                    )} />

                    <div className="flex flex-wrap items-center gap-3 pt-2 border-t">
                      <Button type="submit" disabled={busy || !dirty || (!!password && !secureCtx)} data-testid="button-save">
                        {save.isPending ? "Saving..." : "Save settings"}
                      </Button>
                      {dirty ? (
                        <>
                          <Button type="button" variant="ghost" disabled={busy} onClick={discard} data-testid="button-discard">Discard</Button>
                          <span className="text-xs text-amber-700" data-testid="text-unsaved">
                            Unsaved edits{password ? " (new password pending)" : ""}{removePassword ? " (password will be removed)" : ""}
                          </span>
                        </>
                      ) : config ? (
                        <span className="text-xs text-muted-foreground" data-testid="text-saved">All changes saved</span>
                      ) : null}
                      {alertsEnabled && !config?.alertsEnabled && dirty && <span className="text-xs text-muted-foreground">Confirmation required to enable alerts.</span>}
                    </div>
                  </form>
                </Form>
              </CardContent>
            </Card>

            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base"><Send className="size-4 text-primary" /> Test email</CardTitle>
                  <CardDescription>Uses the saved revision. SMTP acceptance does not guarantee inbox delivery.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="space-y-1.5">
                    <label className="text-xs uppercase tracking-wider text-muted-foreground" htmlFor="test-recipient">Recipient</label>
                    <Input id="test-recipient" value={recipient} onChange={(e) => setRecipient(e.target.value)} disabled={busy} className="font-mono" placeholder="you@isp.example" data-testid="input-test-recipient" />
                  </div>
                  <Button className="w-full" onClick={() => setConfirmTest(true)} disabled={!canTest} data-testid="button-send-test">
                    <Send className="size-4 mr-1.5" />
                    {test.isPending ? "Sending test..." : cooldownLeft > 0 ? `Wait ${cooldownLeft}s` : "Send test email"}
                  </Button>
                  <p className="text-xs text-muted-foreground" data-testid="text-test-hint">
                    {!config ? "Save settings first." : status.sendingPaused ? "Unavailable while sending is paused." : dirty ? "Save or discard edits first; tests use the saved configuration." : !recipientValid ? "Enter a plain recipient address." : `Revision ${config.revision.slice(0, 8)}`}
                  </p>
                  {testError && <p className="text-sm text-destructive" data-testid="text-test-error">{testError}</p>}
                  {shownTest && (
                    <div className="rounded-md border p-3 space-y-1.5" data-testid="panel-test-result">
                      <div className="flex items-center justify-between gap-2">
                        <TestBadge t={shownTest} />
                        <span className="text-[11px] text-muted-foreground font-mono">{fmt(shownTest.checkedAt)}</span>
                      </div>
                      <p className="text-xs break-words" data-testid="text-test-message">{shownTest.message}</p>
                      {shownTest.state === "unknown" && <p className="text-xs text-amber-700">The server could not confirm the outcome. Check the recipient mailbox before retrying.</p>}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center justify-between gap-2 text-base">
                    <span className="flex items-center gap-2"><Inbox className="size-4 text-primary" /> Alert queue</span>
                    <Button size="icon" variant="ghost" className="size-7" onClick={() => { pollUntil.current = Date.now() + POLL_WINDOW_MS; query.refetch(); }} disabled={query.isFetching} data-testid="button-refresh-queue">
                      <RefreshCw className={`size-3.5 ${query.isFetching ? "animate-spin" : ""}`} />
                    </Button>
                  </CardTitle>
                  <CardDescription>Updated {fmt(new Date(query.dataUpdatedAt).toISOString())}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {status.queueError && (
                    <p className="text-xs text-destructive rounded-md bg-destructive/10 p-2.5" data-testid="text-queue-error">Queue status unavailable: {status.queueError}</p>
                  )}
                  {q ? (
                    <>
                      <div className="grid grid-cols-4 gap-px rounded-md overflow-hidden border bg-border text-center" data-testid="grid-queue-counts">
                        {([["pending", q.pending, ""], ["sending", q.sending, ""], ["sent", q.sent, "text-emerald-700"], ["failed", q.failed, q.failed ? "text-destructive" : ""],
                          ["unknown", q.unknown, q.unknown ? "text-amber-700" : ""], ["cancelled", q.cancelled, ""], ["dropped", q.dropped, q.dropped ? "text-amber-700" : ""]] as const).map(([k, v, c]) => (
                          <div key={k} className="bg-card py-2">
                            <div className={`font-mono text-base font-semibold ${c}`} data-testid={`text-queue-${k}`}>{v}</div>
                            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{k}</div>
                          </div>
                        ))}
                        <div className="bg-card" />
                      </div>
                      <div>
                        <Row label="Last sent" value={fmt(q.lastSentAt)} testId="text-last-sent" />
                        <Row label="Last failure" value={q.lastFailure ?? "-"} mono testId="text-last-failure" />
                      </div>
                      {q.recent.length > 0 ? (
                        <ul className="divide-y text-xs" data-testid="list-recent">
                          {q.recent.map((d) => (
                            <li key={d.id} className="py-1.5" data-testid={`row-delivery-${d.id}`}>
                              <div className="flex justify-between gap-2">
                                <span className="font-mono truncate">{d.recipient}</span>
                                <span className={`font-mono shrink-0 ${d.state === "failed" ? "text-destructive" : d.state === "unknown" ? "text-amber-700" : d.state === "sent" ? "text-emerald-700" : "text-muted-foreground"}`}>{d.state}</span>
                              </div>
                              <div className="text-muted-foreground flex justify-between gap-2">
                                <span>{fmt(d.createdAt)}</span><span>{d.attempts} attempt{d.attempts === 1 ? "" : "s"}</span>
                              </div>
                              {d.lastError && <div className="text-destructive break-words">{d.lastError}</div>}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-muted-foreground text-center py-3">No recent deliveries.</p>
                      )}
                    </>
                  ) : !status.queueError ? (
                    <div className="text-center py-6 text-sm text-muted-foreground">
                      <BellRing className="size-6 mx-auto mb-2 opacity-50" />
                      No queue status reported.
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base"><Mail className="size-4 text-primary" /> Deliverability</CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="text-xs text-muted-foreground space-y-1 list-disc pl-4">
                    <li>This console does not host mail or manage DNS.</li>
                    <li>Publish SPF, DKIM and DMARC for the sender domain at your mail provider and DNS host.</li>
                    <li>The from address must be a sender your provider allows for this account.</li>
                    <li>Settings persist on this server only.</li>
                  </ul>
                </CardContent>
              </Card>
            </div>
          </div>
        </>
      )}

      <AlertDialog open={!!confirmEnable} onOpenChange={(o) => !o && setConfirmEnable(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Enable system alert emails?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>After saving, new system alerts will be emailed to {confirmEnable ? parseList(confirmEnable.recipients).length : 0} recipient(s){status?.sendingPaused ? " once sending is unpaused" : ""}.</p>
                <p>No test email is sent by saving.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-enable">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { const v = confirmEnable; setConfirmEnable(null); if (v) doSave(v); }} data-testid="button-confirm-enable">Enable and save</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmTest} onOpenChange={setConfirmTest}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send a test email?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>One message to <span className="font-mono font-medium text-foreground">{recipient.trim()}</span> using revision <span className="font-mono">{config?.revision.slice(0, 8)}</span>.</p>
                <p>Further tests are blocked for 60 seconds.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-test">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={runTest} data-testid="button-confirm-test">Send test</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
