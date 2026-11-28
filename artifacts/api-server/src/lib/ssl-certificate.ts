import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export class SslInputError extends Error {}
export type CertificateType = "normal" | "wildcard";
export interface CertificateInput {
  hostname: string;
  certificateType: CertificateType;
  redirectToDomain: boolean;
  certificatePem: string;
  privateKeyPem: string;
}

export function normalizeHostname(value: string): string {
  const hostname = domainToASCII(value.trim().toLowerCase());
  if (!hostname || hostname.length > 253 || isIP(hostname) || !hostname.includes(".") ||
      !hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /[/:\\@?#\s*]/.test(value.trim())) {
    throw new SslInputError("Enter a concrete domain such as ipdr.example.com, without a scheme, port, path or wildcard.");
  }
  return hostname;
}

/** Used both by the unprivileged API and the independently installed root helper. */
export function validateCertificate(input: CertificateInput, now = Date.now()) {
  const hostname = normalizeHostname(input.hostname);
  if (!["normal", "wildcard"].includes(input.certificateType) || typeof input.redirectToDomain !== "boolean") {
    throw new SslInputError("Choose a normal or wildcard certificate and an explicit redirect setting.");
  }
  if (typeof input.certificatePem !== "string" || typeof input.privateKeyPem !== "string" ||
      Buffer.byteLength(input.certificatePem) > 65536 || Buffer.byteLength(input.privateKeyPem) > 16384) {
    throw new SslInputError("Certificate chain must be at most 64 KiB and private key at most 16 KiB.");
  }
  const blocks = input.certificatePem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (!blocks.length || blocks.length > 12 ||
      input.certificatePem.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, "").trim()) {
    throw new SslInputError("Upload a PEM leaf certificate followed by its intermediate certificates (maximum 12).");
  }
  try {
    const chain = blocks.map(block => new X509Certificate(block));
    const leaf = chain[0]!;
    for (const cert of chain) {
      if (Date.parse(cert.validFrom) > now) throw new SslInputError("A certificate in the uploaded chain is not yet valid.");
      if (Date.parse(cert.validTo) <= now) throw new SslInputError("A certificate in the uploaded chain has expired.");
    }
    if (leaf.ca) throw new SslInputError("The first certificate must be a server certificate, not a CA.");
    if (leaf.keyUsage?.length && !leaf.keyUsage.includes("1.3.6.1.5.5.7.3.1") &&
        !leaf.keyUsage.includes("2.5.29.37.0")) {
      throw new SslInputError("The certificate does not permit TLS server authentication.");
    }
    // Disallow legacy CN-only matching and partial/multi-label wildcard matching.
    const match = leaf.checkHost(hostname, { subject: "never", wildcards: true,
      partialWildcards: false, multiLabelWildcards: false, singleLabelSubdomains: false });
    if (!match) throw new SslInputError("The certificate SANs do not cover the configured domain.");
    if (input.certificateType === "wildcard" && !match.startsWith("*.")) {
      // An apex explicitly included alongside a wildcard is valid too.
      const labels = hostname.split(".");
      const sanWildcards = leaf.subjectAltName?.split(", ").filter(s => s.startsWith("DNS:*.")).map(s => s.slice(4)) ?? [];
      if (!sanWildcards.some(s => s === `*.${hostname}` || s === `*.${labels.slice(1).join(".")}`)) {
        throw new SslInputError("Wildcard mode requires a wildcard SAN covering this domain or its subdomains.");
      }
    }
    for (let index = 0; index < chain.length - 1; index++) {
      const child = chain[index]!, issuer = chain[index + 1]!;
      if (!issuer.ca || !child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
        throw new SslInputError("Certificate chain is invalid or out of order; place the leaf first, followed by its issuers.");
      }
    }
    const key = createPrivateKey({ key: input.privateKeyPem, format: "pem" });
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" });
    if (!publicKey.equals(leaf.publicKey.export({ format: "der", type: "spki" }))) {
      throw new SslInputError("The private key does not match the certificate.");
    }
    if ((key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") &&
        (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new SslInputError("RSA private keys must be at least 2048 bits.");
    }
    createSecureContext({
      cert: blocks.join("\n"), key: key.export({ format: "pem", type: "pkcs8" }),
      minVersion: "TLSv1.2",
    });
    return {
      hostname, certificateType: input.certificateType, redirectToDomain: input.redirectToDomain,
      certificatePem: blocks.join("\n") + "\n",
      // Canonical serialization rejects encrypted/malformed keys without retaining trailing input.
      privateKeyPem: key.export({ format: "pem", type: "pkcs8" }).toString(),
      certificate: {
        subject: leaf.subject, issuer: leaf.issuer, sans: leaf.subjectAltName ?? "",
        validFrom: new Date(leaf.validFrom).toISOString(), validTo: new Date(leaf.validTo).toISOString(),
        fingerprint: leaf.fingerprint256, chainLength: chain.length,
      },
    };
  } catch (error) {
    if (error instanceof SslInputError) throw error;
    // Crypto errors can echo supplied material. Never propagate their raw text.
    throw new SslInputError("Unable to read the certificate/private key. Use an unencrypted PEM key and a valid PEM certificate chain.");
  }
}
