import { Tag, Layers, Settings2, Headset, Bot as BotIcon, BellOff, BellRing } from 'lucide-react';
import { validateMessengerTemplate } from '../../Components/Templates/messengerTemplateUtils';
import { validateMessageTemplate } from '../../Components/Templates/messageTemplateUtils';
import { ctaUrlProblem } from '../../utils/ctaUrlRules';
import { channelLimitProblem } from '../../utils/flowChannelRules';

const PLATFORM_RULES = {
  WHATSAPP: {
    text: true,
    // Message Template element — an approved template, the only message WhatsApp
    // accepts outside the 24-hour window. WhatsApp-only (absent elsewhere = unsupported).
    whatsappTemplate: true,
    interactive: true, // WhatsApp Interactive message with Header, Body, Footer & Reply/CTA buttons
    whatsappCtaUrl: true, // CTA URL Button — one link button (utils/ctaUrlRules.js); WhatsApp only
    image: true,
    video: true,
    audio: true,
    file: true,
    buttons: 3,        // WhatsApp Interactive Reply Buttons (max 3)
    quickReplies: 3,   // WhatsApp Interactive Reply Buttons (max 3 buttons, max 20 chars; 4-10 adapt to list)
    listMenu: 10,      // WhatsApp Interactive List Message (max 10 items)
    card: false,
    carousel: false,
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: true,     // WhatsApp In-Chat Payment / Catalog Orders
    handoff: true,
    end: true,
    appointment: true, // WhatsApp Appointment Booking (interactive lists + buttons)
  },
  FACEBOOK: {
    text: true,
    // Utility Template element — an approved Messenger Utility template, the only
    // automated Messenger message allowed after the 24-hour window. Messenger-only.
    messengerTemplate: true,
    interactive: false,
    image: true,
    video: true,
    audio: true,
    file: true,
    buttons: 3,        // Messenger Button Template (max 3)
    quickReplies: 13,  // Messenger Quick Replies (max 13)
    listMenu: false,
    card: true,        // Generic Template Card
    carousel: 10,      // Generic Template Carousel (max 10 cards)
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    marketingOptIn: true, // Marketing Messages opt-in request (utils/messengerMarketing.js)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: true,
    handoff: true,
    end: true,
  },
  INSTAGRAM: {
    text: true,
    interactive: false,
    image: true,
    video: true,
    audio: true,
    file: false,       // Instagram DM does not support file docs
    buttons: false,    // Standalone buttons not supported outside card
    quickReplies: 13,  // Instagram Quick Replies (max 13)
    listMenu: false,
    card: true,        // Generic Template Card
    carousel: 10,      // Generic Template Carousel (max 10 cards)
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: false,
    handoff: true,
    end: true,
  },
  TELEGRAM: {
    text: true,
    interactive: false,
    image: true,
    video: true,
    audio: true,
    file: true,
    buttons: true,     // Inline Keyboard
    quickReplies: true,// Reply Keyboard
    listMenu: false,
    card: true,
    carousel: false,
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    telegramPoll: true, // native Telegram poll (utils/telegramPolls.js)
    telegramChecklist: true, // checklist (interactive in Telegram Business chats)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: true,
    handoff: true,
    end: true,
  },
  TIKTOK: {
    text: true,
    interactive: false,
    image: true,
    video: true,
    audio: false,
    file: false,
    buttons: false,
    // TikTok's real Business Messaging Send API only has text/image/share-post
    // message types — verified against TikTok's own API reference and a
    // third-party integrator's docs (Infobip), neither lists any button or
    // quick-reply send capability. "Suggestions"/topic buttons are a Business
    // Suite UI feature configured in TikTok's own dashboard, not something a
    // bot can send programmatically. Offering a Quick Replies node here (this
    // used to say `3`) built bot replies whose options silently never showed
    // up to the TikTok user — same failure pattern as the earlier Messenger
    // card/carousel bug, just for a capability that doesn't exist at all
    // rather than one that was wired wrong.
    quickReplies: false,
    listMenu: false,
    card: false,
    carousel: false,
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: false,
    handoff: true,
    end: true,
  },
  WEBCHAT: {
    text: true,
    interactive: false,
    image: true,
    video: true,
    audio: true,
    file: true,
    buttons: true,
    quickReplies: true,
    listMenu: true,
    card: true,
    carousel: true,
    collectInput: true,
    // Channel-agnostic by construction: a question is just a message plus waiting
    // for the next reply, which every channel supports the same way. Omitting these
    // made isNodeSupportedOnPlatform() return false (it treats an absent rule as
    // unsupported), which silently kept them out of every palette.
    runUserInputFlow: true,
    question: true,
    finalAnswer: true,
    // Sequence-related nodes are channel-agnostic for the same reason —
    // "start/stop enrollment" and "wait N minutes" have nothing platform-
    // specific about them; only the Sequence's own message content nodes are
    // capability-checked, the normal way, when authored inside it.
    wait: true,
    startSequenceAction: true,
    stopSequenceAction: true,
    actions: true,
    startAutomation: true,
    messageBlock: true,
    condition: true,
    randomizer: true, // A/B split — channel-agnostic
    delay: true,
    webhook: true,
    httpApi: true,
    crmSync: true, // Send to CRM (chatbot_api/utils/crm.js)
    orderStatus: true, // Order Tracking (utils/orderLookup.js)
    payment: true,
    handoff: true,
    end: true,
  },
};

