import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { conversationAPI } from '../../services/api';
import { toast } from '../../utils/alerts';

export default function useConversationHistory({
  selectedId, selectedIdRef, onConversationLoaded,
}) {
  const [messages, setMessages] = useState([]);
  const [msgLoading, setMsgLoading] = useState(false);
  // Incremental message history — the server caps the initial load to the
  // most recent 50; older messages load on scroll-up via GET
  // /conversations/:id/messages?before=...
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  // After jumping to a search result the list is a window in the middle of
  // the history: newer messages exist below it (GET …/messages?after=…).
  // While that's true, live messages aren't appended (they'd leave a gap).
  const [hasNewerMessages, setHasNewerMessages] = useState(false);
  const [loadingNewerMessages, setLoadingNewerMessages] = useState(false);
  const [newWhileDetached, setNewWhileDetached] = useState(0);
  const hasNewerRef = useRef(false);
  useEffect(() => { hasNewerRef.current = hasNewerMessages; }, [hasNewerMessages]);
  // Message retention (server deletes messages older than retentionDays).
  const [historyInfo, setHistoryInfo] = useState({ retentionDays: 0, prunedAt: null });
  const [highlightedMsg, setHighlightedMsg] = useState(null); // { id, tokens }
  const messagesEndRef = useRef(null);
  const messagesContainerRef = useRef(null);
  const messagesLoadSeq = useRef(0);

  const loadMessages = useCallback(async (convId) => {
    if (!convId) return;
    const seq = ++messagesLoadSeq.current;
    setMsgLoading(true);
    try {
      const res = await conversationAPI.getOne(convId);
      if (seq !== messagesLoadSeq.current) return; // agent already moved on to another chat
      const data = res.data;
      setMessages(data.messages || []);
      setHasMoreMessages(Boolean(data.hasMoreMessages));
      setHasNewerMessages(false);
      hasNewerRef.current = false;
      setNewWhileDetached(0);
      setHighlightedMsg(null);
      setHistoryInfo({ retentionDays: Number(data.retentionDays) || 0, prunedAt: data.historyPrunedAt || null });
      onConversationLoaded(data, convId);
    } catch (err) {
      console.error('Failed to load conversation details', err);
    } finally {
      if (seq === messagesLoadSeq.current) setMsgLoading(false);
    }
  }, [onConversationLoaded]);

  // Auto-scroll messages to bottom reliably
  const scrollToBottom = useCallback((instant = false) => {
    if (messagesContainerRef.current) {
      messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
    }
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'end' });
    }
  }, []);

  // History paging (GET /conversations/:id/messages cursor pagination).
  // A change to `messages` normally scrolls to the newest message (effect
  // below). Paging and jumping set pendingScrollRef instead, which the layout
  // effect applies before the browser paints — so loading older messages keeps
  // the view exactly where it was (no jump), and a search jump lands centred on
  // the result.
  //   { type: 'prepend', prevHeight, prevTop } · { type: 'target', id } · { type: 'keep' }
  const pendingScrollRef = useRef(null);
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    const container = messagesContainerRef.current;
    if (!pending || !container) return;
    if (pending.type === 'prepend') {
      container.scrollTop = container.scrollHeight - pending.prevHeight + pending.prevTop;
    } else if (pending.type === 'target') {
      container.querySelector(`[data-msg-id="${pending.id}"]`)?.scrollIntoView({ block: 'center' });
    }
  }, [messages]);

  const loadOlderMessages = useCallback(async () => {
    if (loadingOlderMessages || !hasMoreMessages || !selectedIdRef.current || messages.length === 0) return;
    const container = messagesContainerRef.current;
    const oldestId = messages[0]?.id;
    if (!oldestId) return;
    setLoadingOlderMessages(true);
    const pagingConvId = selectedIdRef.current;
    try {
      const res = await conversationAPI.getMessages(pagingConvId, { before: oldestId, limit: 50 });
      if (String(selectedIdRef.current) !== String(pagingConvId)) return; // switched chats while loading
      const older = res.data?.messages || [];
      if (older.length) {
        // Measured right before the insert (not before the request), so
        // scrolling during the request doesn't throw the position off.
        pendingScrollRef.current = { type: 'prepend', prevHeight: container?.scrollHeight || 0, prevTop: container?.scrollTop || 0 };
        setMessages((prev) => [...older, ...prev]);
      }
      setHasMoreMessages(Boolean(res.data?.hasMore));
    } catch (err) {
      console.error('Failed to load older messages', err);
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [loadingOlderMessages, hasMoreMessages, messages, selectedIdRef]);

  const loadNewerMessages = useCallback(async () => {
    if (loadingNewerMessages || !hasNewerMessages || !selectedIdRef.current || messages.length === 0) return;
    const newestId = messages[messages.length - 1]?.id;
    if (!newestId) return;
    setLoadingNewerMessages(true);
    const pagingConvId = selectedIdRef.current;
    try {
      const res = await conversationAPI.getMessages(pagingConvId, { after: newestId, limit: 50 });
      if (String(selectedIdRef.current) !== String(pagingConvId)) return;
      const newer = res.data?.messages || [];
      pendingScrollRef.current = { type: 'keep' };
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => String(m.id)));
        return [...prev, ...newer.filter((m) => !seen.has(String(m.id)))];
      });
      setHasNewerMessages(Boolean(res.data?.hasNewer));
      if (!res.data?.hasNewer) setNewWhileDetached(0);
    } catch (err) {
      console.error('Failed to load newer messages', err);
    } finally {
      setLoadingNewerMessages(false);
    }
  }, [loadingNewerMessages, hasNewerMessages, messages, selectedIdRef]);

  // Back to the live end of the conversation (after a search jump).
  const jumpToLatest = useCallback(async () => {
    if (!selectedIdRef.current) return;
    setHighlightedMsg(null);
    await loadMessages(selectedIdRef.current);
  }, [loadMessages, selectedIdRef]);

  // Open a search result: scroll to it if it's loaded, else load the messages
  // around it (server-side), then highlight it for a few seconds.
  const highlightTimerRef = useRef(null);
  const jumpToMessage = useCallback(async (messageId, tokens = []) => {
    const convId = selectedIdRef.current;
    if (!convId || !messageId) return;
    const flash = () => {
      setHighlightedMsg({ id: String(messageId), tokens });
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedMsg(null), 4000);
    };
    if (messages.some((m) => String(m.id) === String(messageId))) {
      messagesContainerRef.current?.querySelector(`[data-msg-id="${messageId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      flash();
      return;
    }
    try {
      const res = await conversationAPI.getMessages(convId, { around: messageId, limit: 50 });
      if (String(selectedIdRef.current) !== String(convId)) return;
      pendingScrollRef.current = { type: 'target', id: String(messageId) };
      setMessages(res.data?.messages || []);
      setHasMoreMessages(Boolean(res.data?.hasMore));
      setHasNewerMessages(Boolean(res.data?.hasNewer));
      hasNewerRef.current = Boolean(res.data?.hasNewer);
      flash();
    } catch (err) {
      if (err?.response?.data?.code === 'MESSAGE_GONE') {
        toast.info('This message is no longer available', {
          description: historyInfo.retentionDays ? `Messages older than ${historyInfo.retentionDays} days are deleted automatically.` : undefined,
        });
      } else {
        toast.error('Could not open that message. Please try again.');
      }
    }
  }, [messages, historyInfo.retentionDays, selectedIdRef]);
  useEffect(() => () => clearTimeout(highlightTimerRef.current), []);

  const handleMessagesScroll = useCallback((e) => {
    if (e.target.scrollTop < 80) loadOlderMessages();
  }, [loadOlderMessages]);

  useEffect(() => {
    // Paging / jumping positioned the view itself (layout effect above).
    if (pendingScrollRef.current) {
      const pending = pendingScrollRef.current;
      pendingScrollRef.current = null;
      if (pending.type === 'target') {
        // Images above the target may still be loading and push it down.
        const t = setTimeout(() => {
          messagesContainerRef.current?.querySelector(`[data-msg-id="${pending.id}"]`)?.scrollIntoView({ block: 'center' });
        }, 250);
        return () => clearTimeout(t);
      }
      return undefined;
    }
    if (hasNewerRef.current) return undefined; // viewing older history — never yank to the bottom
    if (!msgLoading && messages.length > 0) {
      // Immediate scroll
      scrollToBottom(true);
      // Secondary scrolls to handle async DOM layout & image dimension calculations
      const t1 = setTimeout(() => scrollToBottom(true), 40);
      const t2 = setTimeout(() => scrollToBottom(true), 150);
      const t3 = setTimeout(() => scrollToBottom(true), 350);
      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
        clearTimeout(t3);
      };
    }
  }, [messages, msgLoading, selectedId, scrollToBottom]);

  return {
    messages, setMessages, msgLoading, historyInfo,
    hasMoreMessages, loadingOlderMessages, loadOlderMessages,
    hasNewerMessages, hasNewerRef,
    loadingNewerMessages, loadNewerMessages, newWhileDetached, setNewWhileDetached,
    highlightedMsg, messagesEndRef, messagesContainerRef, handleMessagesScroll,
    loadMessages, jumpToLatest, jumpToMessage,
  };
}
