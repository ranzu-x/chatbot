import express from "express";
import pool from "../db.js";
import { authMiddleware } from "../middleware/authmiddleware.js";
import { roleMiddleware } from "../middleware/roleMiddleware.js";
import { sendPlatformMessage } from "../utils/platformSender.js";
import { emitToAgency, emitToConversation } from "../utils/socket.js";
import { getOrgMember, integrationAccessClause, isValidAssignee } from "../utils/teamAccess.js";
import { unsubscribeContactFromSequence } from "./sequences.js";
import { requireModule, assertLimit } from "../utils/entitlements.js";
import { translateText } from "../utils/translateMessage.js";
import { buildSearch } from "../utils/searchQuery.js";
import { buildTemplateSend } from "../utils/templateMessage.js";
import { sendCsatRequest, getInboxSettings, saveInboxSettings, inboxMetrics } from "../utils/inboxQuality.js";
import { logResolvedChatToCrm } from "../utils/crm.js";
import { transcribeMessage } from "../utils/transcribe.js";
import {
  loadApprovedMessengerTemplate, buildMessengerUtilitySend, missingMessengerParams, conversationWindow, friendlyMessengerError,
} from "../utils/messengerUtility.js";

import { resolveSubscriberLocale } from "../utils/subscriberLocale.js";
import { RETENTION_DAYS } from "../utils/messageRetention.js";
import { suggestReplies, summarize, AssistError } from "../utils/inboxAssist.js";
const router = express.Router();

router.use("/conversations", authMiddleware, roleMiddleware("RESELLER", "ADMIN", "USER"), requireModule("feature_live_chat"));