export function normalizeQuickReply(r) {
  return typeof r === 'string'
    ? { title: r, kind: 'text', action: 'flow', flowId: null, flowName: '' }
    : { title: '', kind: 'text', action: 'flow', flowId: null, flowName: '', ...(r || {}) };
}

export const RANDOMIZER_MAX_BRANCHES = 6;

export const DELAY_EXCLUDED_NODE_TYPES = new Set(['start', 'wait', 'delay', 'whatsappTemplate', 'messengerTemplate']);

/* ── "Message Block" node ──────────────────────────────────────────────
   One card that holds an ordered list of ordinary message elements
   (data.items = [{ id, type, data }]) — text, media, card/carousel, and (last)
   one that waits for a reply. Each element keeps exactly the data shape of the
   standalone node of that type, and the backend expands the block into that
   chain of nodes at load time (utils/flowGraph.js expandMessageBlocks), so every
   element sends through the same per-channel code as a normal node.
   Only an ENDING element may wait for a reply, so it is always last. */
// 'buttons' is the "Text" element: a message with 0-3 optional buttons, each with its own
// connector — buttons on a text/image do not stop the block, later elements still send.
export const BLOCK_CONTENT_TYPES = ['buttons', 'image', 'video', 'audio', 'file', 'card', 'carousel', 'delay'];
export const BLOCK_ENDING_TYPES = ['quickReplies', 'listMenu', 'interactive'];
export const BLOCK_ITEM_LABELS = {
  text: 'Text',
  buttons: 'Text',
  delay: 'Delay',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  file: 'File / Document',
  card: 'Card',
  carousel: 'Carousel',
  quickReplies: 'Quick Replies',
  listMenu: 'List Menu',
  interactive: 'Interactive (Header/Footer)',
};

// A text element with a message and no buttons — the only thing quick replies can attach to.
export function isPlainBlockText(item) {
  return !!item && (item.type === 'buttons' || item.type === 'text')
    && !!(item.data?.message || '').trim() && !(item.data?.buttons || []).length;
}

/* ── "Actions" node: the individual side-effects it can run ────────────
   One Actions node holds an ordered list of these (ManyChat-style), each
   {id, type, ...target}. Names are snapshotted onto the action so the canvas
   card can show them without re-fetching; the engine only reads the ids. */
