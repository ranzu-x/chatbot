import { test, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../db.js";
import { allocateAppointmentSlot, SlotUnavailableError } from "../utils/appointmentSlotAllocation.js";
import { deliverOnce } from "../utils/outboundDelivery.js";
import { enqueueJob, webhookJobKey } from "../utils/durableJobs.js";
import { markOrderPaid } from "../services/chatPaymentService.js";
import webhookRouter from "../routes/webhook.js";
import { telegramSecretFor } from "../utils/webhookAuth.js";

after(() => pool.end());

function slotConnection({ held = 0 } = {}) {
  const writes = [];
  const conn = {
    query: async (sql, params) => {
      if (sql.includes("FROM appointment_slot_holds")) {
        assert.ok(sql.includes("FOR UPDATE"));
        return [Array.from({ length: held }, (_, id) => ({ id }))];
      }
      if (sql.startsWith("SELECT id")) {
        assert.ok(sql.includes("FOR UPDATE"));
        assert.equal(params[0], 7);
        return [[{ id: params[1], booked_count: 0, max_capacity: 1, is_active: 1 }]];
      }
      writes.push({ sql, params });
      return [{ affectedRows: 1 }];
    },
  };
  return { conn, writes };
}

test("rescheduling into a held slot rejects the move before releasing the old slot", async () => {
  const { conn, writes } = slotConnection({ held: 1 });
  await assert.rejects(
    allocateAppointmentSlot(conn, 7, { slot_id: 1, status: "confirmed" }, { slot_id: 2, status: "confirmed" }),
    { constructor: SlotUnavailableError, status: 409 }
  );
  assert.deepEqual(writes, []);
});

test("cancellation frees a slot and restoring the booking reserves it once", async () => {
  const { conn, writes } = slotConnection();
  const confirmed = { slot_id: 2, status: "confirmed" };
  const cancelled = { slot_id: "2", status: "cancelled" };
  await allocateAppointmentSlot(conn, 7, confirmed, cancelled);
  await allocateAppointmentSlot(conn, 7, cancelled, confirmed);
  await allocateAppointmentSlot(conn, 7, confirmed, { ...confirmed, slot_id: "2" });
  assert.equal(writes.length, 2);
  assert.match(writes[0].sql, /booked_count - 1/);
  assert.match(writes[1].sql, /booked_count [^ ] 1/);
});

test("a payment status update rolls back if its follow-up cannot be recorded", async (t) => {
  const operations = [];
  const conn = {
    beginTransaction: async () => { operations.push("begin"); },
    commit: async () => { operations.push("commit"); },
    rollback: async () => { operations.push("rollback"); },
    release: () => { operations.push("release"); },
    query: async (sql) => {
      if (sql.startsWith("SELECT")) return [[{ id: 4, status: "PENDING" }]];
      if (sql.startsWith("UPDATE chat_orders")) {
        operations.push("paid");
        return [{ affectedRows: 1 }];
      }
      operations.push("enqueue");
      throw new Error("Outbox unavailable");
    },
  };
  t.mock.method(pool, "getConnection", async () => conn);
  await assert.rejects(markOrderPaid(4), /Outbox unavailable/);
  assert.deepEqual(operations, ["begin", "paid", "enqueue", "rollback", "release"]);
});

test("an interrupted send with a saved receipt is recovered without sending again", async (t) => {
  const calls = [];
  t.mock.method(pool, "query", async (sql, params) => {
    calls.push({ sql, params });
    if (sql.startsWith("SELECT state")) return [[{ state: "SENDING", attempt_token: "attempt-1" }]];
    if (sql.includes("FROM messages")) return [[{ external_msg_id: "provider-id", metadata: {} }]];
    return [{ affectedRows: 1 }];
  });
  const send = t.mock.fn();
  const result = await deliverOnce("broadcast:10:7:start", 9, send);
  assert.equal(result.external_msg_id, "provider-id");
  assert.deepEqual(calls[1].params, [9, "attempt-1"]);
  assert.deepEqual(calls[2].params, ["SENT", "provider-id", "broadcast:10:7:start"]);
  assert.equal(send.mock.callCount(), 0);
});

test("an interrupted send without a receipt is flagged without retrying", async (t) => {
  const calls = [];
  t.mock.method(pool, "query", async (sql) => {
    calls.push(sql);
    if (sql.startsWith("SELECT state")) return [[{ state: "SENDING", attempt_token: "attempt-2" }]];
    if (sql.includes("FROM messages")) return [[]];
    return [{ affectedRows: 1 }];
  });
  const send = t.mock.fn();
  await assert.rejects(deliverOnce("payment:10:confirmation", 9, send, { retryFailed: true }), {
    code: "DELIVERY_UNCERTAIN", permanent: true,
  });
  assert.ok(calls[2].includes("UNCERTAIN"));
  assert.equal(send.mock.callCount(), 0);
});

test("duplicate webhook ingestion keeps the original durable job", async () => {
  const key = webhookJobKey("telegram", "1", "2", { update_id: 3 });
  const db = {
    query: async (sql, params) => {
      assert.ok(sql.includes("ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)"));
      assert.deepEqual(params, ["webhook", key, JSON.stringify({ update_id: 3 })]);
      return [{ insertId: 27 }];
    },
  };
  assert.equal(await enqueueJob(db, "webhook", key, { update_id: 3 }), 27);
  assert.notEqual(key, webhookJobKey("telegram", "1", "4", { update_id: 3 }));
  assert.equal(
    webhookJobKey("meta-agency", "1", null, { entry: [{ id: 3, status: "read" }], object: "page" }),
    webhookJobKey("meta-agency", "1", null, { object: "page", entry: [{ status: "read", id: 3 }] })
  );
});

test("Telegram responds successfully only after persisting an authenticated update", async (t) => {
  const previousSecret = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = "local-webhook-test";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.WEBHOOK_SECRET_KEY;
    else process.env.WEBHOOK_SECRET_KEY = previousSecret;
  });
  const handler = webhookRouter.stack.find((layer) => layer.route?.path === "/webhook/telegram/:agencyId/:integrationId").route.stack[0].handle;
  const req = {
    params: { agencyId: "4", integrationId: "7" },
    body: { update_id: 30 },
    get: () => telegramSecretFor(7, "local-bot"),
  };
  const statuses = [];
  const res = { sendStatus: (status) => { statuses.push(status); } };
  let fail = false;
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("SELECT tb.bot_token")) return [[{ bot_token: "local-bot" }]];
    assert.ok(sql.includes("INSERT INTO durable_jobs"));
    assert.deepEqual(statuses, []);
    if (fail) throw new Error("Storage unavailable");
    return [{ insertId: 12 }];
  });

  await handler(req, res);
  assert.deepEqual(statuses.splice(0), [200]);
  fail = true;
  await handler(req, res);
  assert.deepEqual(statuses, [503]);
});
