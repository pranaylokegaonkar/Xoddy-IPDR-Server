import assert from "node:assert/strict";
import { test } from "node:test";
import { certificatePayload, emptyCertificateDraft, hasCertificateDraft, CERT_MAX, KEY_MAX } from "./ssl-certificate-input";

const pasted = () => ({
  ...emptyCertificateDraft(), mode: "paste" as const,
  certificateText: "  certificate draft\n", privateKeyText: "  key draft\n",
});

test("paste and file modes produce the same existing API fields", async () => {
  const expected = { certificatePem: "certificate draft", privateKeyPem: "key draft" };
  assert.deepEqual(await certificatePayload(pasted(), false, true), expected);
  const files = {
    ...emptyCertificateDraft(),
    certificateFile: new File(["certificate draft"], "fullchain.pem"),
    privateKeyFile: new File(["key draft"], "private.key"),
  };
  assert.deepEqual(await certificatePayload(files, false, true), expected);
  assert.equal(hasCertificateDraft(files), true);
  assert.equal(hasCertificateDraft(pasted()), true);
});

test("first save and replacements require both certificate and key", async () => {
  await assert.rejects(certificatePayload(emptyCertificateDraft(), false, true), /first save/);
  for (const saved of [false, true]) {
    await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "" }, saved, true), /both/);
    await assert.rejects(certificatePayload({ ...pasted(), certificateText: " " }, saved, true), /both/);
    await assert.rejects(certificatePayload({
      ...emptyCertificateDraft(), privateKeyFile: new File(["key"], "private.key"),
    }, saved, true), /both/);
  }
});

test("blank inputs keep the saved certificate without resending secrets, including over HTTP", async () => {
  assert.deepEqual(await certificatePayload(emptyCertificateDraft(), true, false), {});
  assert.deepEqual(await certificatePayload({
    ...emptyCertificateDraft(), mode: "paste", certificateText: " ", privateKeyText: "\n",
  }, true, true), {});
  const reset = emptyCertificateDraft();
  assert.equal(hasCertificateDraft(reset), false);
  assert.equal(reset.privateKeyText, "");
  assert.equal(reset.privateKeyFile, null);
});

test("paste and upload cannot bypass the plain HTTP protection", async () => {
  await assert.rejects(certificatePayload(pasted(), false, false), /HTTPS or a localhost SSH tunnel/);
  await assert.rejects(certificatePayload({
    ...emptyCertificateDraft(), certificateFile: new File(["cert"], "cert.pem"),
    privateKeyFile: new File(["key"], "key.pem"),
  }, false, false), /HTTPS or a localhost SSH tunnel/);
});

test("both modes enforce byte limits and reject empty files without echoing key contents", async () => {
  await assert.rejects(certificatePayload({ ...pasted(), certificateText: "a".repeat(CERT_MAX + 1) }, false, true), /64 KiB/);
  await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "a".repeat(KEY_MAX + 1) }, false, true), /16 KiB/);
  await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "é".repeat(KEY_MAX / 2 + 1) }, false, true), /16 KiB/);
  const files = {
    ...emptyCertificateDraft(), certificateFile: new File(["cert"], "cert.pem"),
    privateKeyFile: new File(["a".repeat(KEY_MAX + 1)], "key.pem"),
  };
  await assert.rejects(certificatePayload(files, false, true), /16 KiB/);
  await assert.rejects(certificatePayload({
    ...files, privateKeyFile: new File(["key"], "key.pem"), certificateFile: new File(["a".repeat(CERT_MAX + 1)], "cert.pem"),
  }, false, true), /64 KiB/);
  await assert.rejects(certificatePayload({ ...files, privateKeyFile: new File([""], "empty.key") }, false, true), /empty/);
});
