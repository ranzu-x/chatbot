import { useEffect } from 'react';
import io from 'socket.io-client';
import { cannedResponseAPI, contactAPI, conversationAPI, customFieldAPI } from '../../services/api';
import { socketAuth } from '../../utils/socketAuth';

export default function useInboxLiveUpdates({
  user, loadConversationsRef, loadMessages,
  selectedIdRef, selectedContactIdRef, unreadWhileHiddenRef, hasNewerRef,
  sortByRef, viewFilterRef, agentsListRef,
  setSelectedConv, setMessages, setConversations, setNewWhileDetached,
  setConvStatus, setBotPaused, setFollowUpRefreshKey, setContactLabels,
  setCustomFieldDefs, setCannedResponses, refreshContactSequences,
  setCustomFieldValues, setFormResponses,
}) {
  // Socket.io Real-time connection with strict deduplication
  useEffect(() => {
    if (!user) return;

    let socketUrl = import.meta.env.VITE_SOCKET_URL;
    if (!socketUrl) {
      const apiUrl = import.meta.env.VITE_API_URL || '';
      if (apiUrl.startsWith('http')) {
        socketUrl = apiUrl.replace('/api/v1', '');
      } else {
        socketUrl = undefined; // lets socket.io use current origin and Vite proxy
      }
    }

    // The server works out who this is from the login token; it ignores anything the browser claims.
    const socket = io(socketUrl, {
      auth: socketAuth(),
      transports: ['websocket', 'polling'],
    });

    // Anything emitted while the socket was down is gone for good, so after a
    // reconnect (laptop sleep, network blip, server restart) re-fetch the list
    // and the open conversation instead of silently showing stale data.
    socket.io.on('reconnect', () => {
      loadConversationsRef.current();
      if (selectedIdRef.current) loadMessages(selectedIdRef.current);
    });

    socket.on('new_message', (data) => {
      const incoming = data.message;
      const isOpenConv = String(data.conversationId) === String(selectedIdRef.current);
      if (isOpenConv && incoming) {
        if (incoming.direction === 'INBOUND') {
          setSelectedConv((prev) => (prev ? { ...prev, lastInboundAt: incoming.created_at, last_inbound_at: incoming.created_at } : prev));
          // The list badge was zeroed locally but the server's unread count kept
          // growing, so the chat came back as "unread" after a reload. Only mark
          // it read if the agent can actually see it; otherwise wait for focus.
          if (document.hidden) {
            unreadWhileHiddenRef.current = String(data.conversationId);
          } else {
            conversationAPI.markRead(data.conversationId).catch(() => {});
          }
        }
        // Viewing an older window (search jump): don't tack the live message
        // onto it — the "Jump to latest" bar counts it instead.
        if (hasNewerRef.current) {
          setNewWhileDetached((n) => n + 1);
        } else setMessages((prev) => {
          const isDuplicate = prev.some((m) => {
            if (m.id && incoming.id && String(m.id) === String(incoming.id)) return true;
            if (m._id && incoming._id && String(m._id) === String(incoming._id)) return true;
            if (m.external_msg_id && incoming.external_msg_id && m.external_msg_id === incoming.external_msg_id) return true;
            return false;
          });
          if (isDuplicate) return prev;
          return [...prev, incoming];
        });
      }
      // Targeted list-item patch instead of a full re-fetch (this fires on
      // every single inbound/outbound message — the hottest event in the
      // Inbox, so a full loadConversations() here was the main scalability
      // problem the approved performance plan called out). Updates the
      // preview text, bumps unread count if it's not the open conversation,
      // and re-sorts by last_message_at — everything the payload already carries.
      if (!incoming) return;
      setConversations((prev) => {
        const idx = prev.findIndex((c) => String(c._id || c.id) === String(data.conversationId));
        if (idx === -1) return prev; // not in the currently-loaded page(s) — new_conversation handles brand-new ones
        const patched = {
          ...prev[idx],
          lastMessageBody: incoming.body,
          lastMessageDirection: incoming.direction,
          lastMessageTime: incoming.created_at,
          last_message_at: incoming.created_at,
          ...(incoming.direction === 'INBOUND' ? { lastInboundAt: incoming.created_at, last_inbound_at: incoming.created_at } : {}),
          // Waiting clock (same rule as the DB trigger): a customer message starts it, a sent reply stops it.
          awaiting_reply_since: incoming.direction === 'INBOUND'
            ? (prev[idx].awaiting_reply_since || incoming.created_at)
            : (incoming.status === 'FAILED' ? prev[idx].awaiting_reply_since : null),
          unread_count: (isOpenConv && !document.hidden) ? 0 : (Number(prev[idx].unread_count) || 0) + (incoming.direction === 'INBOUND' ? 1 : 0),
        };
        const next = [...prev];
        const inbound = incoming.direction === 'INBOUND';
        const sort = sortByRef.current;
        // Keep the live list consistent with the server's sort order:
        //  - "No reply yet" view: a reply means they don't belong here any more.
        //  - "Waiting for reply": our reply takes them off the list; a new
        //    message from them keeps their place (still waiting since earlier).
        //  - "Last message received": only THEIR messages move a chat up —
        //    our replies / broadcasts update the preview in place.
        //  - "Last communicated": anything moves it to the top.
        if (viewFilterRef.current === 'noreply' && inbound) {
          next.splice(idx, 1);
        } else if (sort === 'waiting') {
          if (inbound) next[idx] = patched; else next.splice(idx, 1);
        } else if (sort === 'activity' || inbound) {
          next.splice(idx, 1);
          next.unshift(patched);
        } else {
          next[idx] = patched;
        }
        return next;
      });
    });

    // A brand-new contact's very first message — the one case new_message's
    // targeted patch above can't handle (nothing to patch yet), so this is
    // the sole remaining full-list refresh, and only fires for genuinely new
    // conversations, not on every message.
    socket.on('new_conversation', () => {
      loadConversationsRef.current();
    });

    // Live tick updates: delivered / read / failed status arriving asynchronously
    // (e.g. WhatsApp status webhooks) get patched onto the already-rendered message.
    // A voice message's transcript (made automatically or by a teammate) — utils/transcribe.js.
    socket.on('message_transcribed', (data) => {
      if (String(data.conversationId) !== String(selectedIdRef.current)) return;
      setMessages((prev) => prev.map((m) => (String(m.id) === String(data.messageId) ? { ...m, transcript: data.transcript } : m)));
    });

    socket.on('message_status_update', (data) => {
      if (String(data.conversationId) !== String(selectedIdRef.current)) return;
      setMessages((prev) =>
        prev.map((m) => {
          if (String(m.id) !== String(data.messageId)) return m;
          return {
            ...m,
            ...(data.deliveredAt ? { delivered_at: data.deliveredAt } : {}),
            ...(data.readAt ? { read_at: data.readAt, is_read: true } : {}),
            ...(data.status ? { status: data.status, failure_stage: data.failureStage, failure_reason: data.failureReason } : {}),
          };
        })
      );
    });

    socket.on('conversation_updated', (data) => {
      // Patch the currently-open conversation in place (assign/status/bot-pause changed by
      // another team member) instead of only refreshing the list — previously this required
      // a refresh to see reflected in the open detail pane.
      if (data && String(data.conversationId) === String(selectedIdRef.current)) {
        const assignedAg = data.assignedToId !== undefined
          ? agentsListRef.current.find((a) =>
              String(a.profileId || a.agent_profile_id || a.id) === String(data.assignedToId) ||
              String(a.userId || a.id) === String(data.assignedToId)
            )
          : null;
        const resolvedName = data.assignedAgentName || assignedAg?.name;
        setSelectedConv((prev) => (prev ? {
          ...prev,
          ...(data.assignedToId !== undefined ? { assigned_to_id: data.assignedToId } : {}),
          ...(resolvedName !== undefined ? { assignedAgentName: resolvedName } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.botPaused !== undefined ? { bot_paused: data.botPaused, botPaused: data.botPaused } : {}),
          ...(data.pauseReason !== undefined ? { pause_reason: data.pauseReason } : {}),
          ...(data.pausedByName !== undefined ? { pausedByName: data.pausedByName } : {}),
          ...(data.unread_count !== undefined ? { unread_count: data.unread_count } : {}),
          ...(data.is_important !== undefined ? { is_important: data.is_important ? 1 : 0 } : {}),
          ...(data.is_archived !== undefined ? { is_archived: data.is_archived ? 1 : 0 } : {}),
        } : prev));
        if (data.status !== undefined) setConvStatus(data.status);
        if (data.botPaused !== undefined) setBotPaused(Boolean(data.botPaused));
      }
      // Targeted list-item patch (assignment / status / pause changes) — no
      // full re-fetch needed, everything the list row displays is in the payload.
      setConversations((prev) => prev.map((c) => {
        if (String(c._id || c.id) !== String(data.conversationId)) return c;
        const assignedAg = data.assignedToId !== undefined
          ? agentsListRef.current.find((a) =>
              String(a.profileId || a.agent_profile_id || a.id) === String(data.assignedToId) ||
              String(a.userId || a.id) === String(data.assignedToId)
            )
          : null;
        const resolvedName = data.assignedAgentName || assignedAg?.name || (data.assignedToId === null ? null : c.assignedAgentName);
        return {
          ...c,
          ...(data.assignedToId !== undefined ? { assigned_to_id: data.assignedToId, assignedAgentName: resolvedName } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.botPaused !== undefined ? { bot_paused: data.botPaused } : {}),
          ...(data.unread_count !== undefined ? { unread_count: data.unread_count } : {}),
          ...(data.is_important !== undefined ? { is_important: data.is_important ? 1 : 0 } : {}),
          ...(data.is_archived !== undefined ? { is_archived: data.is_archived ? 1 : 0 } : {}),
        };
      }));
    });

    // Structured label attached/detached for a single subscriber — patches
    // the sidebar (if open) and every matching conversation-list row in
    // place instead of refreshing the whole list.
    // A follow-up was created / edited / snoozed / finished (by anyone): reload the open panel.
    socket.on('follow_up_updated', (data) => {
      if (data && String(data.contactId) === String(selectedContactIdRef.current)) {
        setFollowUpRefreshKey((k) => k + 1);
      }
    });

    socket.on('contact_labels_updated', (data) => {
      if (String(data.contactId) === String(selectedContactIdRef.current)) {
        setContactLabels(data.labels || []);
      }
      setConversations((prev) => prev.map((c) => (
        String(c.contact_id) === String(data.contactId) ? { ...c, contactLabels: data.labels || [] } : c
      )));
    });

    // Bulk label attach/detach or a label being deleted entirely — unlike
    // new_message this is a rare, explicit bulk action (not a hot per-message
    // path), and the payload doesn't carry a per-contact label list to patch
    // with, so a full list refresh here is the right tradeoff (simple,
    // correct, and infrequent enough that it doesn't matter for scale).
    socket.on('contacts_bulk_labeled', (data) => {
      const affectsOpenConv = Array.isArray(data.contactIds) &&
        data.contactIds.map(String).includes(String(selectedContactIdRef.current));
      if (affectsOpenConv && selectedIdRef.current) {
        // Re-fetch this subscriber's full detail rather than guessing the new label set client-side
        loadMessages(selectedIdRef.current);
      }
      loadConversationsRef.current();
    });

    // Custom field catalog changed (field added/renamed/removed) — refresh definitions
    socket.on('custom_fields_updated', () => {
      customFieldAPI.getAll().then((res) => setCustomFieldDefs(res.data?.fields || [])).catch(() => {});
    });

    // Canned response created/updated/deleted (by this agent or any teammate,
    // any tab/PC) — refresh so it's live everywhere without a manual reload.
    socket.on('canned_response_updated', () => {
      cannedResponseAPI.getAll().then((res) => setCannedResponses(res.data?.cannedResponses || [])).catch(() => {});
    });

    // Clear Chat, run by anyone on this conversation — the backend already
    // emitted this event, it just had no listener here until now.
    socket.on('conversation_history_cleared', (data) => {
      if (String(data.conversationId) === String(selectedIdRef.current)) {
        setMessages([]);
      }
      loadConversationsRef.current();
    });

    // Block / unblock & Spam / unspam — patch the open subscriber panel and every matching
    // conversation-list row so indicators update for everyone without a reload.
    socket.on('contact_updated', (data) => {
      if (data.isBlocked !== undefined) {
        if (String(data.contactId) === String(selectedContactIdRef.current)) {
          setSelectedConv((prev) => (prev ? { ...prev, is_blocked: data.isBlocked ? 1 : 0, contactIsBlocked: Boolean(data.isBlocked) } : prev));
        }
        setConversations((prev) => prev.map((c) => (
          String(c.contact_id) === String(data.contactId) ? { ...c, is_blocked: data.isBlocked ? 1 : 0, contactIsBlocked: Boolean(data.isBlocked) } : c
        )));
      }
      if (data.isSpam !== undefined) {
        if (String(data.contactId) === String(selectedContactIdRef.current)) {
          setSelectedConv((prev) => (prev ? { ...prev, is_spam: data.isSpam ? 1 : 0, contactIsSpam: Boolean(data.isSpam) } : prev));
        }
        setConversations((prev) => prev.map((c) => (
          String(c.contact_id) === String(data.contactId) ? { ...c, is_spam: data.isSpam ? 1 : 0, contactIsSpam: Boolean(data.isSpam) } : c
        )));
      }
    });

    // Sequence enrollment updated (e.g. sequence removed on reply)
    socket.on('contact_sequences_updated', (data) => {
      if (String(data?.contactId) === String(selectedContactIdRef.current)) {
        refreshContactSequences();
      }
    });

    // A subscriber was deleted (by anyone, any tab) — drop their conversations
    // from the list and close the detail pane if it was open. selectedId has
    // no setter of its own — it's derived from selectedConv, so clearing that
    // is enough.
    socket.on('contact_deleted', (data) => {
      if (String(data.contactId) === String(selectedContactIdRef.current)) {
        setSelectedConv(null);
        setMessages([]);
      }
      setConversations((prev) => prev.filter((c) => String(c.contact_id) !== String(data.contactId)));
    });

    socket.on('contacts_bulk_deleted', (data) => {
      const ids = (data.contactIds || []).map(String);
      if (ids.includes(String(selectedContactIdRef.current))) {
        setSelectedConv(null);
        setMessages([]);
      }
      setConversations((prev) => prev.filter((c) => !ids.includes(String(c.contact_id))));
    });

    // A specific subscriber's custom field value changed (by anyone, any tab)
    socket.on('contact_custom_field_updated', (data) => {
      if (String(data.contactId) === String(selectedContactIdRef.current)) {
        setCustomFieldValues((prev) => ({ ...prev, [data.fieldId]: data.value ?? '' }));
      }
    });

    // A subscriber just finished a User Input Flow — pull their submissions again so
    // the panel fills in live, the same way a new message does.
    socket.on('user_input_flow_response_saved', (data) => {
      if (String(data.contactId) === String(selectedContactIdRef.current)) {
        contactAPI.getFormResponses(data.contactId)
          .then((r) => setFormResponses(r.data?.responses || []))
          .catch(() => {});
      }
    });

    return () => socket.disconnect();
  }, [
    user, loadConversationsRef, loadMessages,
    selectedIdRef, selectedContactIdRef, unreadWhileHiddenRef, hasNewerRef,
    sortByRef, viewFilterRef, agentsListRef,
    setSelectedConv, setMessages, setConversations, setNewWhileDetached,
    setConvStatus, setBotPaused, setFollowUpRefreshKey, setContactLabels,
    setCustomFieldDefs, setCannedResponses, refreshContactSequences,
    setCustomFieldValues, setFormResponses,
  ]);
}
