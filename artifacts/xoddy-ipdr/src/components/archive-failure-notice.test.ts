import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArchiveFailureNotice } from "./archive-failure-notice";

test("archive failure and recovery instructions remain visible during and after a timeout", () => {
  const message = "Worker exceeded 5 minutes during verification; sources retained. Automatic retry after 12:00 UTC.";
  for (const running of [true, false]) {
    const html = renderToStaticMarkup(createElement(ArchiveFailureNotice, { message, running }));
    assert.match(html, /role="alert"/);
    assert.ok(html.includes(message));
    assert.match(html, /Do not remove staging files/);
    assert.match(html, running ? /Wait for the current operation/ : /Compress Now retries the same frozen batch/);
  }
});

test("no archive error renders no failure warning", () => {
  assert.equal(renderToStaticMarkup(createElement(ArchiveFailureNotice, { message: null, running: false })), "");
});