export const ACTION_TYPES = {
  add_label:       { label: 'Add Label',             group: 'Labels',        icon: Tag,       target: 'label' },
  remove_label:    { label: 'Remove Label',          group: 'Labels',        icon: Tag,       target: 'label' },
  add_sequence:    { label: 'Add to Sequence',       group: 'Sequences',     icon: Layers,    target: 'sequence' },
  remove_sequence: { label: 'Remove from Sequence',  group: 'Sequences',     icon: Layers,    target: 'sequence' },
  set_field:       { label: 'Set Custom Field',      group: 'Custom Fields', icon: Settings2, target: 'field', hasValue: true },
  clear_field:     { label: 'Clear Custom Field',    group: 'Custom Fields', icon: Settings2, target: 'field' },
  // Quick Actions (Bot Manager → Quick Actions, chatbot_api/utils/quickActions.js).
  // `sendReply` (default on) hands the chat to the action's own reply flow afterwards.
  chat_human:      { label: 'Chat with Human',       group: 'Quick Actions', icon: Headset,   target: 'quick', quick: 'chatHuman' },
  chat_robot:      { label: 'Chat with Robot',       group: 'Quick Actions', icon: BotIcon,   target: 'quick', quick: 'chatRobot' },
  unsubscribe:     { label: 'Unsubscribe',           group: 'Quick Actions', icon: BellOff,   target: 'quick', quick: 'unsubscribe' },
  resubscribe:     { label: 'Resubscribe',           group: 'Quick Actions', icon: BellRing,  target: 'quick', quick: 'resubscribe' },
};

function isActionConfigured(a) {
  const t = ACTION_TYPES[a?.type];
  if (!t) return false;
  if (t.target === 'quick') return true;
  if (t.target === 'label') return !!a.labelId;
  if (t.target === 'sequence') return !!a.sequenceId;
  if (t.target === 'field') return !!a.fieldId && (!t.hasValue || String(a.value ?? '').trim() !== '');
  return false;
}

export function isNodeSupportedOnPlatform(nodeType, platform) {
  if (!platform) return true;
  const p = (platform || 'WEBCHAT').toUpperCase();
  const rules = PLATFORM_RULES[p] || PLATFORM_RULES.WEBCHAT;
  if (nodeType === 'start') return true;
  const rule = rules[nodeType];
  return rule !== false && rule !== undefined;
}

// PLATFORM_RULES already carries a numeric item cap for some node types (e.g.
// WHATSAPP.listMenu = 10, FACEBOOK.quickReplies = 13) alongside the plain
// true/false support flags isNodeSupportedOnPlatform() reads — this is the
// first place anything actually reads the number itself, so the builder UI
// can enforce it instead of only hinting at it. Returns null when the
// platform has no numeric cap for that node type (either unsupported, or
// supported without a hard limit).
// Sequences must stay a single linear chain (no branching, no waiting for a
// reply — see the Sequence Messages plan). Mirrors flowGraph.js's
// findFirstBranchingNodeId on the backend (frontend/backend can't share a
// module in this codebase) — returns the first node with more than one
// outgoing edge, or null if the graph is already linear.
export function findFirstBranchingNodeId(nodes, edges) {
  const outgoingCount = new Map();
  for (const edge of edges) {
    outgoingCount.set(edge.source, (outgoingCount.get(edge.source) || 0) + 1);
  }
  for (const node of nodes) {
    if ((outgoingCount.get(node.id) || 0) > 1) return node.id;
  }
  return null;
}

export function getNodeItemCap(nodeType, platform) {
  const p = (platform || 'WEBCHAT').toUpperCase();
  const rules = PLATFORM_RULES[p] || PLATFORM_RULES.WEBCHAT;
  const rule = rules[nodeType];
  return typeof rule === 'number' ? rule : null;
}

// A list item used to be a plain string. It's now an object carrying the same
// action shape a button has (plus `description`, which WhatsApp rows support
// natively) — this coerces either shape into the current one, defaulting a
// bare string (or an object with no `.action` at all) to 'flow' so an old
// item, wired only by its canvas edge, keeps behaving exactly as before.
function normalizeListItem(item) {
  if (typeof item === 'string') return { title: item, action: 'flow' };
  return { action: 'flow', ...item };
}

