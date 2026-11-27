import { useEffect, useRef, useState } from 'react';
import { conversationAPI, uploadAPI } from '../../services/api';
import { toast } from '../../utils/alerts';

export default function useInboxComposer({
  selectedId, selectedIdRef, user, botPaused, setShowJoinModal,
  windowLocked, waWindowExpired, humanAgentWindow, selectedPlatformUpper, humanAgentOn,
  hasNewerRef, jumpToLatest, setShowCannedPicker, setMessages, setConversations,
  loadConversations, messageInputRef,
}) {
  const [messageText, setMessageText] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sendError, setSendError] = useState('');
  const fileInputRef = useRef(null);

  useEffect(() => {
    const input = messageInputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(Math.max(input.scrollHeight, 40), 160) + 'px';
  }, [messageText, messageInputRef]);

  // Send Message with robust deduplication
  const handleSendMessage = async (e) => {
    e?.preventDefault();
    if (!botPaused) {
      setShowJoinModal(true);
      return;
    }
    if (!messageText.trim() || !selectedId || sending) return;

    // Channel window (see windowLocked): WhatsApp past 24h / Messenger past
    // 7 days = templates only; Messenger / Instagram 24h–7d = Human Agent on first.
    if (windowLocked) {
      setSendError(waWindowExpired
        ? 'Out of 24 hours window, you can only send a message template.'
        : humanAgentWindow
          ? 'Outside the 24-hour window — turn on Human Agent to reply.'
          : selectedPlatformUpper === 'FACEBOOK'
            ? 'Outside the messaging window — send a Utility template instead.'
            : "Instagram's messaging window is closed — wait for this person to write again.");
      setTimeout(() => setSendError(''), 9000);
      return;
    }

    // Replying from an older-history window (search jump): go back to the
    // latest messages first, so the reply lands after them.
    if (hasNewerRef.current) await jumpToLatest();

    const text = messageText.trim();
    const sentConvId = selectedId; // the reply may finish after the agent has opened another chat
    setMessageText('');
    setShowCannedPicker(false);
    setSending(true);

    try {
      const res = await conversationAPI.sendMessage(selectedId, {
        content: text,
        body: text,
        type: 'text',
        direction: 'OUTBOUND',
        senderType: 'AGENT',
        senderName: user?.name || user?.email?.split('@')[0] || 'Admin',
        agentName: user?.name || user?.email?.split('@')[0] || 'Admin',
        ...(humanAgentOn ? { humanAgent: true } : {}),
      });
      const newMsg = res.data.message || res.data;

      // Add to messages only if not already present (and only if this chat is still open)
      if (String(selectedIdRef.current) === String(sentConvId)) setMessages((prev) => {
        const isDuplicate = prev.some((m) => {
          if (m.id && newMsg.id && String(m.id) === String(newMsg.id)) return true;
          if (m._id && newMsg._id && String(m._id) === String(newMsg._id)) return true;
          return false;
        });
        if (isDuplicate) return prev;
        return [...prev, newMsg];
      });

      setConversations((prev) => {
        const idx = prev.findIndex((c) => String(c._id || c.id) === String(selectedId));
        if (idx === -1) return prev;
        const patched = {
          ...prev[idx],
          lastMessageBody: text,
          lastMessageDirection: 'OUTBOUND',
          lastMessageTime: new Date().toISOString(),
          last_message_at: new Date().toISOString(),
        };
        const next = [...prev];
        next.splice(idx, 1);
        next.unshift(patched);
        return next;
      });
      // No full list re-fetch here: the row is patched above, and the server
      // broadcasts any status change over the socket.
    } catch (err) {
      console.error('Failed to send message', err);
      const errMsg = err?.response?.data?.message || 'Failed to send message. Check your WhatsApp connection settings.';
      setSendError(errMsg);
      // The server still records failed sends as a message (red tick) so the conversation
      // shows what was attempted instead of it just vanishing — add it if present.
      const failedMsg = err?.response?.data?.chatMessage;
      if (failedMsg) {
        if (String(selectedIdRef.current) === String(sentConvId)) {
          setMessages((prev) => (prev.some((m) => String(m.id) === String(failedMsg.id)) ? prev : [...prev, failedMsg]));
        }
      } else if (String(selectedIdRef.current) === String(sentConvId)) {
        // No persisted record came back — restore the typed text so nothing is lost
        setMessageText(text);
      }
      // Auto-clear error after 8 seconds
      setTimeout(() => setSendError(''), 8000);
    } finally {
      setSending(false);
    }
  };

  // Handle File / Media Upload
  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file || !selectedId) return;
    if (!botPaused) {
      setShowJoinModal(true);
      return;
    }
    if (hasNewerRef.current) await jumpToLatest();

    // Channel window (see windowLocked): WhatsApp past 24h / Messenger past
    // 7 days = templates only; Messenger / Instagram 24h–7d = Human Agent on first.
    if (windowLocked) {
      setSendError(waWindowExpired
        ? 'Out of 24 hours window, you can only send a message template.'
        : humanAgentWindow
          ? 'Outside the 24-hour window — turn on Human Agent to reply.'
          : selectedPlatformUpper === 'FACEBOOK'
            ? 'Outside the messaging window — send a Utility template instead.'
            : "Instagram's messaging window is closed — wait for this person to write again.");
      setTimeout(() => setSendError(''), 9000);
      return;
    }

    const uploadConvId = selectedId;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);

      const uploadRes = await uploadAPI.uploadFile(formData);
      const { url, type, filename } = uploadRes.data;

      const res = await conversationAPI.sendMessage(selectedId, {
        type: type || 'IMAGE',
        body: filename || file.name,
        mediaUrl: url,
        direction: 'OUTBOUND',
        senderType: 'AGENT',
        senderName: user?.name || user?.email?.split('@')[0] || 'Admin',
        agentName: user?.name || user?.email?.split('@')[0] || 'Admin',
        ...(humanAgentOn ? { humanAgent: true } : {}),
      });

      const newMsg = res.data.message || res.data;
      if (String(selectedIdRef.current) === String(uploadConvId)) setMessages((prev) => {
        const isDuplicate = prev.some((m) => {
          if (m.id && newMsg.id && String(m.id) === String(newMsg.id)) return true;
          if (m._id && newMsg._id && String(m._id) === String(newMsg._id)) return true;
          return false;
        });
        if (isDuplicate) return prev;
        return [...prev, newMsg];
      });

      loadConversations();
    } catch (err) {
      console.error('Failed to upload file', err);
      // If the file reached our server and the platform send failed afterwards, the server
      // still records it as a red-tick message so it's visible in the conversation.
      const failedMsg = err?.response?.data?.chatMessage;
      if (failedMsg) {
        if (String(selectedIdRef.current) === String(uploadConvId)) {
          setMessages((prev) => (prev.some((m) => String(m.id) === String(failedMsg.id)) ? prev : [...prev, failedMsg]));
        }
        setSendError(err?.response?.data?.message || 'Failed to deliver attachment.');
        setTimeout(() => setSendError(''), 8000);
      } else {
        toast.error('Failed to upload attachment.');
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return {
    messageText, setMessageText, sending, uploading, sendError, setSendError,
    fileInputRef, handleSendMessage, handleFileUpload,
  };
}
