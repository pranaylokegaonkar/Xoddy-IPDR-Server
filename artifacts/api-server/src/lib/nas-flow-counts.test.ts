import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { GetNasListResponse, GetNasResponse } from "@workspace/api-zod";
import { flowCountsByNas, nasMetricsReader } from "./nas-flow-counts";
import nasRouter from "../routes/nas";

after(() => pool.end());

test("fresh counts preserve genuine zeros; stale and failed counts are unknown", async () => {
  const fresh = await flowCountsByNas([1, 2], async () => ({
    stale: false, nasCounts: [{ nasId: 1, count: 23 }, { nasId: 99, count: 12 }],
  }));
  assert.deepEqual([...fresh], [[1, 23], [2, 0]]);
  const stale = await flowCountsByNas([1], async () => ({ stale: true, nasCounts: [{ nasId: 1, count: 23 }] }));
  assert.equal(stale.get(1), null);
  const unavailable = await flowCountsByNas([1], async () => { throw new Error("statistics unavailable"); });
  assert.equal(unavailable.get(1), null);
  assert.equal((await flowCountsByNas([], async () => { throw new Error("must not read"); })).size, 0);
});

test("NAS list and device details stay HTTP 200 when staging fails, then recover", async (t) => {
  const row = {
    id: 17, name: "Test NAS", ipAddress: "192.0.2.17", flowVersion: "v9",
    location: null, description: null, enabled: true, lastSeenAt: new Date(), createdAt: new Date(),
  };
  t.mock.method(db, "select", (() => {
    const result = Promise.resolve([row]);
    return Object.assign(result, {
      from: () => result, orderBy: () => result, where: () => result,
    });
  }) as unknown as typeof db.select);
  let mode: "failed" | "stale" | "fresh" = "failed";
  t.mock.method(nasMetricsReader, "read", async () => {
    if (mode === "failed") throw new Error("statistics unavailable");
    return { stale: mode === "stale", nasCounts: [{ nasId: 17, count: 123 }] };
  });
  const app = express();
  app.use(nasRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const next of ["failed", "stale", "fresh"] as const) {
      mode = next;
      const response = await fetch(`${base}/nas`);
      assert.equal(response.status, 200);
      const [device] = GetNasListResponse.parse(await response.json());
      assert.equal(device.name, row.name);
      assert.equal(device.flowCount, mode === "fresh" ? 123 : null);
      const details = await fetch(`${base}/nas/17`);
      assert.equal(details.status, 200);
      assert.equal(GetNasResponse.parse(await details.json()).flowCount, mode === "fresh" ? 123 : null);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
