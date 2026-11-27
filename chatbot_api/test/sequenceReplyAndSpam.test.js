import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../db.js";
import { removeActiveSequencesOnReply } from "../routes/sequences.js";
import { processFlow } from "../utils/flowEngine.js";
import { runAIReply } from "../utils/aiReplyEngine.js";
import { matchBotRules } from "../utils/messageProcessor.js";
import { runNoMatchReply } from "../utils/quickActions.js";

after(async () => {
  await pool.end();
});

describe("Sequence removal on customer reply", () => {
  test("stops the active and paused enrollments selected for the contact and bot", async (t) => {
    const enrollments = [{ id: 40, sequence_id: 5, name: "Welcome", integration_id: 3 }];
    const query = t.mock.method(pool, "query", async (sql, params) => {
      if (sql.includes("SELECT")) {
        assert.ok(sql.includes("ss.status IN ('ACTIVE', 'PAUSED')"));
        assert.ok(sql.includes("s.integration_id = ?"));
        assert.deepEqual(params, [2, 1, 3]);
        return [enrollments];
      }
      assert.match(sql, /SET status = 'STOPPED'/);
      assert.deepEqual(params, [[40]]);
      return [{ affectedRows: 1 }];
    });

    const result = await removeActiveSequencesOnReply({ agencyId: 1, contactId: 2, integrationId: 3 });
    assert.deepEqual(result, { stopped: 1, sequences: enrollments });
    assert.equal(query.mock.callCount(), 2);
  });

  test("leaves the database untouched when the contact has no active enrollments", async (t) => {
    const query = t.mock.method(pool, "query", async () => [[]]);
    const result = await removeActiveSequencesOnReply({ agencyId: 1, contactId: 2 });
    assert.deepEqual(result, { stopped: 0, sequences: [] });
    assert.equal(query.mock.callCount(), 1);
  });
});

describe("Spam subscriber bot silence", () => {
  test("processFlow immediately refuses to run or reply when contact.is_spam is truthy", async () => {
    const contact = { id: 1, is_spam: 1, bot_paused: 0 };
    const conversation = { id: 1, bot_paused: 0 };
    const ran = await processFlow(1, "WHATSAPP", conversation, contact, "Hello", null, "TEXT");
    assert.equal(ran, false, "Flow engine must not run when subscriber is marked as spam");
  });

  test("runAIReply refuses to run when contact.is_spam is truthy", async () => {
    const contact = { id: 1, is_spam: 1, bot_paused: 0 };
    const conversation = { id: 1, bot_paused: 0 };
    const ran = await runAIReply(1, "WHATSAPP", conversation, contact, "Hello", { id: 1 }, "TEXT", "always");
    assert.equal(ran, false, "AI reply engine must not run when subscriber is marked as spam");
  });

  test("matchBotRules refuses to run when contact.is_spam is truthy", async () => {
    const contact = { id: 1, is_spam: 1, bot_paused: 0 };
    const conversation = { id: 1, bot_paused: 0 };
    const ran = await matchBotRules(1, "WHATSAPP", conversation, contact, "Hello", { id: 1 }, "TEXT");
    assert.equal(ran, false, "Bot rules must not reply when subscriber is marked as spam");
  });

  test("runNoMatchReply refuses to run when contact.is_spam is truthy", async () => {
    const contact = { id: 1, is_spam: 1, bot_paused: 0 };
    const conversation = { id: 1, bot_paused: 0 };
    const ran = await runNoMatchReply({ agencyId: 1, platform: "WHATSAPP", integration: { id: 1 }, conversation, contact });
    assert.equal(ran, false, "No match reply must not run when subscriber is marked as spam");
  });
});
