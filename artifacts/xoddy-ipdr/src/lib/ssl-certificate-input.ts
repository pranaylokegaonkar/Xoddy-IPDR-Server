import type { SslDomainInput } from "@workspace/api-client-react";

export const CERT_MAX = 65536;
export const KEY_MAX = 16384;

export interface CertificateDraft {
  mode: "files" | "paste";
  certificateFile: File | null;
  privateKeyFile: File | null;
  certificateText: string;
  privateKeyText: string;
}

export const emptyCertificateDraft = (): CertificateDraft => ({
  mode: "files", certificateFile: null, privateKeyFile: null, certificateText: "", privateKeyText: "",
});

export function hasCertificateDraft(draft: CertificateDraft): boolean {
  return !!(draft.certificateFile || draft.privateKeyFile || draft.certificateText || draft.privateKeyText);
}

export async function certificatePayload(
  draft: CertificateDraft, hasSavedCertificate: boolean, secureConnection: boolean,
): Promise<Pick<SslDomainInput, "certificatePem" | "privateKeyPem">> {
  const hasCertificate = draft.mode === "files" ? !!draft.certificateFile : !!draft.certificateText.trim();
  const hasKey = draft.mode === "files" ? !!draft.privateKeyFile : !!draft.privateKeyText.trim();
  if ((hasCertificate || hasKey) && !secureConnection) {
    throw new Error("Certificate and private key entry requires HTTPS or a localhost SSH tunnel. Pasting does not bypass this protection.");
  }
  if (hasCertificate !== hasKey) {
    throw new Error("Provide both the certificate chain and private key, or leave both blank to keep the saved certificate.");
  }
  if (!hasCertificate) {
    if (!hasSavedCertificate) throw new Error("A certificate chain and private key are required for the first save.");
    return {};
  }
  async function read(file: File | null, text: string, max: number, label: string): Promise<string> {
    if (draft.mode === "files" && file!.size > max) throw new Error(`${label} exceeds ${max / 1024} KiB.`);
    const value = draft.mode === "files" ? await file!.text() : text.trim();
    if (!value.trim()) throw new Error(`${label} is empty.`);
    if (new TextEncoder().encode(value).byteLength > max) throw new Error(`${label} exceeds ${max / 1024} KiB.`);
    return value;
  }
  return {
    certificatePem: await read(draft.certificateFile, draft.certificateText, CERT_MAX, "Certificate chain"),
    privateKeyPem: await read(draft.privateKeyFile, draft.privateKeyText, KEY_MAX, "Private key"),
  };
}
