import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { SslCertificateInputs } from "./ssl-certificate-inputs";
import { emptyCertificateDraft, type CertificateDraft } from "@/lib/ssl-certificate-input";

function markup(secureConnection: boolean, mode: CertificateDraft["mode"], busy = false) {
  return renderToStaticMarkup(createElement(SslCertificateInputs, {
    draft: { ...emptyCertificateDraft(), mode }, onChange: () => {}, error: null, onError: () => {},
    busy, secureConnection, hasSavedCertificate: false,
  }));
}

test("HTTPS shows accessible native file pickers, not hidden click targets", () => {
  const html = markup(true, "files");
  const files = html.match(/<input\b[^>]*type="file"[^>]*>/g) ?? [];
  assert.equal(files.length, 2);
  for (const input of files) {
    assert.doesNotMatch(input, /\sdisabled=""/);
    assert.doesNotMatch(input, /sr-only/);
  }
  assert.match(html, /for="input-certificate"/);
  assert.match(html, /for="input-private-key"/);
});

test("Paste PEM offers two enabled, labelled textareas over HTTPS", () => {
  const html = markup(true, "paste");
  const fields = html.match(/<textarea\b[^>]*>/g) ?? [];
  assert.equal(fields.length, 2);
  for (const input of fields) {
    assert.doesNotMatch(input, /\sdisabled=""/);
    assert.match(input, /autoComplete="off"/i);
    assert.match(input, /spellCheck="false"/i);
  }
  assert.match(html, /for="ssl-certificate-pem"/);
  assert.match(html, /for="ssl-private-key-pem"/);
});

test("HTTP explains disabled controls and both methods stay blocked while saving", () => {
  for (const mode of ["files", "paste"] as const) {
    const insecure = markup(false, mode);
    assert.match(insecure, /disabled on this plain HTTP connection/);
    const pattern = mode === "files" ? /<input\b[^>]*type="file"[^>]*>/g : /<textarea\b[^>]*>/g;
    for (const html of [insecure, markup(true, mode, true)]) {
      const fields = html.match(pattern) ?? [];
      assert.equal(fields.length, 2);
      assert.ok(fields.every(field => /\sdisabled=""/.test(field)));
    }
  }
});
