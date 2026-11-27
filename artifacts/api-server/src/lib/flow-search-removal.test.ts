import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import express from "express";
import flowsRouter from "../routes/flows";
import oldSearchRouter from "../routes/old-search";

test("live search/export are absent; archive search routes remain registered", async () => {
  // Loopback-only route harness, without changing the app's auth middleware.
  // Invalid archive input is rejected before any DB access or workspace creation.
  const app = express();
  app.use(express.json());
  app.use(flowsRouter, oldSearchRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const endpoint of ["/flows/search", "/flows/export"]) {
      const response = await fetch(`${base}${endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 404, `${endpoint} must not expose live rows`);
    }
    for (const endpoint of ["/old-search/archives", "/old-search/sessions"]) {
      const response = await fetch(`${base}${endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 400, `${endpoint} must retain its input validation`);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("navigation and legacy links only open Old Search; its shared schemas survive codegen", async () => {
  const root = new URL("../../../../", import.meta.url);
  const [page, sidebar, spec] = await Promise.all([
    readFile(new URL("artifacts/xoddy-ipdr/src/pages/flows.tsx", root), "utf8"),
    readFile(new URL("artifacts/xoddy-ipdr/src/components/layout/sidebar.tsx", root), "utf8"),
    readFile(new URL("lib/api-spec/openapi.yaml", root), "utf8"),
  ]);
  assert.doesNotMatch(page + sidebar, /Current Day Search|CurrentFlowSearch|current-flow-search/);
  assert.match(page, /<Redirect to="\/flows\/old" replace/);
  assert.match(page, /<OldSearch/);
  assert.doesNotMatch(spec, /operationId: (searchFlows|exportFlows)\b/);
  for (const shared of ["FlowRecord", "FlowSearch", "FlowSearchResult", "FlowExport"]) {
    assert.ok(spec.includes(`    ${shared}:`), `Old Search still needs ${shared}`);
  }
});