// Upgrades a listMenu node's data to the current `lists: [{title, buttonText,
// sections: [{title, items}]}]` shape — `sections` is WhatsApp's own native
// grouping (up to 10 sections, 10 rows total, all within ONE message), which
// is a different axis from `lists` itself (each *list* is a separate
// sequential MESSAGE, used to go past that 10-row cap). A list saved before
// section support only has a flat `items` array — that becomes one untitled
// section here, and a flat top-level `items` (pre-multi-list data) becomes a
// single list with one section — so old data keeps working with zero
// migration. flowEngine.js keeps its own copy of this (frontend/backend can't
// share a module in this codebase), hand-kept in sync — see the note there.
export function normalizeListMenuData(data) {
  let lists;
  if (Array.isArray(data?.lists) && data.lists.length > 0) {
    lists = data.lists;
  } else if (Array.isArray(data?.items)) {
    lists = [{ title: data.title || 'Menu Options', buttonText: data.buttonText || 'Options', items: data.items }];
  } else {
    lists = [{ title: 'Menu Options', buttonText: 'Options', items: [] }];
  }

  return lists.map((list) => {
    const rawSections = Array.isArray(list.sections) && list.sections.length > 0
      ? list.sections
      : [{ title: '', items: list.items || [] }];
    const sections = rawSections.map((s) => ({ ...s, items: (s.items || []).map(normalizeListItem) }));
    // `items` kept as a flattened convenience view alongside `sections` — the
    // source of truth is `sections`, but a handful of call sites still read
    // the flat list (cap counts, dimension estimates) and this keeps them
    // correct without having to touch every one of them.
    return { ...list, sections, items: sections.flatMap((s) => s.items) };
  });
}

/* ═══════════════════════════════════════════════════════════════════
   HELPER: Component Data Validation
   ═══════════════════════════════════════════════════════════════════ */

/* ── Bot scope, checked in the browser too ─────────────────────────────
   A flow may only use Sequences / User Input Flows / Flows of ITS OWN bot account (the server
   enforces it — utils/botScope.js). The builder's pickers only load this bot's own items, so any
   reference whose id isn't in those lists is foreign: flag the exact element instead of waiting
   for the server to refuse the save. */
const BOT_REF_KEYS = {
  sequenceId: { kind: 'Sequence', nameKey: 'sequenceName' },
  userInputFlowId: { kind: 'User Input Flow', nameKey: 'userInputFlowName' },
  flowId: { kind: 'Flow', nameKey: 'flowName' },
};

export function findForeignRefs(nodes, { sequences, userInputFlows, flows }) {
  const setOf = (list) => (list ? new Set(list.map((x) => Number(x.id))) : null); // null = list not loaded → skip that kind
  const own = { sequenceId: setOf(sequences), userInputFlowId: setOf(userInputFlows), flowId: setOf(flows) };
  const out = [];
  for (const n of nodes || []) {
    const nodeLabel = n?.data?.label || n?.type;
    const walk = (v, itemId, where) => {
      if (Array.isArray(v)) { v.forEach((x) => walk(x, itemId, where)); return; }
      if (!v || typeof v !== 'object') return;
      const here = v.title || v.label || where;
      for (const [k, val] of Object.entries(v)) {
        const ref = BOT_REF_KEYS[k];
        if (ref && val !== null && val !== undefined && /^\d+$/.test(String(val))) {
          if (own[k] && !own[k].has(Number(val))) {
            const name = v[ref.nameKey] ? ` "${v[ref.nameKey]}"` : ` #${val}`;
            const label = [nodeLabel, here && here !== nodeLabel ? `"${here}"` : null].filter(Boolean).join(' → ');
            out.push({ nodeId: n.id, itemId, message: `${label}: ${ref.kind}${name} isn't one of this bot's own — pick this bot's own ${ref.kind} or remove it` });
          }
        } else {
          walk(val, itemId, here);
        }
      }
    };
    if (n?.type === 'messageBlock') {
      for (const item of Array.isArray(n.data?.items) ? n.data.items : []) walk(item?.data, item?.id || null, null);
    } else {
      walk(n?.data, null, null);
    }
  }
  return out;
}


