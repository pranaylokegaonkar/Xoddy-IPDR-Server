import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { pool } from "@workspace/db";
import { GetDashboardSummaryResponse, GetDashboardStorageResponse, GetDashboardFlowsResponse } from "@workspace/api-zod";
import dashboard from "../routes/dashboard";
import { dashboardFlowPool } from "./dashboard-flows";

test("read-only dashboard routes: real metrics and flow failure isolated from summary", {
  skip: process.env.RUN_DB_INTEGRATION !== "1",
  timeout: 30000,
}, async () => {
  // Isolated loopback HTTP harness; no auth bypass is added to the running app.
  const app = express();
  app.use((req, _res, next) => {
    req.log = { warn() {} } as unknown as typeof req.log;
    next();
  });
  app.use(dashboard);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const summary = await fetch(`${base}/dashboard/summary`);
    assert.equal(summary.status, 200);
    const summaryData = GetDashboardSummaryResponse.parse(await summary.json());
    assert.ok(summaryData.totalNas >= 0);
    assert.equal(summaryData.activeNas + summaryData.inactiveNas, summaryData.totalNas);

    const storage = await fetch(`${base}/dashboard/storage`);
    assert.equal(storage.status, 200);
    const storageData = GetDashboardStorageResponse.parse(await storage.json());
    assert.ok(storageData.archiveBytes >= 0);
    assert.ok(storageData.currentBytes >= 0);

    const flows = await fetch(`${base}/dashboard/flows`);
    assert.equal(flows.status, 200);
    const flowData = GetDashboardFlowsResponse.parse(await flows.json());
    assert.ok(flowData.flows24h >= 0);
    assert.equal(flowData.windowEnd.getTime() - flowData.windowStart.getTime(), 86400000);

    const originalConnect = dashboardFlowPool.connect;
    dashboardFlowPool.connect = (async () => { throw new Error("simulated flow pool unavailable"); }) as typeof originalConnect;
    try {
      const unavailable = await fetch(`${base}/dashboard/flows`);
      assert.equal(unavailable.status, 503);
      assert.match(await unavailable.text(), /"error":/);
      const independentSummary = await fetch(`${base}/dashboard/summary`);
      assert.equal(independentSummary.status, 200, "NAS/alerts must work when flow reads fail");
      GetDashboardSummaryResponse.parse(await independentSummary.json());
    } finally {
      dashboardFlowPool.connect = originalConnect;
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await dashboardFlowPool.end();
    await pool.end();
  }
});
