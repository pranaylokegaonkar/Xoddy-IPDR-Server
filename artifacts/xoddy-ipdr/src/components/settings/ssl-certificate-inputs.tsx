import * as React from "react";
import { FileKey, Upload } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { CERT_MAX, KEY_MAX, emptyCertificateDraft, type CertificateDraft } from "@/lib/ssl-certificate-input";

export function SslCertificateInputs({ draft, onChange, error, onError, busy, secureConnection, hasSavedCertificate }: {
  draft: CertificateDraft;
  onChange: (draft: CertificateDraft) => void;
  error: string | null;
  onError: (error: string | null) => void;
  busy: boolean;
  secureConnection: boolean;
  hasSavedCertificate: boolean;
}) {
  const disabled = busy || !secureConnection;
  return (
    <div className="space-y-3">
      <div className="text-sm font-medium">Certificate & private key</div>
      <RadioGroup aria-label="Certificate input method" value={draft.mode} disabled={busy}
        className="flex flex-wrap gap-5" onValueChange={(mode) => {
          if ((mode !== "files" && mode !== "paste") || mode === draft.mode) return;
          onChange({ ...emptyCertificateDraft(), mode });
          onError(null);
        }}>
        <div className="flex items-center gap-2">
          <RadioGroupItem value="files" id="ssl-input-files" />
          <Label htmlFor="ssl-input-files">Upload files</Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem value="paste" id="ssl-input-paste" />
          <Label htmlFor="ssl-input-paste">Paste PEM</Label>
        </div>
      </RadioGroup>
      <p className="text-xs text-muted-foreground">
        {hasSavedCertificate ? "Provide both to replace the saved certificate, or leave both blank to keep it." : "Both the certificate chain and private key are required."}
        {" "}Switching methods clears these inputs.
      </p>
      {!secureConnection && (
        <div className="space-y-1 rounded-md bg-amber-500/10 p-3 text-xs text-amber-800" role="note" data-testid="text-insecure-upload">
          <p className="font-medium">Certificate entry is disabled on this plain HTTP connection.</p>
          <p>Open this page through HTTPS or a localhost SSH tunnel to enable Choose file and Paste PEM. Pasting a private key over HTTP is not safe.</p>
          <p>You can still change the hostname or redirect setting when a certificate is already saved.</p>
        </div>
      )}
      {draft.mode === "files" ? (
        <div className="grid sm:grid-cols-2 gap-3">
          <FilePick label="Certificate chain (PEM)" file={draft.certificateFile} icon={Upload}
            accept=".pem,.crt,.cer" max={CERT_MAX} testId="input-certificate" disabled={disabled}
            onPick={(file, message) => { onError(message); onChange({ ...draft, certificateFile: file }); }} />
          <FilePick label="Private key (PEM)" file={draft.privateKeyFile} icon={FileKey}
            accept=".pem,.key" max={KEY_MAX} testId="input-private-key" disabled={disabled}
            onPick={(file, message) => { onError(message); onChange({ ...draft, privateKeyFile: file }); }} />
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="ssl-certificate-pem">Certificate chain (PEM)</Label>
            <Textarea id="ssl-certificate-pem" data-testid="input-certificate-pem" rows={6}
              className="font-mono text-xs" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              disabled={disabled} value={draft.certificateText}
              placeholder={"-----BEGIN CERTIFICATE-----\nPaste the certificate and any intermediate certificates\n-----END CERTIFICATE-----"}
              onChange={(e) => { onError(null); onChange({ ...draft, certificateText: e.target.value }); }} />
            <p className="text-xs text-muted-foreground">Maximum 64 KiB. Include the complete certificate chain in PEM format.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ssl-private-key-pem">Private key (PEM)</Label>
            <Textarea id="ssl-private-key-pem" data-testid="input-private-key-pem" rows={6}
              className="font-mono text-xs" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              disabled={disabled} value={draft.privateKeyText}
              placeholder={"-----BEGIN PRIVATE KEY-----\nPaste the matching private key\n-----END PRIVATE KEY-----"}
              onChange={(e) => { onError(null); onChange({ ...draft, privateKeyText: e.target.value }); }} />
            <p className="text-xs text-muted-foreground">Maximum 16 KiB. Include BEGIN/END lines. The saved private key is never displayed again.</p>
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {draft.mode === "files" ? "Files are read in your browser only when you save." : "Pasted contents are sent only when you save."}
        {" "}Inputs are cleared after a successful save or Discard. Saving does not activate HTTPS.
      </p>
      {error && <p className="text-sm text-destructive" role="alert" data-testid="text-file-error">{error}</p>}
    </div>
  );
}

function FilePick({ label, file, icon: Icon, accept, max, testId, disabled, onPick }: {
  label: string; file: File | null; icon: typeof Upload; accept: string;
  max: number; testId: string; disabled: boolean;
  onPick: (file: File | null, error: string | null) => void;
}) {
  const ref = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => { if (!file && ref.current) ref.current.value = ""; }, [file]);
  return (
    <div className={`space-y-2 rounded-md border border-dashed p-3 ${disabled ? "opacity-60" : ""}`}>
      <Label htmlFor={testId} className="flex items-center gap-2">
        <Icon className="size-4 shrink-0 text-muted-foreground" />{label}
      </Label>
      <Input ref={ref} id={testId} type="file" accept={accept} disabled={disabled}
        data-testid={testId} aria-describedby={`${testId}-help`}
        className="h-auto min-w-0 py-2 text-xs file:mr-2 file:cursor-pointer disabled:cursor-not-allowed"
        onChange={(e) => {
          const selected = e.target.files?.[0] ?? null;
          if (selected && selected.size > max) {
            e.target.value = "";
            onPick(null, `${label} exceeds ${max / 1024} KiB.`);
          } else onPick(selected, null);
        }} />
      <p id={`${testId}-help`} className="text-xs text-muted-foreground">Maximum {max / 1024} KiB.</p>
    </div>
  );
}
