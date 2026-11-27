import { randomUUID } from "node:crypto";
import pool from "../db.js";

export class DeliveryFailure extends Error {
  constructor(message, { uncertain = false } = {}) {
    super(message);
    this.code = uncertain ? "DELIVERY_UNCERTAIN" : "DELIVERY_REJECTED";
    this.permanent = uncertain;
  }
}

// Run under the owning job/campaign lock. An in-flight send with no local
// receipt may have reached the provider; require reconciliation before replay.
export async function deliverOnce(key, conversationId, send, { retryFailed = false, local = false } = {}) {
  const [[step]] = await pool.query("SELECT state, attempt_token, message_id FROM outbound_delivery_steps WHERE step_key = ?", [key]);
  if (step && ["SENT", "HELD"].includes(step.state)) {
    return { external_msg_id: step.message_id, metadata: { heldByMeta: step.state === "HELD" } };
  }
  if (step?.state === "UNCERTAIN") {
    throw new DeliveryFailure("Delivery could not be verified", { uncertain: true });
  }
  if (step?.state === "SENDING") {
    const [[receipt]] = await pool.query(
      `SELECT external_msg_id, metadata FROM messages
       WHERE conversation_id = ? AND direction = 'OUTBOUND'
         AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.deliveryStep')) = ? ORDER BY id DESC LIMIT 1`,
      [conversationId, step.attempt_token]
    );
    const meta = typeof receipt?.metadata === "string" ? JSON.parse(receipt.metadata) : receipt?.metadata;
    if (receipt && (receipt.external_msg_id || local)) {
      await recordReceipt(key, receipt, meta);
      return { ...receipt, metadata: meta };
    }
    if (!meta?.deliveryRejected) {
      await pool.query("UPDATE outbound_delivery_steps SET state = 'UNCERTAIN' WHERE step_key = ?", [key]);
      throw new DeliveryFailure("Delivery could not be verified", { uncertain: true });
    }
  } else if (step?.state === "FAILED" && !retryFailed) {
    throw new DeliveryFailure("The provider rejected this message");
  }

  const token = randomUUID();
  await pool.query(
    "INSERT INTO outbound_delivery_steps (step_key, state, attempt_token) VALUES (?, 'SENDING', ?) ON DUPLICATE KEY UPDATE state = 'SENDING', attempt_token = ?",
    [key, token, token]
  );
  const message = await send(token);
  if (!message?.external_msg_id && !local) {
    const rejected = Boolean(message?.metadata?.deliveryRejected);
    await pool.query("UPDATE outbound_delivery_steps SET state = ? WHERE step_key = ?", [rejected ? "FAILED" : "UNCERTAIN", key]);
    throw new DeliveryFailure(message?.sendError || "No provider receipt was returned", { uncertain: !rejected });
  }
  await recordReceipt(key, message, message.metadata);
  return message;
}

async function recordReceipt(key, message, metadata) {
  await pool.query(
    "UPDATE outbound_delivery_steps SET state = ?, message_id = ? WHERE step_key = ?",
    [metadata?.heldByMeta ? "HELD" : "SENT", message.external_msg_id || null, key]
  );
}