// Message Block: the error text AND the id of the element that has it (so the panel can open it).
export function validateMessageBlock(data, platform = null) {
  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) return { error: 'Add at least one element', itemId: null };
  const endIdx = items.findIndex((i) => BLOCK_ENDING_TYPES.includes(i.type));
  if (endIdx >= 0 && endIdx !== items.length - 1) {
    return { error: 'Quick replies, lists and interactive messages must be the last element', itemId: items[endIdx].id };
  }
  for (let i = 0; i < items.length; i += 1) {
    let itemData = items[i].data || {};
    // Quick replies with no text of their own attach to the plain message right above them.
    if (items[i].type === 'quickReplies' && !(itemData.message || '').trim() && isPlainBlockText(items[i - 1])) {
      itemData = { ...itemData, message: items[i - 1].data.message };
    }
    const err = validateNodeData({ type: items[i].type, data: itemData }, platform);
    if (err) return { error: `${BLOCK_ITEM_LABELS[items[i].type] || 'Element'} ${i + 1}: ${err}`, itemId: items[i].id };
  }
  return { error: null, itemId: null };
}

// Required settings first, then what the channel accepts (utils/flowChannelRules.js).
export function validateNodeData(node, platform = null) {
  const base = validateNodeRequirements(node, platform);
  if (base || !node || node.type === 'messageBlock') return base;
  const data = node.data || {};
  return channelLimitProblem(node.type, data, platform, node.type === 'listMenu' ? { lists: normalizeListMenuData(data) } : {});
}