// The list endpoint below scopes a member to "assigned chats only" and/or an
// allow-list of channels, but every per-conversation route (open, read, send,
// assign, status...) used to look a conversation up by id alone, so a
// restricted member could still open or reply to any chat in the workspace by
// id. This runs for every route with an :id param and applies the same rules.
// A conversation the caller may not see answers 404, same as a missing one.
router.param("id", async (req, res, next, id) => {
  try {
    if (!req.user) return next();
    const agencyId = req.user.agencyId;
    const orgMember = await getOrgMember(req.user.id, agencyId);
    const chatAccess = orgMember?.chat_access || (req.user.role === "USER" ? "ASSIGNED_ONLY" : "ALL");
    const { clause, params } = await integrationAccessClause(orgMember?.id, "cv.integration_id");
    if (chatAccess !== "ASSIGNED_ONLY" && !clause) return next();

    const [rows] = await pool.query(
      `SELECT cv.id, cv.assigned_to_id FROM conversations cv WHERE cv.id = ? AND cv.agency_id = ?${clause}`,
      [id, agencyId, ...params]
    );
    let allowed = rows.length > 0;
    if (allowed && chatAccess === "ASSIGNED_ONLY" && rows[0].assigned_to_id != null) {
      const [mine] = await pool.query("SELECT id FROM agent_profiles WHERE user_id = ?", [req.user.id]);
      allowed = mine.some((r) => Number(r.id) === Number(rows[0].assigned_to_id));
    }
    if (!allowed) return res.status(404).json({ success: false, message: "Conversation not found" });
    return next();
  } catch (err) {
    console.error("Conversation access check failed:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── GET ALL CONVERSATIONS (for inbox) ───────────────────────────────────────
router.get("/conversations", async (req, res) => {
  try {
    const { status, platform, search, labelId, assignedToId, unread, important, archived, blocked, noReply } = req.query;
    // received (default) = people who wrote in most recently first; anyone
    //   who only ever got broadcasts/outbound (no last_inbound_at) sinks to
    //   the bottom. activity = any message either way, newest first.
    //   waiting = last message is from the subscriber, longest-waiting first.
    const sort = ["received", "activity", "waiting"].includes(req.query.sort) ? req.query.sort : "received";
    const agencyId = req.user.agencyId;
    const role = req.user.role;
    // Pagination — required at scale (see the approved Live Inbox
    // performance plan): defaults preserve a full first screen's worth
    // without ever loading an agency's entire conversation list.
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 30));
    const offset = (page - 1) * limit;

    // Date range — defaults to the last 7 days (bounds the query even if the
    // client sends nothing, per the performance mandate), server-clamped to
    // a 30-day max span regardless of what's requested, so a mistaken/huge
    // custom range client-side can never turn into an unbounded scan.
    const MAX_RANGE_DAYS = 30;
    const DEFAULT_RANGE_DAYS = 7;
    let dateTo = req.query.dateTo ? new Date(req.query.dateTo) : new Date();
    if (Number.isNaN(dateTo.getTime())) dateTo = new Date();
    let dateFrom = req.query.dateFrom ? new Date(req.query.dateFrom) : new Date(dateTo.getTime() - DEFAULT_RANGE_DAYS * 86400000);
    if (Number.isNaN(dateFrom.getTime())) dateFrom = new Date(dateTo.getTime() - DEFAULT_RANGE_DAYS * 86400000);
    const maxSpanMs = MAX_RANGE_DAYS * 86400000;
    if (dateTo.getTime() - dateFrom.getTime() > maxSpanMs) {
      dateFrom = new Date(dateTo.getTime() - maxSpanMs);
    }

    let query = `
      SELECT cv.*,
             cv.last_inbound_at as lastInboundAt,
             i.platform as platform, i.platform as integrationPlatform, i.name as integrationName,
             c.name as contactName, c.phone as contactPhone, c.email as contactEmail, c.wa_username as contactUsername,
             c.avatar as contactAvatar, c.platform as contactPlatform, c.external_id as contactExternalId,
             c.tags as contactTags, c.bot_paused as contactBotPaused, c.is_blocked as contactIsBlocked,
             c.is_spam as contactIsSpam, c.spam_reason as contactSpamReason, c.spam_at as contactSpamAt,
             CASE
               WHEN u.role = 'ADMIN' OR ap.team_role = 'OWNER' OR ap.user_type = 'OWNER_USER' OR u.id = a.owner_id THEN 'Admin'
               ELSE u.name
             END as assignedAgentName,
             m.body as lastMessageBody, m.direction as lastMessageDirection, m.created_at as lastMessageTime,
             m.status as lastMessageStatus, m.failure_stage as lastMessageFailureStage,
             m.is_read as lastMessageIsRead, m.delivered_at as lastMessageDeliveredAt
      FROM conversations cv
      JOIN contacts c ON c.id = cv.contact_id
      JOIN integrations i ON i.id = cv.integration_id
      LEFT JOIN agencies a ON a.id = cv.agency_id
      LEFT JOIN agent_profiles ap ON ap.id = cv.assigned_to_id
      LEFT JOIN users u ON u.id = ap.user_id
      LEFT JOIN messages m ON m.id = (
        SELECT id FROM messages WHERE conversation_id = cv.id ORDER BY created_at DESC, id DESC LIMIT 1
      )
      WHERE cv.agency_id = ? AND cv.last_message_at IS NOT NULL AND cv.last_message_at BETWEEN ? AND ?
    `;
    // last_message_at IS NOT NULL: the Inbox only lists conversations that
    // have at least one message. Importing subscribers (contacts.js) creates
    // empty placeholder conversations to tie them to a bot — those stay out
    // of the Inbox until someone writes in or a message is sent to them.
    const params = [agencyId, dateFrom, dateTo];

    // Chat Access: "Assigned Chats Only" vs "All Chats" — generalized from
    // the old hardcoded role==='USER' check to any member's
    // organization_members.chat_access (per the approved SaaS hierarchy
    // plan §8), defaulting to the same legacy behavior for role='USER'
    // if no membership row exists yet (defensive, shouldn't happen post-migration).
    const orgMember = await getOrgMember(req.user.id, agencyId);
    const chatAccess = orgMember?.chat_access || (role === "USER" ? "ASSIGNED_ONLY" : "ALL");
    if (chatAccess === "ASSIGNED_ONLY") {
      const [agentProfile] = await pool.query(
        "SELECT id FROM agent_profiles WHERE user_id = ?", [req.user.id]
      );
      if (agentProfile.length) {
        query += " AND (cv.assigned_to_id IN (?) OR cv.assigned_to_id IS NULL)";
        params.push(agentProfile.map((r) => r.id));
      } else {
        // No profile to match against: previously this fell through with no
        // restriction at all (fail-open). Only unassigned chats are safe.
        query += " AND cv.assigned_to_id IS NULL";
      }
    }

    // Channel/Bot Access: restrict to the member's allow-listed integrations,
    // if any are configured (no rows = unrestricted, sees every channel
    // their org owns — see utils/teamAccess.js).
    const { clause: accessClause, params: accessParams } = await integrationAccessClause(orgMember?.id, "cv.integration_id");
    query += accessClause;
    params.push(...accessParams);

    if (status) {
      if (status.toUpperCase() === "OPEN") {
        query += " AND cv.status IN ('OPEN', 'ASSIGNED')";
      } else if (status.toUpperCase() === "RESOLVED") {
        query += " AND cv.status IN ('RESOLVED', 'CLOSED')";
      } else {
        query += " AND cv.status = ?";
        params.push(status);
      }
    }
    if (platform && platform !== "ALL") {
      query += " AND (i.platform = ? OR c.platform = ?)";
      params.push(platform, platform);
    }
    // Multi-word/prefix matching via utils/searchQuery.js. Ordering stays
    // recency-first on purpose: in an inbox you want the matched person's
    // latest thread, not the highest-scoring one.
    const searchClause = await buildSearch({
      term: search,
      fulltext: [{ table: "contacts", columns: ["name", "email"], expr: "c.name, c.email", weight: 4 }],
      like: ["c.name", "c.phone", "c.email", "i.name"],
    });
    if (searchClause.active) {
      query += ` AND ${searchClause.where}`;
      params.push(...searchClause.whereParams);
    }
    if (labelId) {
      query += " AND cv.contact_id IN (SELECT contact_id FROM contact_labels WHERE label_id = ?)";
      params.push(labelId);
    }
    if (assignedToId === "unassigned") {
      query += " AND cv.assigned_to_id IS NULL";
    } else if (assignedToId) {
      query += " AND cv.assigned_to_id = ?";
      params.push(assignedToId);
    }
    if (unread === "true" || unread === "1") {
      query += " AND cv.unread_count > 0";
    }
    if (important === "true" || important === "1") {
      query += " AND cv.is_important = 1";
    }
    if (archived === "true" || archived === "1") {
      query += " AND cv.is_archived = 1";
    } else {
      // Exclude archived conversations from active inbox views unless viewing archived
      query += " AND cv.is_archived = 0";
    }
    if (blocked === "true" || blocked === "1") {
      query += " AND c.is_blocked = 1";
    }
    if (spam === "true" || spam === "1" || req.query.view === "spam") {
      query += " AND c.is_spam = 1";
    }
    // "No reply yet": messaged (broadcast, sequence, agent) but the subscriber
    // has never written in on this conversation.
    if (noReply === "true" || noReply === "1") {
      query += " AND cv.last_inbound_at IS NULL";
    }
    if (sort === "waiting") {
      query += " AND m.direction = 'INBOUND'";
    }

    // Count first (same WHERE clause, no ORDER BY/LIMIT needed) so the
    // client knows whether there's a next page without ever fetching more
    // rows than the current page needs.
    const countQuery = `SELECT COUNT(*) AS total FROM (${query.replace(/^\s*SELECT[\s\S]*?FROM/i, "SELECT cv.id FROM")}) AS filtered`;
    const [[{ total }]] = await pool.query(countQuery, params);

    query += sort === "activity"
      ? " ORDER BY cv.last_message_at DESC, cv.id DESC"
      : sort === "waiting"
        ? " ORDER BY cv.last_inbound_at ASC, cv.id ASC"
        : " ORDER BY cv.last_inbound_at IS NULL, cv.last_inbound_at DESC, cv.last_message_at DESC, cv.id DESC";
    query += " LIMIT ? OFFSET ?";
    const [conversations] = await pool.query(query, [...params, limit, offset]);

    // Batch-fetch structured labels for every contact in this page of results
    // (avoids an N+1 query per conversation row).
    const contactIds = [...new Set(conversations.map((c) => c.contact_id))];
    if (contactIds.length) {
      const [labelRows] = await pool.query(
        `SELECT cl.contact_id, l.id, l.name, l.color
         FROM contact_labels cl
         JOIN labels l ON l.id = cl.label_id
         WHERE cl.contact_id IN (?)`,
        [contactIds]
      );
      const labelsByContact = {};
      for (const row of labelRows) {
        if (!labelsByContact[row.contact_id]) labelsByContact[row.contact_id] = [];
        labelsByContact[row.contact_id].push({ id: row.id, name: row.name, color: row.color });
      }
      for (const conv of conversations) {
        conv.contactLabels = labelsByContact[conv.contact_id] || [];
      }
    }

    return res.json({
      success: true,
      conversations,
      pagination: { total: Number(total || 0), page, limit, totalPages: Math.ceil((total || 0) / limit) || 1 },
      // Echoes the actual (server-clamped) range applied, since a requested
      // range wider than 30 days gets silently narrowed rather than rejected.
      dateRange: { from: dateFrom.toISOString(), to: dateTo.toISOString() },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── GET SINGLE CONVERSATION WITH MESSAGES, NOTES & BOT STATUS ───────────────
router.get("/conversations/:id", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(`
      SELECT cv.*,
             cv.last_inbound_at as lastInboundAt,
             i.platform as platform, i.platform as integrationPlatform, i.name as integrationName,
             c.name as contactName, c.phone as contactPhone, c.email as contactEmail, c.wa_username as contactUsername,
             c.avatar as contactAvatar, c.platform as contactPlatform, c.external_id as contactExternalId,
             c.tags as contactTags, c.bot_paused as contactBotPaused, c.platform_profile as contactPlatformProfile,
             c.is_blocked as contactIsBlocked, c.blocked_reason as contactBlockedReason,
             c.is_spam as contactIsSpam, c.spam_reason as contactSpamReason, c.spam_at as contactSpamAt,
             c.age as contactAge, c.created_at as contactCreatedAt,
             CASE
               WHEN u.role = 'ADMIN' OR ap.team_role = 'OWNER' OR ap.user_type = 'OWNER_USER' OR u.id = a.owner_id THEN 'Admin'
               ELSE u.name
             END as assignedAgentName
      FROM conversations cv
      JOIN contacts c ON c.id = cv.contact_id
      JOIN integrations i ON i.id = cv.integration_id
      LEFT JOIN agencies a ON a.id = cv.agency_id
      LEFT JOIN agent_profiles ap ON ap.id = cv.assigned_to_id
      LEFT JOIN users u ON u.id = ap.user_id
      WHERE cv.id = ? AND cv.agency_id = ?
    `, [req.params.id, agencyId]);

    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });
    const conversation = rows[0];

    // Country + timezone for the Inbox's subscriber banner (utils/subscriberLocale.js).
    const localePhone = conversation.contactPhone
      || (conversation.contactPlatform === "WHATSAPP" && /^d{6,}$/.test(conversation.contactExternalId || "") ? conversation.contactExternalId : null);
    conversation.subscriberLocale = resolveSubscriberLocale({ phone: localePhone, platformProfile: conversation.contactPlatformProfile });

    // Parse contact tags
    try {
      conversation.contactTags = typeof conversation.contactTags === "string" ? JSON.parse(conversation.contactTags || "[]") : (conversation.contactTags || []);
    } catch { conversation.contactTags = []; }

    // Fetch structured contact labels
    const [contactLabels] = await pool.query(
      `SELECT l.id, l.name, l.color 
       FROM labels l
       JOIN contact_labels cl ON cl.label_id = l.id
       WHERE cl.contact_id = ?
       ORDER BY l.name ASC`,
      [conversation.contact_id]
    );
    conversation.contactLabels = contactLabels;

    // Fetch messages — capped to the most recent 50 (uses the
    // messages(conversation_id, created_at) index). Older history loads
    // incrementally via GET /conversations/:id/messages?before=... on
    // scroll-up, so a long-running conversation never loads its entire
    // history in one shot.
    const [recentDesc] = await pool.query(
      "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 51",
      [req.params.id]
    );
    const hasMoreMessages = recentDesc.length > 50;
    const messages = recentDesc.slice(0, 50).reverse();

    for (const m of messages) {
      if (m.metadata && typeof m.metadata === "string") {
        try { m.metadata = JSON.parse(m.metadata); } catch (_) {}
      }
      if (m.media_url && m.media_url.includes("lookaside.fbsbx.com")) {
        m.media_url = `/api/v1/media/whatsapp/${m.id}`;
      }
    }

    // Fetch contact notes
    const [notes] = await pool.query(
      `SELECT n.*, u.name as userName 
       FROM contact_notes n 
       LEFT JOIN users u ON u.id = n.user_id 
       WHERE n.contact_id = ? AND n.agency_id = ? 
       ORDER BY n.created_at DESC`,
      [conversation.contact_id, agencyId]
    );

    // Fetch active flow session if any
    const [flowSessions] = await pool.query(
      `SELECT fs.*, f.name as flowName 
       FROM flow_sessions fs 
       JOIN flows f ON f.id = fs.flow_id 
       WHERE fs.conversation_id = ? AND fs.status = 'ACTIVE' 
       ORDER BY fs.updated_at DESC LIMIT 1`,
      [req.params.id]
    );

    // Mark as read
    await pool.query(
      "UPDATE conversations SET unread_count = 0 WHERE id = ?",
      [req.params.id]
    );
    await pool.query(
      "UPDATE messages SET is_read = 1 WHERE conversation_id = ? AND direction = 'INBOUND' AND is_read = 0",
      [req.params.id]
    );

    return res.json({
      success: true,
      conversation,
      messages,
      hasMoreMessages,
      // Messages older than this many days are deleted (utils/messageRetention.js); 0 = kept forever.
      retentionDays: RETENTION_DAYS,
      historyPrunedAt: conversation.history_pruned_at || null,
      notes: notes || [],
      activeFlow: flowSessions[0] || null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

function prepareMessagesForClient(messages) {
  for (const m of messages) {
    if (m.metadata && typeof m.metadata === "string") {
      try { m.metadata = JSON.parse(m.metadata); } catch (_) {}
    }
    if (m.media_url && m.media_url.includes("lookaside.fbsbx.com")) {
      m.media_url = `/api/v1/media/whatsapp/${m.id}`;
    }
  }
  return messages;
}

/** The (created_at, id) position of a message IN this conversation, or null. */
async function messageCursor(conversationId, messageId) {
  if (!messageId) return null;
  const [[row]] = await pool.query(
    "SELECT id, created_at FROM messages WHERE id = ? AND conversation_id = ?",
    [messageId, conversationId]
  );
  return row || null;
}

// Cursor pages on (created_at, id), never OFFSET, via the
// messages(conversation_id, created_at) index (InnoDB appends the id), so any
// page of a 100k-message chat costs the same. (created_at, id) rather than
// created_at alone: a customer's message and the bot's instant reply routinely
// share a second, and a strict "<" on the timestamp skipped every sibling.
const OLDER_THAN = "(created_at < ? OR (created_at = ? AND id < ?))";
const NEWER_THAN = "(created_at > ? OR (created_at = ? AND id > ?))";

async function pageOlder(conversationId, cursor, limit) {
  const [rows] = await pool.query(
    `SELECT * FROM messages WHERE conversation_id = ?${cursor ? ` AND ${OLDER_THAN}` : ""}
      ORDER BY created_at DESC, id DESC LIMIT ?`,
    cursor ? [conversationId, cursor.created_at, cursor.created_at, cursor.id, limit + 1] : [conversationId, limit + 1]
  );
  return { messages: rows.slice(0, limit).reverse(), hasMore: rows.length > limit };
}

async function pageNewer(conversationId, cursor, limit) {
  const [rows] = await pool.query(
    `SELECT * FROM messages WHERE conversation_id = ? AND ${NEWER_THAN}
      ORDER BY created_at ASC, id ASC LIMIT ?`,
    [conversationId, cursor.created_at, cursor.created_at, cursor.id, limit + 1]
  );
  return { messages: rows.slice(0, limit), hasNewer: rows.length > limit };
}

// ─── MESSAGE HISTORY PAGES (cursor pagination) ───────────────────────────────
//   ?before=<id>   older page (scroll-up / "Load more messages")
//   ?after=<id>    newer page (after jumping back into the history)
//   ?around=<id>   a window centred on one message (jump to a search result)
router.get("/conversations/:id/messages", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const conversationId = req.params.id;
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));

    const [[owned]] = await pool.query("SELECT id FROM conversations WHERE id = ? AND agency_id = ?", [conversationId, agencyId]);
    if (!owned) return res.status(404).json({ success: false, message: "Conversation not found" });

    if (req.query.around) {
      const target = await messageCursor(conversationId, parseInt(req.query.around));
      // Deleted (e.g. by message retention) or not in this chat.
      if (!target) return res.status(404).json({ success: false, code: "MESSAGE_GONE", message: "This message is no longer available." });
      const half = Math.floor(limit / 2);
      const older = await pageOlder(conversationId, target, half);
      const newer = await pageNewer(conversationId, target, limit - half - 1);
      const [[targetRow]] = await pool.query("SELECT * FROM messages WHERE id = ?", [target.id]);
      return res.json({
        success: true,
        messages: prepareMessagesForClient([...older.messages, targetRow, ...newer.messages]),
        hasMore: older.hasMore,
        hasNewer: newer.hasNewer,
        targetId: target.id,
      });
    }

    if (req.query.after) {
      const cursor = await messageCursor(conversationId, parseInt(req.query.after));
      if (!cursor) return res.status(404).json({ success: false, code: "MESSAGE_GONE", message: "This message is no longer available." });
      const page = await pageNewer(conversationId, cursor, limit);
      return res.json({ success: true, messages: prepareMessagesForClient(page.messages), hasNewer: page.hasNewer });
    }

    // Cursor is the oldest message id currently loaded on the client.
    let cursor = null;
    if (req.query.before) {
      cursor = await messageCursor(conversationId, parseInt(req.query.before));
      // The cursor message itself was deleted (retention / clear history):
      // nothing older than it is left either.
      if (!cursor) return res.json({ success: true, messages: [], hasMore: false });
    }
    const page = await pageOlder(conversationId, cursor, limit);
    return res.json({ success: true, messages: prepareMessagesForClient(page.messages), hasMore: page.hasMore });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── SEARCH INSIDE ONE CONVERSATION'S MESSAGES ───────────────────────────────
// Server-side, scoped to this one chat, so it reads only that chat's rows via
// the (conversation_id, created_at) index — never the whole messages table,
// and never the browser's loaded page. A global FULLTEXT index would be the
// wrong tool here: MySQL would match the word across every workspace's
// messages first and filter by chat afterwards. Every word must appear (in
// the text, caption, voice transcript or translation); newest first, paged by
// ?before=<id>. Messages removed by retention are simply gone from the table.
const SEARCH_MAX_TOKENS = 6;
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function messageSearchTokens(q) {
  const phrases = [];
  const rest = String(q || "").replace(/"([^"]+)"/g, (_, p) => { if (p.trim()) phrases.push(p.trim()); return " "; });
  const words = rest.split(/\s+/).map((w) => w.trim()).filter(Boolean);
  return [...phrases, ...words].slice(0, SEARCH_MAX_TOKENS);
}

function snippetAround(text, tokens, width = 140) {
  const body = String(text || "").replace(/\s+/g, " ").trim();
  if (body.length <= width) return body;
  const lower = body.toLowerCase();
  let at = -1;
  for (const t of tokens) {
    at = lower.indexOf(t.toLowerCase());
    if (at >= 0) break;
  }
  const start = Math.max(0, (at < 0 ? 0 : at) - Math.floor(width / 3));
  const piece = body.slice(start, start + width);
  return `${start > 0 ? "…" : ""}${piece}${start + width < body.length ? "…" : ""}`;
}

router.get("/conversations/:id/messages/search", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const conversationId = req.params.id;
    const q = String(req.query.q || "").trim().slice(0, 200);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const tokens = messageSearchTokens(q);
    if (!tokens.length || q.replace(/"/g, "").trim().length < 2) {
      return res.json({ success: true, results: [], hasMore: false });
    }

    const [[owned]] = await pool.query("SELECT id FROM conversations WHERE id = ? AND agency_id = ?", [conversationId, agencyId]);
    if (!owned) return res.status(404).json({ success: false, message: "Conversation not found" });

    const where = ["conversation_id = ?"];
    const params = [conversationId];
    for (const t of tokens) {
      const like = `%${escapeLike(t)}%`;
      where.push("(body LIKE ? OR media_caption LIKE ? OR transcript LIKE ? OR translated_text LIKE ?)");
      params.push(like, like, like, like);
    }
    if (req.query.before) {
      const cursor = await messageCursor(conversationId, parseInt(req.query.before));
      if (!cursor) return res.json({ success: true, results: [], hasMore: false });
      where.push(OLDER_THAN);
      params.push(cursor.created_at, cursor.created_at, cursor.id);
    }
    params.push(limit + 1);

    const [rows] = await pool.query(
      `SELECT id, direction, type, body, media_caption, transcript, translated_text, created_at,
              JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.senderType')) AS senderType
         FROM messages WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      params
    );
    const results = rows.slice(0, limit).map((m) => {
      const lowerTokens = tokens.map((t) => t.toLowerCase());
      const source = [m.body, m.media_caption, m.transcript, m.translated_text]
        .find((txt) => txt && lowerTokens.some((t) => txt.toLowerCase().includes(t))) || m.body || m.media_caption || "";
      return {
        id: m.id,
        direction: m.direction,
        type: m.type,
        senderType: m.senderType || null,
        created_at: m.created_at,
        snippet: snippetAround(source, tokens),
      };
    });
    return res.json({ success: true, results, hasMore: rows.length > limit, tokens });
  } catch (err) {
    console.error("Message search error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── AI ASSIST (suggested replies / summary — utils/inboxAssist.js) ──────────
// Only ever returns text to the person; never sends. The :id param check at the
// top of this file already limits it to chats the caller may see.
async function assistConversation(req) {
  const [[conversation]] = await pool.query(
    "SELECT id, agency_id, integration_id FROM conversations WHERE id = ? AND agency_id = ?",
    [req.params.id, req.user.agencyId]
  );
  return conversation || null;
}

router.post("/conversations/:id/ai/suggest-replies", requireModule("feature_ai_assistant"), async (req, res) => {
  try {
    const conversation = await assistConversation(req);
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found" });
    const result = await suggestReplies({ agencyId: req.user.agencyId, userId: req.user.id, conversation });
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof AssistError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
    console.error("AI suggest replies error:", err);
    return res.status(502).json({ success: false, message: "The AI provider didn't answer. Please try again." });
  }
});

router.post("/conversations/:id/ai/summary", requireModule("feature_ai_assistant"), async (req, res) => {
  try {
    const conversation = await assistConversation(req);
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found" });
    const result = await summarize({ agencyId: req.user.agencyId, userId: req.user.id, conversation });
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof AssistError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
    console.error("AI summary error:", err);
    return res.status(502).json({ success: false, message: "The AI provider didn't answer. Please try again." });
  }
});

// ─── ASSIGN CONVERSATION ──────────────────────────────────────────────────────
router.patch("/conversations/:id/assign", async (req, res) => {
  try {
    const { agentProfileId } = req.body;
    const agencyId = req.user.agencyId;
    const newStatus = agentProfileId ? 'ASSIGNED' : 'OPEN';
    if (agentProfileId && !(await isValidAssignee(agentProfileId, agencyId, req.user.id))) {
      return res.status(400).json({ success: false, message: "That team member does not belong to this workspace." });
    }
    const [assignResult] = await pool.query(
      "UPDATE conversations SET assigned_to_id = ?, status = ? WHERE id = ? AND agency_id = ?",
      [agentProfileId || null, newStatus, req.params.id, agencyId]
    );
    if (!assignResult.affectedRows) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    let assignedAgentName = null;
    if (agentProfileId) {
      const [[agency]] = await pool.query("SELECT owner_id FROM agencies WHERE id = ?", [agencyId]);
      const [[agUser]] = await pool.query(
        `SELECT u.id, u.name, u.role, ap.team_role, ap.user_type
         FROM agent_profiles ap
         JOIN users u ON u.id = ap.user_id
         WHERE ap.id = ?`,
        [agentProfileId]
      );
      const isAccountAdmin = agUser && (
        agUser.role === "ADMIN" ||
        agUser.team_role === "OWNER" ||
        agUser.user_type === "OWNER_USER" ||
        Number(agency?.owner_id) === Number(agUser.id)
      );
      assignedAgentName = isAccountAdmin ? "Admin" : (agUser?.name || null);
    }
    const payload = {
      conversationId: parseInt(req.params.id),
      assignedToId: agentProfileId || null,
      assignedAgentName,
      status: newStatus
    };
    emitToAgency(agencyId, "conversation_updated", payload);
    emitToConversation(req.params.id, "conversation_updated", payload);
    return res.json({ success: true, message: agentProfileId ? "Conversation assigned" : "Conversation unassigned", ...payload });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── UPDATE CONVERSATION STATUS ───────────────────────────────────────────────
router.patch("/conversations/:id/status", async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ["OPEN", "ASSIGNED", "RESOLVED", "PENDING"];
    if (!validStatuses.includes(status))
      return res.status(400).json({ success: false, message: "Invalid status" });

    if (status === "OPEN") {
      await pool.query(
        "UPDATE conversations SET status = ?, assigned_to_id = NULL WHERE id = ? AND agency_id = ?",
        [status, req.params.id, req.user.agencyId]
      );
      const payload = {
        conversationId: parseInt(req.params.id),
        status,
        assignedToId: null,
        assignedAgentName: null,
      };
      emitToAgency(req.user.agencyId, "conversation_updated", payload);
      emitToConversation(req.params.id, "conversation_updated", payload);
      return res.json({ success: true, message: "Status updated", ...payload });
    } else {
      await pool.query(
        status === "RESOLVED"
          ? "UPDATE conversations SET status = ?, awaiting_reply_since = NULL WHERE id = ? AND agency_id = ?"
          : "UPDATE conversations SET status = ? WHERE id = ? AND agency_id = ?",
        [status, req.params.id, req.user.agencyId]
      );
      // Resolved → rating question when CSAT is on (utils/inboxQuality.js). Never blocks the answer.
      if (status === "RESOLVED") {
        sendCsatRequest({ agencyId: req.user.agencyId, conversationId: Number(req.params.id) });
        logResolvedChatToCrm({ agencyId: req.user.agencyId, conversationId: Number(req.params.id) });
      }
      const payload = {
        conversationId: parseInt(req.params.id),
        status,
      };
      emitToAgency(req.user.agencyId, "conversation_updated", payload);
      emitToConversation(req.params.id, "conversation_updated", payload);
      return res.json({ success: true, message: "Status updated", ...payload });
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MARK CONVERSATION AS READ ───────────────────────────────────────────────
router.patch("/conversations/:id/read", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    await pool.query("UPDATE conversations SET unread_count = 0 WHERE id = ?", [req.params.id]);
    await pool.query("UPDATE messages SET is_read = 1 WHERE conversation_id = ? AND direction = 'INBOUND'", [req.params.id]);

    emitToAgency(agencyId, "conversation_updated", {
      conversationId: parseInt(req.params.id),
      unread_count: 0
    });
    return res.json({ success: true, unread_count: 0 });
  } catch (err) {
    console.error("Mark read error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MARK CONVERSATION AS UNREAD ─────────────────────────────────────────────
router.patch("/conversations/:id/unread", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id, unread_count FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const newUnread = Math.max(1, (rows[0].unread_count || 0) + 1);
    await pool.query("UPDATE conversations SET unread_count = ? WHERE id = ?", [newUnread, req.params.id]);
    await pool.query(
      "UPDATE messages SET is_read = 0 WHERE id = (SELECT id FROM (SELECT id FROM messages WHERE conversation_id = ? AND direction = 'INBOUND' ORDER BY created_at DESC LIMIT 1) as t)",
      [req.params.id]
    );

    emitToAgency(agencyId, "conversation_updated", {
      conversationId: parseInt(req.params.id),
      unread_count: newUnread
    });
    return res.json({ success: true, unread_count: newUnread });
  } catch (err) {
    console.error("Mark unread error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MARK CONVERSATION AS IMPORTANT (TOGGLE OR SET) ──────────────────────────
router.patch("/conversations/:id/important", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id, is_important FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const current = Boolean(rows[0].is_important);
    const isImportant = req.body?.is_important !== undefined ? (req.body.is_important ? 1 : 0) : (current ? 0 : 1);

    await pool.query("UPDATE conversations SET is_important = ? WHERE id = ?", [isImportant, req.params.id]);
    emitToAgency(agencyId, "conversation_updated", {
      conversationId: parseInt(req.params.id),
      is_important: isImportant === 1
    });
    return res.json({ success: true, is_important: isImportant === 1 });
  } catch (err) {
    console.error("Mark important error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MARK CONVERSATION AS ARCHIVED (TOGGLE OR SET) ───────────────────────────
router.patch("/conversations/:id/archive", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id, is_archived FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const current = Boolean(rows[0].is_archived);
    const isArchived = req.body?.is_archived !== undefined ? (req.body.is_archived ? 1 : 0) : (current ? 0 : 1);

    await pool.query("UPDATE conversations SET is_archived = ? WHERE id = ?", [isArchived, req.params.id]);
    emitToAgency(agencyId, "conversation_updated", {
      conversationId: parseInt(req.params.id),
      is_archived: isArchived === 1
    });
    return res.json({ success: true, is_archived: isArchived === 1 });
  } catch (err) {
    console.error("Mark archive error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── BULK ASSIGN CONVERSATIONS ────────────────────────────────────────────────
router.patch("/conversations/bulk-assign", async (req, res) => {
  try {
    const { conversationIds, agentProfileId } = req.body;
    const agencyId = req.user.agencyId;
    if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
      return res.status(400).json({ success: false, message: "conversationIds array is required" });
    }
    if (agentProfileId && !(await isValidAssignee(agentProfileId, agencyId, req.user.id))) {
      return res.status(400).json({ success: false, message: "That team member does not belong to this workspace." });
    }
    // Unassigning used to leave status = 'ASSIGNED' with nobody assigned.
    const bulkStatus = agentProfileId ? "ASSIGNED" : "OPEN";
    await pool.query(
      "UPDATE conversations SET assigned_to_id = ?, status = ? WHERE id IN (?) AND agency_id = ?",
      [agentProfileId || null, bulkStatus, conversationIds, agencyId]
    );
    let bulkAgentName = null;
    if (agentProfileId) {
      const [[agency]] = await pool.query("SELECT owner_id FROM agencies WHERE id = ?", [agencyId]);
      const [[agUser]] = await pool.query(
        `SELECT u.id, u.name, u.role, ap.team_role, ap.user_type
         FROM agent_profiles ap
         JOIN users u ON u.id = ap.user_id
         WHERE ap.id = ?`,
        [agentProfileId]
      );
      const isAccountAdmin = agUser && (
        agUser.role === "ADMIN" ||
        agUser.team_role === "OWNER" ||
        agUser.user_type === "OWNER_USER" ||
        Number(agency?.owner_id) === Number(agUser.id)
      );
      bulkAgentName = isAccountAdmin ? "Admin" : (agUser?.name || null);
    }
    for (const id of conversationIds) {
      emitToAgency(agencyId, "conversation_updated", {
        conversationId: Number(id),
        assignedToId: agentProfileId || null,
        assignedAgentName: bulkAgentName,
        status: bulkStatus
      });
    }
    return res.json({ success: true, message: `${conversationIds.length} conversation(s) assigned` });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── BULK UPDATE CONVERSATION STATUS ──────────────────────────────────────────
router.patch("/conversations/bulk-status", async (req, res) => {
  try {
    const { conversationIds, status } = req.body;
    const agencyId = req.user.agencyId;
    const validStatuses = ["OPEN", "ASSIGNED", "RESOLVED", "PENDING"];
    if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
      return res.status(400).json({ success: false, message: "conversationIds array is required" });
    }
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }
    // Same rule as the single-conversation route: Open means unassigned.
    await pool.query(
      status === "OPEN"
        ? "UPDATE conversations SET status = ?, assigned_to_id = NULL WHERE id IN (?) AND agency_id = ?"
        : status === "RESOLVED"
          ? "UPDATE conversations SET status = ?, awaiting_reply_since = NULL WHERE id IN (?) AND agency_id = ?"
          : "UPDATE conversations SET status = ? WHERE id IN (?) AND agency_id = ?",
      [status, conversationIds, agencyId]
    );
    if (status === "RESOLVED") {
      for (const id of conversationIds) {
        sendCsatRequest({ agencyId, conversationId: Number(id) });
        logResolvedChatToCrm({ agencyId, conversationId: Number(id) });
      }
    }
    for (const id of conversationIds) {
      emitToAgency(agencyId, "conversation_updated", {
        conversationId: Number(id),
        status,
        ...(status === "OPEN" ? { assignedToId: null, assignedAgentName: null } : {}),
      });
    }
    return res.json({ success: true, message: `${conversationIds.length} conversation(s) updated` });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── SEND MESSAGE (Outbound) ──────────────────────────────────────────────────
router.post("/conversations/:id/messages", async (req, res) => {
  try {
    const { type = "TEXT", mediaUrl, templateId, templateParams, variableValues, whatsappFlowRefId, messengerTemplateId, messengerTemplateParams } = req.body;
    // WhatsApp "Share your phone number" button (usernames / BSUID) — see platformSender.
    const requestContactInfo = req.body.requestContactInfo === true;
    const body = req.body.body || (requestContactInfo ? "Please share your phone number so we can help you better." : req.body.body);
    const agencyId = req.user.agencyId;

    if (!body && !mediaUrl && !templateId && !whatsappFlowRefId && !messengerTemplateId && !requestContactInfo) {
      return res.status(400).json({ success: false, message: "Message body or media is required" });
    }

    // Get conversation + integration details
    const [rows] = await pool.query(`
      SELECT cv.*, i.platform, i.access_token, i.wa_phone_number_id, i.fb_page_id, i.ig_account_id, i.human_agent_enabled,
             c.external_id as contactExternalId, c.name as contact_name, c.phone as phone_number,
             -- contacts has one name column; first / last are derived for the template variables
             SUBSTRING_INDEX(c.name, ' ', 1) AS first_name,
             NULLIF(TRIM(SUBSTRING(c.name, CHAR_LENGTH(SUBSTRING_INDEX(c.name, ' ', 1)) + 1)), '') AS last_name
      FROM conversations cv
      JOIN integrations i ON i.id = cv.integration_id
      JOIN contacts c ON c.id = cv.contact_id
      WHERE cv.id = ? AND cv.agency_id = ?
    `, [req.params.id, agencyId]);

    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });
    const conv = rows[0];
    if (requestContactInfo && conv.platform !== "WHATSAPP") {
      return res.status(400).json({ success: false, message: "Asking for a phone number is only available on WhatsApp" });
    }

    // Sender attribution metadata (built up front so it's available whether the send succeeds or fails)
    let agentName = req.user?.name;
    if (!agentName && req.user?.id) {
      const [u] = await pool.query("SELECT name FROM users WHERE id = ?", [req.user.id]);
      if (u.length && u[0].name) agentName = u[0].name;
    }
    if (!agentName) agentName = req.user?.email ? req.user.email.split('@')[0] : 'Agent';

    const senderType = (req.body.senderType || 'AGENT').toUpperCase();
    const metadata = {
      senderType: senderType, // 'AGENT' or 'AI'
      senderName: req.body.senderName || agentName,
      userId: req.user?.id || req.user?.userId,
      agentName: req.body.agentName || agentName,
    };

    // Send via platform API
    let externalMsgId = null;
    const messagePayload = {
      type,
      body: body || "",
      mediaUrl: mediaUrl || null,
      requestContactInfo,
      fromAgent: senderType !== "AI", // a person replying — not counted as an automated Instagram DM
    };
    if (requestContactInfo) metadata.requestContactInfo = true;

    // Send Menu → Message Template: builds complete Meta components array supporting
    // all header types (TEXT with {{1}}, IMAGE/VIDEO/DOCUMENT with binary upload, LOCATION),
    // body parameters, interactive buttons (dynamic URL, copy_code, quick_reply),
    // and multi-card Carousel templates.
    if (templateId) {
      const [[tpl]] = await pool.query("SELECT * FROM whatsapp_templates WHERE id = ? AND agency_id = ?", [templateId, agencyId]);
      if (!tpl) return res.status(404).json({ success: false, message: "Template not found" });

      // Normalize parameters from full templateParams or structured/legacy variableValues
      let normalizedParams = templateParams || {};
      if (!templateParams && variableValues) {
        if (variableValues.body || variableValues.header || variableValues.buttons || variableValues.cards || variableValues.headerMedia || variableValues.location) {
          normalizedParams = variableValues;
        } else {
          // Legacy flat variableValues { "{{1}}": "val" or "1": "val" }
          const bodyMap = {};
          for (const [k, v] of Object.entries(variableValues)) {
            const cleanKey = String(k).replace(/[{}]/g, "");
            bodyMap[cleanKey] = v;
          }
          normalizedParams = { body: bodyMap };
        }
      }

      const subscriberName = conv.contact_name || [conv.first_name, conv.last_name].filter(Boolean).join(" ") || "Customer";
      const render = (text) => String(text || "")
        .replace(/{{\s*(contact\.)?name\s*}}/gi, subscriberName)
        .replace(/{{\s*(contact\.)?first_name\s*}}/gi, conv.first_name || subscriberName)
        .replace(/{{\s*(contact\.)?last_name\s*}}/gi, conv.last_name || "")
        .replace(/{{\s*(contact\.)?phone(_number)?\s*}}/gi, conv.phone_number || conv.contactExternalId || "");

      const sendData = buildTemplateSend(tpl, normalizedParams, render);
      messagePayload.type = "TEMPLATE";
      messagePayload.body = sendData.bodyText || tpl.body_text;
      messagePayload.whatsappTemplate = sendData.extraFields.whatsappTemplate;
    }

    // Send Menu → WhatsApp Flow: reference an already-Meta-published Flow by
    // flow_id (see routes/whatsappFlowRefs.js) — no Flow JSON authoring here.
    if (whatsappFlowRefId) {
      const [[flowRef]] = await pool.query("SELECT * FROM whatsapp_flow_refs WHERE id = ? AND agency_id = ?", [whatsappFlowRefId, agencyId]);
      if (!flowRef) return res.status(404).json({ success: false, message: "WhatsApp Flow reference not found" });
      // "TEXT" here, not a made-up type — messages.type's ENUM has no
      // interactive/flow value, and platformSender.js branches on the
      // presence of whatsappFlow itself, not on this field.
      messagePayload.type = "TEXT";
      messagePayload.body = body || `Please complete: ${flowRef.name}`;
      messagePayload.whatsappFlow = { flowId: flowRef.flow_id, cta: "Open" };
    }

    // Send Menu → Utility Template (Messenger): an approved template of this
    // conversation's own Page — the only message allowed after the 24h window
    // when Human Agent isn't available. utils/messengerUtility.js.
    const platformUpper = String(conv.platform || "").toUpperCase();
    if (messengerTemplateId) {
      if (platformUpper !== "FACEBOOK") return res.status(400).json({ success: false, message: "Utility templates are a Messenger feature" });
      let tpl;
      try {
        tpl = await loadApprovedMessengerTemplate(agencyId, conv.integration_id, messengerTemplateId);
      } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message, code: err.code });
      }
      if (!tpl) return res.status(404).json({ success: false, message: "Utility template not found or not approved for this Page" });
      const params = messengerTemplateParams || {};
      const missing = missingMessengerParams(tpl, params);
      if (missing.length) return res.status(400).json({ success: false, code: "TEMPLATE_PARAMS_MISSING", message: `Fill in: ${missing.join(", ")}` });
      const subscriberName = conv.contact_name || [conv.first_name, conv.last_name].filter(Boolean).join(" ") || "Customer";
      const render = (text) => String(text || "")
        .replace(/{{\s*(contact\.)?name\s*}}/gi, subscriberName)
        .replace(/{{\s*(contact\.)?first_name\s*}}/gi, conv.first_name || subscriberName)
        .replace(/{{\s*(contact\.)?last_name\s*}}/gi, conv.last_name || "");
      const send = buildMessengerUtilitySend(tpl, params, render);
      messagePayload.type = "TEMPLATE";
      messagePayload.body = send.bodyText;
      messagePayload.messengerTemplate = send.extraFields.messengerTemplate;
      Object.assign(metadata, {
        template: tpl.name,
        messagingType: "UTILITY",
        ...(send.extraFields.buttons ? { buttons: send.extraFields.buttons } : {}),
        ...(send.extraFields.headerType ? { headerType: send.extraFields.headerType } : {}),
        ...(send.extraFields.headerText ? { headerText: send.extraFields.headerText } : {}),
        ...(send.extraFields.headerMediaUrl ? { headerMediaUrl: send.extraFields.headerMediaUrl } : {}),
      });
    }

    // ─── Messenger / Instagram window + HUMAN_AGENT ───
    // Inside 24h: normal reply. 24h – 7 days: a PERSON's reply goes out with
    // tag HUMAN_AGENT, only when they switched Human Agent on in the composer
    // for this reply (`humanAgent: true`) — never an AI / automated reply.
    // After that: Messenger → Utility template only.
    if ((platformUpper === "FACEBOOK" || platformUpper === "INSTAGRAM") && !messagePayload.messengerTemplate) {
      const win = await conversationWindow(conv.id);
      if (win.state === "HUMAN_AGENT" && senderType === "AGENT" && req.body.humanAgent === true) {
        messagePayload.messageTag = "HUMAN_AGENT";
        metadata.messagingType = "MESSAGE_TAG";
        metadata.messageTag = "HUMAN_AGENT";
      } else if (win.state !== "OPEN") {
        const channel = platformUpper === "FACEBOOK" ? "Messenger" : "Instagram";
        let message;
        if (win.state === "HUMAN_AGENT" && senderType !== "AGENT") message = `Outside ${channel}'s 24-hour window — only a person's reply may be sent now (Human Agent), not an automated one.`;
        else if (win.state === "HUMAN_AGENT") message = `Outside ${channel}'s 24-hour window. Turn on Human Agent in the reply box to send this with Meta's HUMAN_AGENT tag (up to 7 days after their last message)${platformUpper === "FACEBOOK" ? ", or send a Utility template" : ""}.`;
        else message = platformUpper === "FACEBOOK"
          ? "This person hasn't written in the last 7 days — only a Utility template can be sent now."
          : "Instagram's messaging window is closed — wait for this person to write again.";
        return res.status(400).json({ success: false, code: "MESSENGER_WINDOW_CLOSED", message, window: win });
      }
    }

    // ─── Message Credit Limit ───
    try {
      await assertLimit(req.user.agencyId, "max_monthly_messages", 1, req.user?.id);
    } catch (limitErr) {
      return res.status(limitErr.status || 403).json({ success: false, message: limitErr.message, code: limitErr.code });
    }

    // ─── WhatsApp 24-Hour Messaging Window Enforcement ───
    // Outside the 24-hour window from the contact's last inbound message, WhatsApp
    // strictly permits only pre-approved message templates. Free-form messages are rejected.
    const isWhatsApp = (conv.platform || "").toUpperCase() === "WHATSAPP";
    const isTemplate = Boolean(templateId || type === "TEMPLATE" || messagePayload.whatsappTemplate);

    if (isWhatsApp && !isTemplate) {
      let lastInboundTime = conv.last_inbound_at;
      if (!lastInboundTime) {
        const [inboundRows] = await pool.query(
          "SELECT MAX(created_at) AS last_inbound FROM messages WHERE conversation_id = ? AND direction = 'INBOUND'",
          [req.params.id]
        );
        lastInboundTime = inboundRows[0]?.last_inbound;
      }

      const now = Date.now();
      const lastInboundMs = lastInboundTime ? new Date(lastInboundTime).getTime() : 0;
      const windowMs = 24 * 60 * 60 * 1000;
      const isWindowExpired = !lastInboundTime || (now - lastInboundMs > windowMs);

      if (isWindowExpired) {
        return res.status(400).json({
          success: false,
          code: "WHATSAPP_24H_WINDOW_EXPIRED",
          message: "Out of 24 hours window, you can only send a message template.",
        });
      }
    }

    try {
      externalMsgId = await sendPlatformMessage(conv.platform, conv, conv.contactExternalId, messagePayload);
    } catch (apiErr) {
      console.error("API send failed:", apiErr.message);
      // Extract Meta's real error message if available
      const metaError = apiErr?.response?.data?.error;
      let friendlyMsg = "Failed to deliver message via platform API.";
      if (metaError && (platformUpper === "FACEBOOK" || platformUpper === "INSTAGRAM")) {
        friendlyMsg = friendlyMessengerError(metaError, platformUpper) || friendlyMsg;
      } else if (metaError) {
        if (metaError.error_subcode === 2388094 || metaError.code === 131056) {
          friendlyMsg = "WhatsApp message not delivered: 24-hour messaging window expired. Send a Template message to re-open the window.";
        } else if (metaError.code === 190 || metaError.error_subcode === 460) {
          friendlyMsg = "Invalid or expired Access Token. Go to WhatsApp Settings → Activate Number to update your token.";
        } else if (metaError.code === 100) {
          friendlyMsg = `WhatsApp API error: ${metaError.message || "Phone number not registered or not active."}`;
        } else {
          friendlyMsg = metaError.message || friendlyMsg;
        }
      }

      // Persist the attempt as a FAILED message (instead of just returning an error and
      // leaving no trace in the chat) so the conversation shows exactly what was tried and
      // that it never left our server — this is what renders as the red single tick.
      let chatMessage = null;
      try {
        const [failResult] = await pool.query(
          `INSERT INTO messages (conversation_id, direction, type, body, media_url, metadata, external_msg_id, status, failure_stage, failure_reason, created_at)
           VALUES (?, 'OUTBOUND', ?, ?, ?, ?, NULL, 'FAILED', 'SEND', ?, NOW())`,
          [req.params.id, messagePayload.type, messagePayload.body || "", mediaUrl || null, JSON.stringify(metadata), friendlyMsg]
        );
        const [[savedFail]] = await pool.query("SELECT * FROM messages WHERE id = ?", [failResult.insertId]);
        chatMessage = { ...savedFail, metadata };

        emitToAgency(agencyId, "new_message", { conversationId: conv.id, message: chatMessage });
        emitToConversation(conv.id, "new_message", { conversationId: conv.id, message: chatMessage });
      } catch (persistErr) {
        console.error("Failed to persist failed-send message:", persistErr.message);
      }

      return res.status(502).json({ success: false, message: friendlyMsg, metaError, chatMessage });
    }

    const finalMediaUrl = messagePayload.finalMediaUrl || mediaUrl || null;

    // Save outbound message to DB
    const [msgResult] = await pool.query(
      `INSERT INTO messages (conversation_id, direction, type, body, media_url, metadata, external_msg_id, sent_at, created_at)
       VALUES (?, 'OUTBOUND', ?, ?, ?, ?, ?, NOW(), NOW())`,
      [req.params.id, messagePayload.type, messagePayload.body || "", finalMediaUrl, JSON.stringify(metadata), externalMsgId]
    );

    // Update conversation last_message_at
    await pool.query(
      "UPDATE conversations SET last_message_at = NOW(), status = 'ASSIGNED' WHERE id = ?",
      [req.params.id]
    );
    if (conv.status !== "ASSIGNED") {
      // The status change used to be silent, so other agents' lists (and this
      // agent's own status dropdown) kept showing the old status until reload.
      const statusPayload = { conversationId: conv.id, status: "ASSIGNED" };
      emitToAgency(agencyId, "conversation_updated", statusPayload);
      emitToConversation(conv.id, "conversation_updated", statusPayload);
    }

    const [savedMsg] = await pool.query("SELECT * FROM messages WHERE id = ?", [msgResult.insertId]);
    const message = savedMsg[0];
    message.metadata = metadata;

    // Real-time socket emissions
    emitToAgency(agencyId, "new_message", {
      conversationId: conv.id,
      message,
    });
    emitToConversation(conv.id, "new_message", {
      conversationId: conv.id,
      message,
    });

    return res.status(201).json({ success: true, message });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MESSAGING WINDOW (Messenger / Instagram composer banner) ───────────────
// { platform, state: OPEN | HUMAN_AGENT | CLOSED, windowEndsAt, humanAgentEndsAt,
//   humanAgentAvailable, utilityAvailable }. Other channels: state OPEN.
// HUMAN_AGENT = 24h – 7 days: the person may switch Human Agent on for a reply.
router.get("/conversations/:id/messaging-window", async (req, res) => {
  try {
    const [[conv]] = await pool.query(
      `SELECT cv.id, i.platform FROM conversations cv
       JOIN integrations i ON i.id = cv.integration_id
       WHERE cv.id = ? AND cv.agency_id = ?`,
      [req.params.id, req.user.agencyId]
    );
    if (!conv) return res.status(404).json({ success: false, message: "Conversation not found" });
    const platform = String(conv.platform || "").toUpperCase();
    if (platform !== "FACEBOOK" && platform !== "INSTAGRAM") return res.json({ success: true, platform, state: "OPEN" });
    const win = await conversationWindow(conv.id);
    return res.json({
      success: true,
      platform,
      ...win,
      utilityAvailable: platform === "FACEBOOK",
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── TOGGLE BOT FOR CONVERSATION ─────────────────────────────────────────────
router.patch("/conversations/:id/toggle-bot", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    // `reason` is optional and defaults to 'MANUAL' — every pre-existing
    // caller sends no body at all, which keeps working unchanged. See
    // POST /conversations/:id/join below for the "Human Agent Takeover"
    // flow, which also pauses but additionally assigns + sets an
    // auto-resume timer; this route stays the plain pause/resume toggle.
    const reason = req.body?.reason === "HUMAN_TAKEOVER" ? "HUMAN_TAKEOVER" : "MANUAL";
    const [rows] = await pool.query(
      "SELECT id, contact_id, bot_paused FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );

    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const newPaused = rows[0].bot_paused ? 0 : 1;
    if (newPaused === 1) {
      await pool.query(
        "UPDATE conversations SET bot_paused = 1, paused_by_user_id = ?, paused_at = NOW(), pause_reason = ?, auto_resume_at = NULL WHERE id = ? AND agency_id = ?",
        [req.user.id, reason, req.params.id, agencyId]
      );
    } else {
      await pool.query(
        "UPDATE conversations SET bot_paused = 0, paused_by_user_id = NULL, paused_at = NULL, pause_reason = NULL, auto_resume_at = NULL WHERE id = ? AND agency_id = ?",
        [req.params.id, agencyId]
      );
    }
    await pool.query("UPDATE contacts SET bot_paused = ? WHERE id = ? AND agency_id = ?", [newPaused, rows[0].contact_id, agencyId]);

    // If bot was resumed and there's an active flow, or if paused, emit update
    emitToAgency(agencyId, "conversation_updated", {
      conversationId: parseInt(req.params.id),
      botPaused: newPaused === 1,
      pauseReason: newPaused === 1 ? reason : null,
    });

    return res.json({ success: true, botPaused: newPaused === 1 });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── LIVE CHAT TRANSLATOR ─────────────────────────────────────────────────────
// Per-conversation toggle + target language. Translation itself is on-demand
// (see .../messages/:messageId/translate below), not eager on every inbound
// message — cheaper on AI tokens, and matches the "See Translation" pattern
// most chat UIs already use rather than always-on background translation.
router.patch("/conversations/:id/translate", requireModule("feature_live_chat_translator"), async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const { enabled, targetLang } = req.body || {};
    const [rows] = await pool.query("SELECT id FROM conversations WHERE id = ? AND agency_id = ?", [req.params.id, agencyId]);
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    await pool.query(
      "UPDATE conversations SET translate_enabled = ?, translate_target_lang = ? WHERE id = ? AND agency_id = ?",
      [enabled ? 1 : 0, enabled ? (targetLang || "en") : null, req.params.id, agencyId]
    );

    return res.json({ success: true, translateEnabled: Boolean(enabled), translateTargetLang: enabled ? (targetLang || "en") : null });
  } catch (err) {
    console.error(err);
    return res.status(err.status || 500).json({ success: false, message: err.message || "Server error", code: err.code });
  }
});

// Translates one message to the conversation's translate_target_lang,
// caching the result on the message row so it's only ever computed once.
router.post("/conversations/:id/messages/:messageId/translate", requireModule("feature_live_chat_translator"), async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [[conv]] = await pool.query(
      "SELECT id, translate_target_lang FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!conv) return res.status(404).json({ success: false, message: "Conversation not found" });

    const targetLang = req.body?.targetLang || conv.translate_target_lang || "en";

    const [[msg]] = await pool.query(
      "SELECT id, body, translated_text, translated_lang FROM messages WHERE id = ? AND conversation_id = ?",
      [req.params.messageId, req.params.id]
    );
    if (!msg) return res.status(404).json({ success: false, message: "Message not found" });

    if (msg.translated_text && msg.translated_lang === targetLang) {
      return res.json({ success: true, translatedText: msg.translated_text, cached: true });
    }

    await assertLimit(agencyId, "max_ai_tokens_per_month", 0, req.user?.id);

    const translated = await translateText(agencyId, msg.body || "", targetLang);
    await pool.query("UPDATE messages SET translated_text = ?, translated_lang = ? WHERE id = ?", [translated, targetLang, msg.id]);

    return res.json({ success: true, translatedText: translated, cached: false });
  } catch (err) {
    console.error(err);
    return res.status(err.status || 500).json({ success: false, message: err.message || "Server error", code: err.code });
  }
});

// ─── HUMAN AGENT TAKEOVER ("Join Chat") ──────────────────────────────────────
// Pauses bot + AI (same bot_paused flags every existing check already
// enforces — flowEngine.js:174, messageProcessor.js:125, aiReplyEngine.js:106),
// records who took over and when, assigns the conversation to the caller if
// unassigned, and schedules an auto-resume per the integration's
// ai_reply_settings.auto_resume_minutes (utils/botResumeScheduler.js polls
// for it — NULL means "Never", matching the Bot settings dropdown).
router.post("/conversations/:id/join", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT cv.id, cv.contact_id, cv.integration_id, cv.assigned_to_id FROM conversations cv WHERE cv.id = ? AND cv.agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });
    const conv = rows[0];

    // When someone joins, assign to whoever is joining.
    // Ensure an agent profile exists so admin/owner can join even if not previously created as agent.
    let [[agentProfile]] = await pool.query("SELECT id FROM agent_profiles WHERE user_id = ?", [req.user.id]);
    if (!agentProfile) {
      const [ins] = await pool.query(
        "INSERT INTO agent_profiles (user_id, owner_user_id, user_type, team_role) VALUES (?, ?, 'OWNER_USER', 'OWNER')",
        [req.user.id, req.user.id]
      );
      agentProfile = { id: ins.insertId };
    }

    const [[agency]] = await pool.query("SELECT owner_id FROM agencies WHERE id = ?", [agencyId]);
    const isAccountAdmin = req.user.role === "ADMIN" || Number(agency?.owner_id) === Number(req.user.id);
    let assignedToId = agentProfile ? agentProfile.id : conv.assigned_to_id;
    let assignedAgentName = isAccountAdmin ? "Admin" : (req.user.name || null);
    if (!assignedAgentName && assignedToId) {
      const [[agUser]] = await pool.query(
        "SELECT u.name FROM agent_profiles ap JOIN users u ON u.id = ap.user_id WHERE ap.id = ?",
        [assignedToId]
      );
      assignedAgentName = agUser?.name || null;
    }

    const [[settings]] = await pool.query(
      "SELECT auto_resume_minutes FROM ai_reply_settings WHERE integration_id = ?",
      [conv.integration_id]
    );
    const autoResumeMinutes = settings?.auto_resume_minutes ?? null;

    await pool.query(
      `UPDATE conversations
       SET bot_paused = 1, paused_by_user_id = ?, paused_at = NOW(), pause_reason = 'HUMAN_TAKEOVER',
           auto_resume_at = ${autoResumeMinutes ? "DATE_ADD(NOW(), INTERVAL ? MINUTE)" : "NULL"},
           assigned_to_id = ?, status = 'ASSIGNED'
       WHERE id = ? AND agency_id = ?`,
      autoResumeMinutes
        ? [req.user.id, autoResumeMinutes, assignedToId, req.params.id, agencyId]
        : [req.user.id, assignedToId, req.params.id, agencyId]
    );
    await pool.query("UPDATE contacts SET bot_paused = 1 WHERE id = ? AND agency_id = ?", [conv.contact_id, agencyId]);

    const payload = {
      conversationId: parseInt(req.params.id),
      botPaused: true,
      pauseReason: "HUMAN_TAKEOVER",
      pausedByUserId: req.user.id,
      pausedByName: isAccountAdmin ? "Admin" : req.user.name,
      assignedToId,
      assignedAgentName,
      status: "ASSIGNED",
    };
    emitToAgency(agencyId, "conversation_updated", payload);
    emitToConversation(req.params.id, "conversation_updated", payload);

    return res.json({ success: true, ...payload });
  } catch (err) {
    console.error("Join chat error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── LEAVE CHAT (resumes bot, unassigns agent and marks OPEN) ───────────────────────
router.post("/conversations/:id/leave", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      `SELECT cv.id, cv.contact_id
       FROM conversations cv
       WHERE cv.id = ? AND cv.agency_id = ?`,
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    await pool.query(
      `UPDATE conversations
       SET bot_paused = 0, paused_by_user_id = NULL, paused_at = NULL, pause_reason = NULL, auto_resume_at = NULL,
           assigned_to_id = NULL, status = 'OPEN'
       WHERE id = ? AND agency_id = ?`,
      [req.params.id, agencyId]
    );
    await pool.query("UPDATE contacts SET bot_paused = 0 WHERE id = ? AND agency_id = ?", [rows[0].contact_id, agencyId]);

    const payload = {
      conversationId: parseInt(req.params.id),
      botPaused: false,
      pauseReason: null,
      assignedToId: null,
      assignedAgentName: null,
      status: "OPEN"
    };
    emitToAgency(agencyId, "conversation_updated", payload);
    emitToConversation(req.params.id, "conversation_updated", payload);

    return res.json({ success: true, ...payload });
  } catch (err) {
    console.error("Leave chat error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── RESET USER INPUT FLOW ────────────────────────────────────────────────────
// Closes any flow session currently stuck mid-way for this conversation
// (same "COMPLETED" idiom the trigger-flow route already uses before
// starting a new session — see below) without starting a replacement flow,
// so the subscriber's next message is evaluated fresh from the top instead
// of resuming wherever they left off (e.g. stuck on a "Collect Input" node).
router.post("/conversations/:id/reset-flow", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const [result] = await pool.query(
      "UPDATE flow_sessions SET status = 'COMPLETED' WHERE conversation_id = ? AND agency_id = ? AND status = 'ACTIVE'",
      [req.params.id, agencyId]
    );

    return res.json({ success: true, reset: result.affectedRows > 0 });
  } catch (err) {
    console.error("Reset flow error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── UNSUBSCRIBE FROM SEQUENCES ──────────────────────────────────────────────
// Stops every Sequence (drip campaign) this contact is currently actively
// enrolled in — reuses the exact same unsubscribeContactFromSequence()
// routes/sequences.js already exports for the per-sequence HTTP unsubscribe
// route and the Flow Builder's "Stop Sequence" node, just applied to all of
// a contact's active enrollments at once from the Inbox subscriber panel.
router.post("/conversations/:id/unsubscribe", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id, contact_id, integration_id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    // BOT SCOPE: this conversation belongs to one bot account, so it only ever stops THAT
    // bot's sequences — never sequences another bot enrolled the same contact in.
    const [activeSubs] = await pool.query(
      `SELECT DISTINCT ss.sequence_id FROM sequence_subscribers ss
       JOIN sequences sq ON sq.id = ss.sequence_id AND sq.agency_id = ? AND sq.integration_id = ?
       WHERE ss.contact_id = ? AND ss.status = 'ACTIVE'`,
      [agencyId, rows[0].integration_id, rows[0].contact_id]
    );

    let stopped = 0;
    for (const s of activeSubs) {
      const result = await unsubscribeContactFromSequence(s.sequence_id, agencyId, rows[0].contact_id, { integrationId: rows[0].integration_id });
      stopped += result.stopped || 0;
    }

    return res.json({ success: true, sequencesStopped: stopped });
  } catch (err) {
    console.error("Unsubscribe error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MARK / UNMARK CONVERSATION CONTACT AS SPAM ─────────────────────────────
router.patch("/conversations/:id/spam", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const { reason } = req.body || {};
    const [rows] = await pool.query(
      "SELECT id, contact_id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const contactId = rows[0].contact_id;
    await pool.query(
      "UPDATE contacts SET is_spam = 1, spam_at = NOW(), spam_reason = ?, spam_by = ? WHERE id = ? AND agency_id = ?",
      [reason?.trim() || null, req.user.id, contactId, agencyId]
    );

    // Also stop any active sequence enrollments for this contact
    await pool.query(
      `UPDATE sequence_subscribers ss JOIN sequences s ON s.id = ss.sequence_id
       SET ss.status = 'STOPPED'
       WHERE ss.contact_id = ? AND s.agency_id = ? AND ss.status IN ('ACTIVE','PAUSED')`,
      [contactId, agencyId]
    );

    const { emitToAgency } = await import("../utils/socket.js");
    emitToAgency(agencyId, "contact_updated", { contactId, isSpam: true, spamReason: reason?.trim() || null });
    emitToAgency(agencyId, "contact_sequences_updated", { contactId });
    return res.json({ success: true, isSpam: true });
  } catch (err) {
    console.error("Conversation mark spam error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.patch("/conversations/:id/unspam", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id, contact_id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const contactId = rows[0].contact_id;
    await pool.query(
      "UPDATE contacts SET is_spam = 0, spam_at = NULL, spam_reason = NULL, spam_by = NULL WHERE id = ? AND agency_id = ?",
      [contactId, agencyId]
    );

    const { emitToAgency } = await import("../utils/socket.js");
    emitToAgency(agencyId, "contact_updated", { contactId, isSpam: false });
    return res.json({ success: true, isSpam: false });
  } catch (err) {
    console.error("Conversation unspam error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── CLEAR CONVERSATION HISTORY ──────────────────────────────────────────────
// Deletes every message in this conversation. The conversation row itself
// (and the contact) stays intact — only its message timeline is wiped. The
// conversation-list preview (lastMessageBody/lastMessageTime, GET /conversations
// above) is derived live from `messages` via a correlated subquery, so it
// naturally goes blank; last_message_at/unread_count are reset here too so
// list ordering and the unread badge don't keep referencing deleted messages.
router.delete("/conversations/:id/messages", async (req, res) => {
  try {
    const agencyId = req.user.agencyId;
    const [rows] = await pool.query(
      "SELECT id FROM conversations WHERE id = ? AND agency_id = ?",
      [req.params.id, agencyId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Conversation not found" });

    const [result] = await pool.query("DELETE FROM messages WHERE conversation_id = ?", [req.params.id]);
    await pool.query(
      "UPDATE conversations SET last_message_at = NULL, unread_count = 0 WHERE id = ?",
      [req.params.id]
    );

    const payload = { conversationId: parseInt(req.params.id) };
    emitToAgency(agencyId, "conversation_history_cleared", payload);
    emitToConversation(req.params.id, "conversation_history_cleared", payload);

    return res.json({ success: true, deleted: result.affectedRows });
  } catch (err) {
    console.error("Clear history error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── MANUALLY TRIGGER A FLOW FOR CONVERSATION ────────────────────────────────
router.post("/conversations/:id/trigger-flow", async (req, res) => {
  try {
    const { flowId } = req.body;
    const agencyId = req.user.agencyId;
    if (!flowId) return res.status(400).json({ success: false, message: "Flow ID is required" });

    // Verify flow exists
    const [flows] = await pool.query("SELECT * FROM flows WHERE id = ? AND agency_id = ? AND is_active = 1", [flowId, agencyId]);
    if (!flows.length) return res.status(404).json({ success: false, message: "Active flow not found" });
    const flow = flows[0];

    // Verify conversation exists
    const [convs] = await pool.query(`
      SELECT cv.*, i.platform as integrationPlatform, i.access_token, i.wa_phone_number_id, i.fb_page_id, i.ig_account_id,
             c.id as contactId, c.name as contactName, c.phone as contactPhone, c.email as contactEmail, c.wa_username as contactUsername, c.external_id as contactExternalId
      FROM conversations cv
      JOIN integrations i ON i.id = cv.integration_id
      JOIN contacts c ON c.id = cv.contact_id
      WHERE cv.id = ? AND cv.agency_id = ?
    `, [req.params.id, agencyId]);

    if (!convs.length) return res.status(404).json({ success: false, message: "Conversation not found" });
    const conv = convs[0];

    // Close any previous active session
    await pool.query("UPDATE flow_sessions SET status = 'COMPLETED' WHERE conversation_id = ? AND status = 'ACTIVE'", [conv.id]);

    const nodes = JSON.parse(flow.nodes_json || "[]");
    const startNode = nodes.find(n => n.type === "start") || nodes[0];
    if (!startNode) return res.status(400).json({ success: false, message: "Flow has no start node" });

    // Create active flow session
    const [sessRes] = await pool.query(
      "INSERT INTO flow_sessions (agency_id, conversation_id, flow_id, current_node_id, variables, status) VALUES (?, ?, ?, ?, ?, 'ACTIVE')",
      [agencyId, conv.id, flow.id, startNode.id, JSON.stringify({})]
    );

    // Unpause bot for this conversation so flow can execute
    await pool.query("UPDATE conversations SET bot_paused = 0 WHERE id = ?", [conv.id]);
    await pool.query("UPDATE contacts SET bot_paused = 0 WHERE id = ?", [conv.contactId]);

    // Import and execute processFlow directly
    const { processFlow } = await import("../utils/flowEngine.js");
    const contactObj = { id: conv.contactId, name: conv.contactName, phone: conv.contactPhone, email: conv.contactEmail, external_id: conv.contactExternalId };
    const integObj = { id: conv.integration_id, platform: conv.platform, access_token: conv.access_token, wa_phone_number_id: conv.wa_phone_number_id, fb_page_id: conv.fb_page_id, ig_account_id: conv.ig_account_id };

    await processFlow(agencyId, conv.platform, conv, contactObj, "", integObj);

    emitToAgency(agencyId, "conversation_updated", {
      conversationId: conv.id,
      botPaused: false
    });

    return res.json({ success: true, message: `Flow "${flow.name}" triggered successfully` });
  } catch (err) {
    console.error("Trigger flow error:", err);
    return res.status(500).json({ success: false, message: "Failed to trigger flow" });
  }
});

// ─── TRANSCRIBE A VOICE MESSAGE (utils/transcribe.js) ─────────────────────────
router.post("/conversations/:id/messages/:messageId/transcribe", async (req, res) => {
  try {
    const agencyId = req.tenant?.agencyId ?? req.user.agencyId;
    const [[conv]] = await pool.query("SELECT id FROM conversations WHERE id = ? AND agency_id = ?", [req.params.id, agencyId]);
    if (!conv) return res.status(404).json({ success: false, message: "Conversation not found" });
    const transcript = await transcribeMessage(agencyId, Number(req.params.messageId));
    return res.json({ success: true, transcript });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error("Transcribe error:", err);
    return res.status(500).json({ success: false, message: "Transcription failed" });
  }
});

// ─── INBOX QUALITY: SLA target, CSAT, automatic assignment (utils/inboxQuality.js) ──
router.use("/inbox-quality", authMiddleware, roleMiddleware("RESELLER", "ADMIN", "USER"), requireModule("feature_live_chat"));

router.get("/inbox-quality/settings", async (req, res) => {
  try {
    return res.json({ success: true, settings: await getInboxSettings(req.tenant?.agencyId ?? req.user.agencyId) });
  } catch (err) {
    console.error("Inbox settings error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.put("/inbox-quality/settings", async (req, res) => {
  try {
    await saveInboxSettings(req.tenant?.agencyId ?? req.user.agencyId, req.body || {});
    return res.json({ success: true, message: "Inbox settings saved" });
  } catch (err) {
    console.error("Save inbox settings error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.get("/inbox-quality/metrics", async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    return res.json({ success: true, metrics: await inboxMetrics(req.tenant?.agencyId ?? req.user.agencyId, days) });
  } catch (err) {
    console.error("Inbox metrics error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

export default router;
