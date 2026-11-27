import express from "express";
import pool from "../db.js";
import { processFlow } from "../utils/flowEngine.js";
import { runAIReply } from "../utils/aiReplyEngine.js";
import { handleAppointmentBooking } from "../utils/appointmentBookingEngine.js";
import { getBusinessHoursStatus } from "../utils/businessHours.js";
import {
  findOrCreateContact,
  findOrCreateConversation,
  saveMessage,
  matchBotRules,
} from "../utils/messageProcessor.js";
import { emitToAgency, emitToConversation } from "../utils/socket.js";
import { buildDeepLink } from "../utils/deepLinkBuilder.js";
import { logBotPausedSkip } from "../utils/botLogger.js";
import { isWorkspaceExpired } from "../utils/subscriptionStatus.js";
import { handleQuickActionInbound, runNoMatchReply } from "../utils/quickActions.js";
import { isValidTimeZone } from "../utils/subscriberLocale.js";
import { notifyAssigneeOfInbound } from "../utils/webPush.js";
import { removeActiveSequencesOnReply } from "./sequences.js";

const router = express.Router();

// A Chat Widget only ever works on the website(s) configured in its own
// `allowed_domains` (comma-separated) — enforced here, server-side, because
// the embed <script> and its public widgetKey are copyable by anyone; CORS
// on these routes intentionally allows any origin (see index.js) precisely
// because THIS check, not CORS, is the real authorization boundary.
//
// Every widget must have a website configured — an empty `allowed_domains`
// is treated as "not yet set up", not "any site allowed" (see
// checkWidgetOrigin below). Subdomains of a listed domain match too (e.g.
// "example.com" allows "shop.example.com") — a deliberate, existing product
// decision, not an oversight, and disclosed to the widget owner when they
// configure the domain (see ChatWidgetManager.jsx's creation prompt).
function isOriginAllowed(req, allowedDomainsRaw) {
  const list = (allowedDomainsRaw || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

  const sourceUrl = req.get("origin") || req.get("referer") || "";
  let host = "";
  try {
    host = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    host = "";
  }

  // Always permit local development / loopback origins so widgets can be tested locally
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  if (process.env.BACKEND_URL) {
    try {
      const backendHost = new URL(process.env.BACKEND_URL).hostname.toLowerCase();
      if (host === backendHost) return true;
    } catch {}
  }
  if (process.env.FRONTEND_URL) {
    try {
      const frontendHost = new URL(process.env.FRONTEND_URL).hostname.toLowerCase();
      if (host === frontendHost) return true;
    } catch {}
  }

  if (!list.length) return false; // no domains configured -> deny by default
  if (!host) return false; // no usable Origin/Referer but domains ARE restricted — reject

  return list.some((d) => host === d || host.endsWith(`.${d}`));
}

// Shared gate for every public widget route: distinguishes "nobody has
// configured a website for this widget yet" (a setup gap the owner needs to
// fix) from "a website IS configured, but this request didn't come from it"
// (someone using a copied embed snippet on the wrong site) — same 403 status,
// different message, so the widget owner isn't left guessing which case it is.
function checkWidgetOrigin(req, widget) {
  if (!widget.allowed_domains || !widget.allowed_domains.trim()) {
    return { ok: false, status: 403, message: "This Chat Widget has not been configured with an authorized website yet." };
  }
  if (!isOriginAllowed(req, widget.allowed_domains)) {
    return { ok: false, status: 403, message: "This Chat Widget is not authorized for this website." };
  }
  return { ok: true };
}

async function resolveWidgetPrefill(widget) {
  if (widget.prefill_message && widget.prefill_message.trim()) {
    return widget.prefill_message.trim();
  }
  if (widget.flow_id) {
    try {
      const [[flow]] = await pool.query("SELECT nodes_json FROM flows WHERE id = ?", [widget.flow_id]);
      if (flow?.nodes_json) {
        const nodes = JSON.parse(flow.nodes_json || "[]");
        const start = nodes.find((n) => n.type === "start");
        const prefill = (start?.data?.prefillMessage || "").trim();
        if (prefill) return prefill;
      }
    } catch {}
  }
  return "";
}

const DEFAULT_CHATBOT_CARDS = [
  { id: "chatbot-1", title: "Book a demo", subtitle: "Schedule a personalized demo", icon: "calendar", trigger: "Book a demo" },
  { id: "chatbot-2", title: "Product tour", subtitle: "See how it works", icon: "play", trigger: "Product tour" },
  { id: "chatbot-3", title: "Documentation", subtitle: "Browse our guides", icon: "book", trigger: "Documentation" },
];

async function loadFlowStartData(flowId) {
  if (!flowId) return null;
  try {
    const [[flow]] = await pool.query("SELECT nodes_json FROM flows WHERE id = ?", [flowId]);
    if (flow?.nodes_json) {
      const nodes = JSON.parse(flow.nodes_json || "[]");
      const start = nodes.find((n) => n.type === "start");
      return start?.data || null;
    }
  } catch {}
  return null;
}

// Shared shape between GET /webchat/config (styling only, fired on page load
// so the closed-state launcher button can be styled correctly before the
// visitor ever interacts) and POST /webchat/init's `widget` field below.
// `deepLink` is only populated for a DEEPLINK widget (see buildDeepLink) —
// null for an ordinary WEBCHAT widget, which has no external hand-off.
function serializeWidgetConfig(widget, deepLink = null, effectivePrefill = null, brandName = null, flowStartData = null) {
  let cards = null;
  if (widget.chatbot_cards) {
    try {
      cards = typeof widget.chatbot_cards === "string" ? JSON.parse(widget.chatbot_cards) : widget.chatbot_cards;
    } catch {}
  }
  if (!cards && flowStartData?.chatbotCards && Array.isArray(flowStartData.chatbotCards) && flowStartData.chatbotCards.length > 0) {
    cards = flowStartData.chatbotCards;
  }
  if (!cards || !Array.isArray(cards) || cards.length === 0) {
    cards = DEFAULT_CHATBOT_CARDS;
  }

  return {
    widgetType: widget.widget_type || "WEBCHAT",
    targetPlatform: widget.target_platform || null,
    deepLink,
    name: widget.name,
    primaryColor: widget.primary_color || "#3b82f6",
    logoUrl: widget.logo_url || flowStartData?.logoUrl,
    displayName: widget.display_name || flowStartData?.displayName || widget.name,
    headerBgColor: widget.header_bg_color || flowStartData?.headerBgColor || widget.primary_color || "#3b82f6",
    headerTextColor: widget.header_text_color || flowStartData?.headerTextColor || "#ffffff",
    greetingMessage: widget.greeting_message || flowStartData?.greetingMessage,
    placeholderText: widget.placeholder_text || flowStartData?.placeholderText,
    prefillMessage: effectivePrefill !== null ? effectivePrefill : (widget.prefill_message || flowStartData?.prefillMessage),
    position: widget.position || flowStartData?.position || "BOTTOM_RIGHT",
    openOnStartup: Boolean(widget.open_on_startup ?? flowStartData?.openOnStartup),
    offsetX: widget.offset_x ?? flowStartData?.offsetX ?? 20,
    offsetY: widget.offset_y ?? flowStartData?.offsetY ?? 20,
    buttonText: widget.button_text || flowStartData?.buttonText,
    buttonBgColor: widget.button_bg_color || flowStartData?.buttonBgColor || widget.primary_color || "#3b82f6",
    buttonTextColor: widget.button_text_color || flowStartData?.buttonTextColor || "#ffffff",
    buttonSize: widget.button_size || flowStartData?.buttonSize || "MEDIUM",
    brandName: brandName || "Nexa AI",
    homeTitle: widget.home_title || flowStartData?.homeTitle || "Welcome!",
    homeSubtitle: widget.home_subtitle || flowStartData?.homeSubtitle || "How can we help?",
    replyTimeText: widget.reply_time_text || flowStartData?.replyTimeText || "We typically reply within a few minutes",
    startConversationText: widget.start_conversation_text || flowStartData?.startConversationText || "Start a conversation",
    chatbotCards: cards,
  };
}

// Loads the integration a DEEPLINK widget points at (WhatsApp/Facebook/
// Telegram/Instagram) so its deep link can be computed — includes the
// Telegram bot_username join the same way routes/flows.js and
// routes/channels.js already do.
async function loadTargetIntegration(integrationId) {
  if (!integrationId) return null;
  const [[row]] = await pool.query(
    `SELECT i.platform, i.wa_display_phone, i.fb_page_id, i.ig_username, tb.bot_username AS tg_bot_username
     FROM integrations i
     LEFT JOIN telegram_bots tb ON tb.integration_id = i.id
     WHERE i.id = ?`,
    [integrationId]
  );
  return row || null;
}

// ─── GET ACTIVE WIDGETS FOR PUBLIC MARKETING / LANDING PAGES ─────────────────
router.get("/webchat/landing-widgets", async (req, res) => {
  try {
    // Public and unauthenticated, so it may only ever expose the PLATFORM's own
    // widgets (the ones the marketing site is meant to embed). It used to list
    // every active widget of every workspace, publishing each customer's widget
    // key and name to anyone and putting their chatbots on the platform's site.
    const [widgets] = await pool.query(
      `SELECT w.id, w.widget_key, w.name, w.widget_type, w.position
       FROM webchat_widgets w
       JOIN agencies a ON a.id = w.agency_id AND a.account_type = 'PLATFORM'
       WHERE w.is_active = 1 ORDER BY w.id ASC`
    );
    const widgetKeys = widgets.map((w) => w.widget_key);
    return res.json({ success: true, widgetKeys, widgets });
  } catch (err) {
    console.error("Landing widgets error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── WIDGET STYLING CONFIG (PUBLIC, no contact/conversation side-effects) ────
// Fired immediately on page load (before the visitor ever clicks anything)
// so the closed-state launcher button can be positioned/colored/labeled
// correctly from the start. Deliberately separate from POST /webchat/init
// below, which creates a contact+conversation — that stays lazy, firing only
// once the visitor actually opens the window, so simply loading a page that
// embeds the widget never creates a phantom conversation.
router.get("/webchat/config", async (req, res) => {
  try {
    const { widgetKey } = req.query;
    if (!widgetKey) return res.status(400).json({ success: false, message: "Widget key is required" });

    const [widgets] = await pool.query(
      `SELECT w.*, a.name AS agency_name, a.custom_branding 
       FROM webchat_widgets w 
       LEFT JOIN agencies a ON a.id = w.agency_id 
       WHERE w.widget_key = ? AND w.is_active = 1 LIMIT 1`,
      [widgetKey]
    );
    if (!widgets.length) return res.status(404).json({ success: false, message: "Widget not found or inactive" });
    const widget = widgets[0];

    const originCheck = checkWidgetOrigin(req, widget);
    if (!originCheck.ok) return res.status(originCheck.status).json({ success: false, message: originCheck.message });

    let brandName = "Nexa AI";
    if (widget.agency_name) brandName = widget.agency_name;
    if (widget.custom_branding) {
      try {
        const cb = typeof widget.custom_branding === "string" ? JSON.parse(widget.custom_branding) : widget.custom_branding;
        if (cb?.brandName || cb?.companyName) brandName = cb.brandName || cb.companyName;
      } catch {}
    }

    const effectivePrefill = await resolveWidgetPrefill(widget);
    let deepLink = null;
    if (widget.widget_type === "DEEPLINK") {
      const target = await loadTargetIntegration(widget.integration_id);
      deepLink = buildDeepLink(target, { prefillMessage: effectivePrefill || widget.prefill_message });
    }

    const flowStartData = await loadFlowStartData(widget.flow_id);
    return res.json({ success: true, widget: serializeWidgetConfig(widget, deepLink, effectivePrefill, brandName, flowStartData) });
  } catch (err) {
    console.error("Webchat config error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── INITIALIZE WEBCHAT SESSION (PUBLIC) ──────────────────────────────────────
router.post("/webchat/init", async (req, res) => {
  try {
    const { widgetKey, visitorId } = req.body;
    if (!widgetKey) {
      return res.status(400).json({ success: false, message: "Widget key is required" });
    }

    // Find webchat widget config
    const [widgets] = await pool.query(
      `SELECT w.*, a.name AS agency_name, a.custom_branding 
       FROM webchat_widgets w 
       LEFT JOIN agencies a ON a.id = w.agency_id 
       WHERE w.widget_key = ? AND w.is_active = 1 LIMIT 1`,
      [widgetKey]
    );

    if (!widgets.length) {
      return res.status(404).json({ success: false, message: "Widget not found or inactive" });
    }
    const widget = widgets[0];

    let brandName = "Nexa AI";
    if (widget.agency_name) brandName = widget.agency_name;
    if (widget.custom_branding) {
      try {
        const cb = typeof widget.custom_branding === "string" ? JSON.parse(widget.custom_branding) : widget.custom_branding;
        if (cb?.brandName || cb?.companyName) brandName = cb.brandName || cb.companyName;
      } catch {}
    }

    const originCheck = checkWidgetOrigin(req, widget);
    if (!originCheck.ok) return res.status(originCheck.status).json({ success: false, message: originCheck.message });
    if (widget.widget_type === "DEEPLINK") {
      // A deep-link widget never runs a conversation on our side — widget.js
      // hands off straight to wa.me/m.me/t.me/ig.me instead of calling this
      // route at all. Guarded here too in case it's ever hit directly.
      return res.status(400).json({ success: false, message: "This widget hands off to an external app and has no chat session to initialize." });
    }
    const agencyId = widget.agency_id;
    const integrationId = widget.integration_id;

    // Load integration details
    const [integrations] = await pool.query(
      "SELECT * FROM integrations WHERE id = ? LIMIT 1",
      [integrationId]
    );
    const integration = integrations[0];

    // Generate session ID if not exists
    const sessId = visitorId || `visitor_${widgetKey}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    // The visitor's own browser time zone / language (widget.js) — shown in the
    // Inbox's subscriber banner (utils/subscriberLocale.js). Only a real IANA zone is kept.
    const visitorProfile = {
      timezoneName: isValidTimeZone(req.body.timezone) ? req.body.timezone : null,
      language: typeof req.body.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(req.body.language) ? req.body.language.slice(0, 20) : null,
    };

    // Create or get contact
    const contact = await findOrCreateContact(
      agencyId,
      "WEBCHAT",
      sessId,
      `Webchat Visitor (${sessId.slice(-4)})`,
      null,
      null,
      visitorProfile.timezoneName || visitorProfile.language ? visitorProfile : null
    );

    // Create or get conversation
    const { conversation, isNew } = await findOrCreateConversation(
      agencyId,
      contact.id,
      integrationId,
      "WEBCHAT",
      contact._overLimit
    );

    // If new conversation, we can optionally send the greeting message
    if (isNew && widget.greeting_message) {
      // Save welcome message as bot message
      await pool.query(
        `INSERT INTO messages (conversation_id, direction, type, body, created_at)
         VALUES (?, 'OUTBOUND', 'TEXT', ?, NOW())`,
        [conversation.id, widget.greeting_message]
      );
    }

    // Load existing messages for this conversation
    const [messages] = await pool.query(
      "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC",
      [conversation.id]
    );

    const effectivePrefill = await resolveWidgetPrefill(widget);
    const flowStartData = await loadFlowStartData(widget.flow_id);

    return res.json({
      success: true,
      visitorId: sessId,
      conversationId: conversation.id,
      widget: serializeWidgetConfig(widget, null, effectivePrefill, brandName, flowStartData),
      messages,
    });
  } catch (err) {
    console.error("Webchat init error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ─── SEND VISITOR MESSAGE (PUBLIC) ────────────────────────────────────────────
router.post("/webchat/message", async (req, res) => {
  try {
    const { widgetKey, visitorId, conversationId, body, triggerHandle } = req.body;
    if (!widgetKey || !visitorId || !conversationId || !body) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    // Verify widget
    const [widgets] = await pool.query(
      "SELECT * FROM webchat_widgets WHERE widget_key = ? AND is_active = 1 LIMIT 1",
      [widgetKey]
    );
    if (!widgets.length) {
      return res.status(404).json({ success: false, message: "Widget not found" });
    }
    const widget = widgets[0];

    // Previously only /webchat/config and /webchat/init checked this —
    // meaning once a conversation existed (via init), anyone holding the
    // widgetKey could keep sending messages into it from any origin. Same
    // gate as the other two public routes.
    const originCheck = checkWidgetOrigin(req, widget);
    if (!originCheck.ok) return res.status(originCheck.status).json({ success: false, message: originCheck.message });

    const agencyId = widget.agency_id;
    const integrationId = widget.integration_id;

    const [integrations] = await pool.query(
      "SELECT * FROM integrations WHERE id = ? LIMIT 1",
      [integrationId]
    );
    const integration = integrations[0];

    // Verify conversation
    const [convs] = await pool.query(
      "SELECT * FROM conversations WHERE id = ? AND agency_id = ? AND status != 'RESOLVED'",
      [conversationId, agencyId]
    );
    if (!convs.length) {
      return res.status(404).json({ success: false, message: "Conversation not found or resolved" });
    }
    const conversation = convs[0];

    // Get contact
    const [contacts] = await pool.query("SELECT * FROM contacts WHERE id = ?", [conversation.contact_id]);
    const contact = contacts[0];

    // A blocked visitor's messages are dropped before saving or any
    // bot/AI/agent notification — see migrate_block_subscriber.js.
    if (contact?.is_blocked) {
      return res.status(403).json({ success: false, message: "This conversation is no longer available." });
    }

    // Save message
    const message = await saveMessage(conversationId, "INBOUND", "TEXT", body, null);

    // Emit sockets
    emitToAgency(agencyId, "new_message", {
      conversationId,
      message,
    });
    notifyAssigneeOfInbound(conversationId, message); // browser push, background
    emitToConversation(conversationId, "new_message", {
      conversationId,
      message,
    });

    // Sequence Messages: If Customers reply at any point in a sequence message,
    // the sequence should be removed for that subscriber.
    if (contact?.id) {
      await removeActiveSequencesOnReply({ agencyId, contactId: contact.id, integrationId })
        .catch((e) => console.warn("[Sequence] webchat remove on reply error:", e.message));
    }

    // When a subscriber is marked as spam, the bot should not reply to the subscriber at all.
    if (contact?.is_spam) {
      console.log(`[Bot Suppressed] Webchat contact #${contact.id} is marked as spam — bot will not reply.`);
      return res.json({ success: true, message });
    }

    const effectivePrefill = await resolveWidgetPrefill(widget);

    // Business Hours (Bot Manager → Bot Settings → Business Hours) — a no-op
    // unless this bot's own schedule says so. See the equivalent gate in
    // routes/webhook.js for the full reasoning.
    const bh = await getBusinessHoursStatus(agencyId, integration?.id);
    const offHours = bh.enabled && !bh.withinHours;
    const allowBotNow = !offHours || bh.allowBotReplies;
    const allowAiNow = !offHours || bh.allowAiReplies;

    // Quick Actions (utils/quickActions.js): a Chat with Human / Chat with Robot
    // button or keyword — before the paused-bot checks, same as routes/webhook.js.
    const quick = await handleQuickActionInbound({ agencyId, platform: "WEBCHAT", integration, conversation, contact, text: body, buttonRoute: null, msgType: "TEXT" })
      .catch((e) => { console.error("[Quick Action] webchat:", e.message); return false; });
    if (quick) return res.json({ success: true, message });

    // 1. Check if user is inside an ongoing interactive appointment booking session
    const [activeSessions] = await pool.query(
      `SELECT * FROM appointment_booking_sessions 
       WHERE conversation_id = ? AND status = 'ACTIVE' AND expires_at > NOW() 
       ORDER BY id DESC LIMIT 1`,
      [conversationId]
    );

    // Expired plan → the visitor's message is kept for the Inbox, but no bot or AI answers.
    if (await isWorkspaceExpired(agencyId)) return res.json({ success: true });

    let aptRan = false;
    if (activeSessions.length > 0) {
      aptRan = allowBotNow && await handleAppointmentBooking(agencyId, "WEBCHAT", conversation, contact, body, integration, "TEXT", null);
      if (aptRan) return res.json({ success: true, message: "Appointment flow processed" });
    }

    // Resolve chatbot card handle if triggered from widget
    let resolvedSourceHandle = triggerHandle || null;
    if (!resolvedSourceHandle) {
      let cards = null;
      if (widget.chatbot_cards) {
        try { cards = typeof widget.chatbot_cards === "string" ? JSON.parse(widget.chatbot_cards) : widget.chatbot_cards; } catch {}
      }
      if (!cards && widget.flow_id) {
        const flowStart = await loadFlowStartData(widget.flow_id);
        cards = flowStart?.chatbotCards;
      }
      if (!cards || !Array.isArray(cards)) cards = DEFAULT_CHATBOT_CARDS;

      const trimmedBody = (body || "").trim().toLowerCase();
      const matchedCard = cards.find(c => {
        const trig = (c.trigger || c.title || "").trim().toLowerCase();
        const title = (c.title || "").trim().toLowerCase();
        return trimmedBody === trig || trimmedBody === title;
      });
      if (matchedCard) {
        resolvedSourceHandle = matchedCard.id;
      } else if (trimmedBody === "start a conversation" || trimmedBody === (widget.start_conversation_text || "").trim().toLowerCase()) {
        resolvedSourceHandle = "next-step";
      }
    }

    // 2. Run Flow engine
    const flowRan = await processFlow(agencyId, "WEBCHAT", conversation, contact, body, integration, "TEXT", null, null, {
      widgetId: widget.id,
      widgetFlowId: widget.flow_id,
      widgetPrefillMessage: effectivePrefill || widget.prefill_message,
      suppressNewTrigger: offHours && !allowBotNow,
      offHoursFlowId: offHours ? bh.offHoursFlowId : null,
      sourceHandle: resolvedSourceHandle,
    });
    if (flowRan) return res.json({ success: true, message });

    // 3. If no flow ran and not in an active session, check for appointment trigger (e.g. "Book a demo")
    if (!aptRan) {
      aptRan = allowBotNow && await handleAppointmentBooking(agencyId, "WEBCHAT", conversation, contact, body, integration, "TEXT", null);
      if (aptRan) return res.json({ success: true, message: "Appointment flow processed" });
    }

    // 4. AI Reply "Always trigger" mode
    const aiRanEarly = allowAiNow && await runAIReply(agencyId, "WEBCHAT", conversation, contact, body, integration, "TEXT", "always");
    if (!aiRanEarly) {
      // 5. Run bot rules fallback
      const ruleRan = allowBotNow && await matchBotRules(agencyId, "WEBCHAT", conversation, contact, body, integration);
      if (!ruleRan) {
        // 6. AI Reply "Only when nothing else matches" mode
        let aiRan = false;
        if (allowAiNow) {
          aiRan = await runAIReply(agencyId, "WEBCHAT", conversation, contact, body, integration, "TEXT", "fallback");
        }

        // 7. Built-in intelligent bot fallback replies for pre-built widget options
        if (!aiRan && allowBotNow) {
          const lowerBody = (body || "").trim().toLowerCase();
          let botReplyText = "";
          if (lowerBody === "product tour" || lowerBody.includes("product tour")) {
            botReplyText = "👋 Welcome to our product tour! Here is what our platform enables for your business:\n\n✨ Omnichannel Messaging: Connect Webchat, WhatsApp, Messenger, Instagram, and Telegram in one unified inbox.\n🤖 Visual Flow Builder: Build conversational bots with zero coding.\n📅 Smart Appointments: Let visitors book demos and consultations automatically.\n⚡ AI Replies: Supercharge your customer support with 24/7 intelligent responses.\n\nType a question or ask us anything to explore more!";
          } else if (lowerBody === "documentation" || lowerBody.includes("documentation") || lowerBody === "docs") {
            botReplyText = "📚 Welcome to our documentation center! Here are helpful guides to get you started:\n\n📖 Getting Started: Connect your channels and configure your first chat widget.\n🤖 Flow Building: Create automated interactive sequences and triggers.\n📅 Appointment Manager: Set up your availability, booking slots, and reminders.\n\nFeel free to ask any question here, and our support team will assist you right away!";
          } else if (lowerBody === "start a conversation" || lowerBody === "start" || lowerBody === "hello" || lowerBody === "hi") {
            botReplyText = widget.greeting_message || "Hi there! How can we help you today? Feel free to ask any questions or choose an option above.";
          }

          // Nothing answered: the widget bot's No match reply (Quick Actions).
          if (!botReplyText) {
            await runNoMatchReply({ agencyId, platform: "WEBCHAT", integration, conversation, contact })
              .catch((err) => console.error("[Quick Action] webchat no-match:", err.message));
          }
          if (botReplyText) {
            const savedMsg = await saveMessage(conversationId, "OUTBOUND", "TEXT", botReplyText, null, null, { senderType: "BOT", senderName: widget.display_name || "Bot" });
            emitToAgency(agencyId, "new_message", { conversationId, message: savedMsg });
            emitToConversation(conversationId, "new_message", { conversationId, message: savedMsg });
          }
        }
      }
    }

    return res.json({ success: true, message });
  } catch (err) {
    console.error("Webchat message error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

export default router;