function validateNodeRequirements(node, platform = null) {
  if (!node) return null;
  const data = node.data || {};

  // A button (or list item, which shares the same action shape) whose "when
  // pressed" action needs a destination but doesn't have one — e.g. left on
  // "Open Website" with no URL typed in — used to save silently and just do
  // nothing when tapped. Surfaced here so it blocks save instead.
  const validateActionTarget = (btn) => {
    if (typeof btn === 'string') return null; // legacy plain item, always 'flow'
    const action = btn?.action || 'flow';
    const label = (btn?.title || 'Untitled').trim() || 'Untitled';
    if (action === 'url' && !(btn.url || '').trim()) {
      return `"${label}" is set to open a website but has no URL — add one or change what it does`;
    }
    if (action === 'phone' && !(btn.phone || '').trim()) {
      return `"${label}" is set to call a number but has no phone number — add one or change what it does`;
    }
    if (action === 'goToFlow' && !btn.flowId) {
      return `"${label}" is set to go to another flow but none is selected — pick one or change what it does`;
    }
    return null;
  };

  // Per-node optional Delay — sanity-checked regardless of node type (except
  // the two types that don't offer it at all — see DELAY_EXCLUDED_NODE_TYPES).
  if (!DELAY_EXCLUDED_NODE_TYPES.has(node.type) && data.delay && typeof data.delay === 'object') {
    const { hours = 0, minutes = 0, seconds = 0 } = data.delay;
    if ([hours, minutes, seconds].some((n) => !Number.isFinite(n) || n < 0)) {
      return 'Delay values must be zero or a positive number';
    }
    if (hours * 3600 + minutes * 60 + seconds > 48 * 3600) {
      return 'Delay cannot be longer than 48 hours';
    }
  }

  switch (node.type) {
    case 'start': {
      // User Input Flows, Sequences, Broadcasts, and Chat Widgets don't use keyword triggers:
      // - UIF is invoked by a bot Flow's "Run User Input Flow" node
      // - Sequence is enrolled via Start Sequence actions
      // - Broadcast is dispatched via the broadcast engine
      // - Chat Widget is launched via the website embed widget
      if (
        data.uifStart ||
        data.sequenceStart ||
        data.broadcastStart ||
        data.quickActionStart ||
        data.chatWidgetStart ||
        data.trigger_type === 'CHAT_WIDGET' ||
        data.trigger_type === 'chat_widget'
      ) return null;
      if (data.triggers && data.triggers.length > 0) {
        for (const trg of data.triggers) {
          if (
            trg.match_type !== 'thumbs_up' &&
            trg.type !== 'first_contact' &&
            trg.type !== 'any' &&
            trg.type !== 'chat_widget' &&
            trg.type !== 'CHAT_WIDGET'
          ) {
            const raw = trg.keywords || (trg.trigger_keyword ? trg.trigger_keyword.split(',') : []);
            const kwList = Array.isArray(raw) ? raw.filter((k) => k && String(k).trim()) : [];
            if (kwList.length === 0) return 'Please set at least one trigger keyword';
          }
        }
        return null;
      }
      if (data.trigger_type === 'keyword' || (!data.trigger_type && !data.chatWidgetStart && !data.broadcastStart && !data.uifStart && !data.sequenceStart && !data.quickActionStart)) {
        if (data.match_type === 'thumbs_up') return null;
        const rawKw = data.keywords || (data.trigger_keyword ? data.trigger_keyword.split(',') : []);
        const kwList = Array.isArray(rawKw) ? rawKw.filter((k) => k && String(k).trim()) : [];
        if (kwList.length === 0) return 'Please set at least one trigger keyword';
      }
      return null;
    }

    case 'text': {
      if (!data.message || !data.message.trim()) {
        return 'Text Message cannot be empty';
      }
      for (const btn of data.buttons || []) {
        const err = validateActionTarget(btn);
        if (err) return err;
      }
      return null;
    }

    case 'interactive': {
      if (!data.message || !data.message.trim()) {
        return 'Message body cannot be empty for Interactive Message';
      }
      if (data.headerType && data.headerType !== 'none' && data.headerType === 'text' && !(data.headerText || '').trim()) {
        return 'Header text is required when Text header is selected';
      }
      if (data.headerType && ['image', 'video', 'document'].includes(data.headerType) && !(data.headerMediaUrl || '').trim()) {
        return 'Header media attachment or URL is required';
      }
      for (const btn of data.buttons || []) {
        const err = validateActionTarget(btn);
        if (err) return err;
      }
      return null;
    }

    case 'image': {
      if (!(data.imageUrl || data.mediaUrl || '').trim()) {
        return 'Image URL or uploaded image is required';
      }
      for (const btn of data.buttons || []) {
        const err = validateActionTarget(btn);
        if (err) return err;
      }
      return null;
    }

    case 'whatsappTemplate':
      return validateMessageTemplate(data);

    case 'messengerTemplate':
      return validateMessengerTemplate(data);

    case 'video':
      if (!(data.mediaUrl || '').trim()) {
        return 'Video URL or uploaded video is required';
      }
      return null;

    case 'audio':
      if (!(data.mediaUrl || '').trim()) {
        return 'Audio URL or uploaded audio is required';
      }
      return null;

    case 'file':
      if (!(data.mediaUrl || data.filename || '').trim()) {
        return 'Document file or filename is required';
      }
      return null;

    case 'buttons': {
      if (!data.message || !data.message.trim()) {
        return 'Text Message cannot be empty';
      }
      for (const btn of data.buttons || []) {
        const err = validateActionTarget(btn);
        if (err) return err;
      }
      return null;
    }

    case 'quickReplies':
      if (!data.message || !data.message.trim()) {
        return 'Quick replies message cannot be empty';
      }
      // A special kind (Ask for Phone Number, Request Contact, ...) has no
      // title of its own — the kind selection alone makes it a valid option.
      if ((data.replies || []).filter((r) => {
        const qr = normalizeQuickReply(r);
        return qr.kind !== 'text' || qr.title.trim();
      }).length === 0) {
        return 'At least one quick reply option is required';
      }
      return null;

    case 'listMenu': {
      const lists = normalizeListMenuData(data);
      if (lists.length === 0) {
        return 'At least one list is required';
      }
      for (const list of lists) {
        if (!list.title || !list.title.trim()) {
          return 'Every list needs a title';
        }
        // WhatsApp's own native caps for a single list MESSAGE — up to 10
        // sections, 10 rows total across all of them combined (not per
        // section) — see normalizeListMenuData's note on `lists` vs
        // `sections`. Add another list (a separate message) for real overflow.
        if (list.sections.length > 10) {
          return `"${list.title}" has more than 10 sections — split the rest into another list instead`;
        }
        const validItems = list.items.filter((it) => (it?.title || '').trim());
        if (validItems.length === 0) {
          return `"${list.title}" needs at least one item`;
        }
        if (validItems.length > 10) {
          return `"${list.title}" has more than 10 items total — add another list instead`;
        }
        for (const section of list.sections) {
          if (section.items.length > 0 && !(section.title || '').trim() && list.sections.length > 1) {
            return `"${list.title}" has an untitled section — give every section a name, or merge it into one`;
          }
          for (const item of section.items) {
            const err = validateActionTarget(item);
            if (err) return err;
          }
        }
      }
      return null;
    }

    case 'card':
      if (!(data.title || '').trim() && !(data.imageUrl || '').trim()) {
        return 'Card requires at least a title or image';
      }
      return null;

    case 'carousel':
      if (!data.cards || data.cards.length === 0) {
        return 'Carousel requires at least one card';
      }
      if (!data.cards.some((c) => (c.title || '').trim() || (c.imageUrl || '').trim())) {
        return 'At least one card needs a title or image';
      }
      return null;

    case 'collectInput':
      if (!data.variable || !data.variable.trim()) {
        return 'Variable name to save input is required';
      }
      return null;

    case 'question':
      // A question is identified solely by its Custom Field now (no separate
      // variable name) — the field's own field_key/name serve both roles.
      if (!data.saveToFieldId || data.saveToFieldId === 'CREATE_NEW') {
        return 'Select or create a Custom Field for this question';
      }
      if (data.answerType === 'choice') {
        const validOptions = (data.options || []).filter((o) => o && o.trim());
        if (validOptions.length < 2) {
          return 'Add at least 2 options for a Multiple Choice question';
        }
        if (validOptions.length > 10) {
          return 'A Multiple Choice question cannot have more than 10 options';
        }
      }
      return null;

    case 'runUserInputFlow':
      if (!data.userInputFlowId) {
        return 'Select or create a User Input Flow to run';
      }
      return null;

    case 'startSequenceAction':
    case 'stopSequenceAction':
      if (!data.sequenceId) {
        return `Select ${node.type === 'stopSequenceAction' ? 'a Sequence to stop' : 'or create a Sequence to start'}`;
      }
      return null;

    case 'messageBlock':
      return validateMessageBlock(data, platform).error;

    case 'actions': {
      const list = Array.isArray(data.actions) ? data.actions : [];
      if (list.length === 0) return 'Add at least one action';
      const bad = list.find((a) => !isActionConfigured(a));
      if (bad) return `Finish setting up "${ACTION_TYPES[bad.type]?.label || 'action'}"`;
      return null;
    }

    case 'startAutomation':
      if (!data.flowId) return 'Choose an automation to start';
      return null;

    case 'wait':
      if (data.preset === 'custom' && !(Number(data.customValue) > 0)) {
        return 'Enter a custom wait duration greater than 0';
      }
      return null;

    case 'finalAnswer':
      return null;

    case 'condition':
      if (data.compareSource === 'customField') {
        if (!data.customFieldId) {
          return 'Select a Custom Field to compare';
        }
      } else if (!data.variable || !data.variable.trim()) {
        return 'Variable to evaluate is required';
      }
      if (data.value === undefined || String(data.value).trim() === '') {
        return 'Comparison value is required';
      }
      return null;

    case 'randomizer': {
      const branches = Array.isArray(data.branches) ? data.branches : [];
      if (branches.length < 2) return 'A randomizer needs at least 2 branches';
      if (branches.length > RANDOMIZER_MAX_BRANCHES) return `A randomizer can have at most ${RANDOMIZER_MAX_BRANCHES} branches`;
      if (branches.some((b) => !Number.isInteger(Number(b.weight)) || Number(b.weight) < 0)) return 'Each branch needs a whole-number percentage';
      const total = branches.reduce((s, b) => s + (Number(b.weight) || 0), 0);
      if (total !== 100) return `The branches must add up to 100% (now ${total}%)`;
      return null;
    }

    case 'delay': {
      // A Delay node's own wait now comes from the same generic "Delay
      // before this step" field every node type has (see DelaySettings) —
      // data.seconds is only read here as a fallback for older saved flows
      // that set it before that field existed.
      const d = data.delay;
      const total = d && typeof d === 'object'
        ? (Number(d.hours) || 0) * 3600 + (Number(d.minutes) || 0) * 60 + (Number(d.seconds) || 0)
        : (Number(data.seconds) || 0);
      if (total <= 0) return 'Set how long this Delay node should wait';
      return null;
    }

    case 'webhook':
      if (!data.url || !data.url.trim()) {
        return 'Webhook URL endpoint is required';
      }
      return null;

    case 'httpApi':
      if (!data.campaignId) {
        return 'Select an HTTP API Campaign';
      }
      return null;

    case 'crmSync':
      if (!data.connectionId) return 'Choose a CRM connection';
      if ((data.extraFields || []).some((f) => String(f.value || '').trim() && !f.target)) return 'Choose the CRM field for every extra value';
      return null;

    case 'marketingOptIn':
      if (!String(data.title || '').trim()) return 'The opt-in request needs a title';
      if (String(data.title).length > 65) return 'The title can be at most 65 characters';
      if (data.imageUrl && !/^(https:\/\/|\/uploads\/)/i.test(data.imageUrl)) return 'The image must be an https:// link';
      return null;

    case 'orderStatus':
      if (data.lookup === 'variable' && !String(data.orderNumberVariable || '').trim()) return 'Choose the variable that holds the order number';
      if (!String(data.message || '').trim()) return 'The order message is empty';
      return null;

    case 'whatsappCtaUrl':
      return ctaUrlProblem(data);

    case 'telegramChecklist': {
      if (!String(data.title || '').trim()) return 'Checklist title is required';
      const tasks = (data.tasks || []).filter((t) => String(t || '').trim());
      if (!tasks.length) return 'Add at least one task';
      if (tasks.length > 30) return 'A checklist can have at most 30 tasks';
      return null;
    }

    case 'telegramPoll': {
      if (!data.question || !data.question.trim()) return 'Poll question is required';
      const opts = (data.options || []).filter((o) => String(o || '').trim());
      if (opts.length < 2) return 'A poll needs at least 2 options';
      if (opts.length > 12) return 'A poll can have at most 12 options';
      return null;
    }

    case 'payment':
      if (!data.productName || !data.productName.trim()) {
        return 'Product or service name is required';
      }
      // Telegram flows use the Stars price; every other channel the amount.
      if (data.starsAmount) {
        const stars = Number(data.starsAmount);
        if (!Number.isInteger(stars) || stars < 1 || stars > 100000) return 'Telegram Stars price must be 1 – 100,000';
      } else if (!data.amount || Number(data.amount) <= 0) {
        return 'Payment amount must be greater than 0 (or set a Telegram Stars price)';
      }
      return null;

    default:
      return null;
  }
}
