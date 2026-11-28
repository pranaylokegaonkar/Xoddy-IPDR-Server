import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { pool } from "@workspace/db";
import { createEmailQueue, EMAIL_QUEUE_LIMIT } from "./email-queue";
import { validateEmailSettings } from "./email-settings";

// An empty disposable schema: no live flow rows or application notifications are
// read, changed or copied. Only table definitions are reused; cleanup is exact.
test("durable outbox preserves notifications, bounds backlog, handles retries and never replays uncertain sends",
  { skip: process.env.RUN_DB_INTEGRATION !== "1" }, async t => {
    const schema = `email_fixture_${randomUUID().replace(/-/g, "")}`;
    assert.match(schema, /^email_fixture_[a-f0-9]{32}$/);
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const isolated = new pg.Pool({ ...pool.options, options: `-c search_path=${schema}`, max: 3 });
    const queue = createEmailQueue(isolated);
    const scope = validateEmailSettings({
      provider: "custom", host: "smtp.example.test", port: 587, security: "starttls",
      username: "", fromEmail: "alerts@example.test", fromName: "IPDR",
      alertRecipients: ["a@example.test", "b@example.test"], alertsEnabled: true,
    }, null);
    const notification = { type: "no_records", severity: "warning", title: "Fixture NAS stopped", message: "fixture-only in-app details", nasId: null };
    try {
      await isolated.query(`CREATE TABLE notifications(
        id serial PRIMARY KEY,type text NOT NULL,severity text NOT NULL,title text NOT NULL,message text NOT NULL,
        nas_id integer,read boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now())`);
      await isolated.query("CREATE TABLE email_deliveries (LIKE public.email_deliveries INCLUDING ALL)");
      await isolated.query("CREATE TABLE email_delivery_state (LIKE public.email_delivery_state INCLUDING ALL)");
      await t.test("only new notifications enqueue; one receipt per recipient and database unique-key suppression", async () => {
        await queue.persistNotification(notification, null);
        assert.equal((await queue.status()).pending, 0);
        const added = await queue.persistNotification(notification, scope);
        assert.equal(added.emailError, null);
        assert.equal((await queue.status()).pending, 2);
        const row = (await isolated.query("SELECT * FROM email_deliveries LIMIT 1")).rows[0];
        assert.ok(!row.body.includes(notification.message));
        assert.ok(!row.body.includes("192.0.2."));
        const duplicate = await isolated.query(`INSERT INTO email_deliveries(id,notification_id,recipient,config_revision,subject,body)
          VALUES($1,$2,$3,$4,'fixture','fixture') ON CONFLICT(notification_id,recipient) DO NOTHING`,
        [randomUUID(), row.notification_id, row.recipient, row.config_revision]);
        assert.equal(duplicate.rowCount, 0);
      });
      await t.test("concurrent claims are distinct; temporary failures back off and terminal failures stop", async () => {
        const [one, two] = await Promise.all([queue.claim(scope.revision), queue.claim(scope.revision)]);
        assert.ok(one && two); assert.notEqual(one.id, two.id);
        await queue.finish(one, { kind: "retry", message: "fixture temporary rejection" });
        await queue.finish(two, { kind: "failed", message: "fixture permanent rejection" });
        assert.equal(await queue.claim(scope.revision), null);
        const pending = (await isolated.query("SELECT * FROM email_deliveries WHERE id=$1", [one.id])).rows[0];
        assert.equal(pending.state, "pending");
        assert.ok(pending.next_attempt_at.getTime() > Date.now() + 40_000);
        await isolated.query("UPDATE email_deliveries SET attempts=4,next_attempt_at=now() WHERE id=$1", [one.id]);
        const fifth = await queue.claim(scope.revision); assert.ok(fifth);
        await queue.finish(fifth, { kind: "retry", message: "fixture retry exhausted" });
        assert.equal((await isolated.query("SELECT state FROM email_deliveries WHERE id=$1", [one.id])).rows[0].state, "failed");
      });
      await t.test("restart recovery marks abandoned sending as unknown, never resending; expiry and revision changes cancel pending", async () => {
        await queue.persistNotification(notification, scope);
        const job = await queue.claim(scope.revision); assert.ok(job);
        await isolated.query("UPDATE email_deliveries SET updated_at=now()-interval '3 minutes' WHERE id=$1", [job.id]);
        await queue.maintain(scope.revision, true);
        assert.equal((await isolated.query("SELECT state FROM email_deliveries WHERE id=$1", [job.id])).rows[0].state, "unknown");
        const second = await queue.claim(scope.revision); assert.ok(second); assert.notEqual(job.id, second.id);
        await queue.finish(second);
        assert.ok((await queue.status()).lastSentAt);
        await queue.persistNotification(notification, scope);
        await isolated.query("UPDATE email_deliveries SET created_at=now()-interval '25 hours' WHERE state='pending'");
        await queue.maintain(scope.revision, true);
        assert.equal((await queue.status()).pending, 0);
        await queue.persistNotification(notification, scope);
        await queue.maintain(randomUUID(), true);
        assert.equal((await queue.status()).pending, 0);
        await queue.persistNotification(notification, scope);
        await queue.maintain(scope.revision, false);
        assert.equal((await queue.status()).pending, 0);
        assert.equal(await queue.claim(scope.revision), null);
      });
      await t.test("queue capacity is bounded; overflow remains visible and notifications still commit", async () => {
        await isolated.query(`INSERT INTO email_deliveries(id,notification_id,recipient,config_revision,subject,body)
          SELECT 'capacity-'||n,100000+n,'capacity@example.test',$1,'fixture','fixture'
          FROM generate_series(1,$2) n`, [scope.revision, EMAIL_QUEUE_LIMIT]);
        const added = await queue.persistNotification(notification, scope);
        assert.match(added.emailError!, /queue is full/);
        assert.equal((await queue.status()).pending, EMAIL_QUEUE_LIMIT);
        assert.equal((await queue.status()).dropped, 2);
        assert.equal((await isolated.query("SELECT count(*) FROM notifications WHERE id=$1", [added.id])).rows[0].count, "1");
        // Mark only disposable fixture rows terminal, then verify bounded history.
        await isolated.query("UPDATE email_deliveries SET state='failed'");
        await queue.maintain(scope.revision, true);
        assert.ok(Number((await isolated.query("SELECT count(*) FROM email_deliveries")).rows[0].count) <= 1000);
      });
      await t.test("missing optional mail tables cannot roll back an in-app alert", async () => {
        await isolated.query("ALTER TABLE email_deliveries RENAME TO fixture_unavailable_deliveries");
        const added = await queue.persistNotification(notification, scope);
        assert.match(added.emailError!, /In-app notification was preserved/);
        assert.equal((await isolated.query("SELECT title FROM notifications WHERE id=$1", [added.id])).rows[0].title, notification.title);
        const state = (await isolated.query("SELECT dropped,last_error FROM email_delivery_state WHERE id=1")).rows[0];
        assert.equal(state.dropped, 4);
        assert.match(state.last_error, /could not be queued/);
        await isolated.query("ALTER TABLE email_delivery_state RENAME TO fixture_unavailable_state");
        const stillCreated = await queue.persistNotification(notification, scope);
        assert.match(stillCreated.emailError!, /In-app notification was preserved/);
        assert.equal((await isolated.query("SELECT count(*) FROM notifications WHERE id=$1", [stillCreated.id])).rows[0].count, "1");
      });
    } finally {
      await isolated.end();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  });
