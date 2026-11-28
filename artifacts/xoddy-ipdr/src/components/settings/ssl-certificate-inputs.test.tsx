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

test("HTTP allows file and paste entry with a warning; only saving disables controls", () => {
  for (const mode of ["files", "paste"] as const) {
    const insecure = markup(false, mode);
    assert.match(insecure, /Certificate entry is allowed over HTTP/);
    assert.match(insecure, /private key will be sent without encryption/);
    const pattern = mode === "files" ? /<input\b[^>]*type="file"[^>]*>/g : /<textarea\b[^>]*>/g;
    const enabled = insecure.match(pattern) ?? [];
    assert.equal(enabled.length, 2);
    assert.ok(enabled.every(field => !/\sdisabled=""/.test(field)));
    for (const secure of [false, true]) {
      const fields = markup(secure, mode, true).match(pattern) ?? [];
      assert.equal(fields.length, 2);
      assert.ok(fields.every(field => /\sdisabled=""/.test(field)));
    }
  }
});
