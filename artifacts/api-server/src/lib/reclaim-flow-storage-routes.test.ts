import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type Request } from "express";
import router from "../routes/storage-maintenance";

test("cleanup endpoint denies anonymous, viewer, operator and unconfirmed admin requests before DB access", async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.headers["x-fixture-role"];
    if (typeof role === "string") {
      req.session = { user: { id: -1, userType: role } } as unknown as Request["session"];
    }
    next();
  });
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    for (const [role, body, expected] of [
      ["", { confirmation: "RECLAIM_EMPTY_FLOW_TABLE" }, 401],
      ["viewer", { confirmation: "RECLAIM_EMPTY_FLOW_TABLE" }, 403],
      ["operator", { confirmation: "RECLAIM_EMPTY_FLOW_TABLE" }, 403],
      ["admin", {}, 400],
      ["admin", { confirmation: "DELETE_ALL" }, 400],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${address.port}/dashboard/storage/reclaim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(role ? { "x-fixture-role": role } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, expected);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
