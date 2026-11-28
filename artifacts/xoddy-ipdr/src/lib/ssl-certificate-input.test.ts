import assert from "node:assert/strict";
import { test } from "node:test";
import { certificatePayload, emptyCertificateDraft, hasCertificateDraft, CERT_MAX, KEY_MAX } from "./ssl-certificate-input";

const pasted = () => ({
  ...emptyCertificateDraft(), mode: "paste" as const,
  certificateText: "  certificate draft\n", privateKeyText: "  key draft\n",
});

test("paste and file modes produce the same existing API fields", async () => {
  const expected = { certificatePem: "certificate draft", privateKeyPem: "key draft" };
  assert.deepEqual(await certificatePayload(pasted(), false), expected);
  const files = {
    ...emptyCertificateDraft(),
    certificateFile: new File(["certificate draft"], "fullchain.pem"),
    privateKeyFile: new File(["key draft"], "private.key"),
  };
  assert.deepEqual(await certificatePayload(files, false), expected);
  assert.equal(hasCertificateDraft(files), true);
  assert.equal(hasCertificateDraft(pasted()), true);
});

test("first save and replacements require both certificate and key", async () => {
  await assert.rejects(certificatePayload(emptyCertificateDraft(), false), /first save/);
  for (const saved of [false, true]) {
    await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "" }, saved), /both/);
    await assert.rejects(certificatePayload({ ...pasted(), certificateText: " " }, saved), /both/);
    await assert.rejects(certificatePayload({
      ...emptyCertificateDraft(), privateKeyFile: new File(["key"], "private.key"),
    }, saved), /both/);
  }
});

test("blank inputs keep the saved certificate without resending secrets, including over HTTP", async () => {
  assert.deepEqual(await certificatePayload(emptyCertificateDraft(), true), {});
  assert.deepEqual(await certificatePayload({
    ...emptyCertificateDraft(), mode: "paste", certificateText: " ", privateKeyText: "\n",
  }, true), {});
  const reset = emptyCertificateDraft();
  assert.equal(hasCertificateDraft(reset), false);
  assert.equal(reset.privateKeyText, "");
  assert.equal(reset.privateKeyFile, null);
});

test("only the selected input method contributes to the request", async () => {
  const draft = {
    ...pasted(), certificateFile: new File(["file cert"], "cert.pem"),
    privateKeyFile: new File(["file key"], "key.pem"),
  };
  assert.deepEqual(await certificatePayload(draft, false),
    { certificatePem: "certificate draft", privateKeyPem: "key draft" });
  assert.deepEqual(await certificatePayload({ ...draft, mode: "files" }, false),
    { certificatePem: "file cert", privateKeyPem: "file key" });
});

test("both modes enforce byte limits and reject empty files without echoing key contents", async () => {
  await assert.rejects(certificatePayload({ ...pasted(), certificateText: "a".repeat(CERT_MAX + 1) }, false), /64 KiB/);
  await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "a".repeat(KEY_MAX + 1) }, false), /16 KiB/);
  await assert.rejects(certificatePayload({ ...pasted(), privateKeyText: "é".repeat(KEY_MAX / 2 + 1) }, false), /16 KiB/);
  const files = {
    ...emptyCertificateDraft(), certificateFile: new File(["cert"], "cert.pem"),
    privateKeyFile: new File(["a".repeat(KEY_MAX + 1)], "key.pem"),
  };
  await assert.rejects(certificatePayload(files, false), /16 KiB/);
  await assert.rejects(certificatePayload({
    ...files, privateKeyFile: new File(["key"], "key.pem"), certificateFile: new File(["a".repeat(CERT_MAX + 1)], "cert.pem"),
  }, false), /64 KiB/);
  await assert.rejects(certificatePayload({ ...files, privateKeyFile: new File([""], "empty.key") }, false), /empty/);
});
