import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationAPI } from '../../services/api';
import useConversationHistory from './useConversationHistory';
import useInboxComposer from './useInboxComposer';
import useInboxLiveUpdates from './useInboxLiveUpdates';
import io from 'socket.io-client';

vi.mock('../../services/api', () => ({
  conversationAPI: { getOne: vi.fn(), sendMessage: vi.fn() },
  uploadAPI: {},
}));
vi.mock('socket.io-client', () => ({ default: vi.fn() }));

const ref = (current) => ({ current });

beforeEach(() => vi.resetAllMocks());

describe('Inbox hooks', () => {
  it('ignores a conversation response that arrives after a newer request', async () => {
    let finishFirst;
    conversationAPI.getOne
      .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ data: { messages: [{ id: 2 }], hasMoreMessages: true } });
    const onConversationLoaded = vi.fn();
    const { result } = renderHook(() => useConversationHistory({
      selectedId: 2, selectedIdRef: ref(2), onConversationLoaded,
    }));

    let firstRequest;
    act(() => { firstRequest = result.current.loadMessages(1); });
    await act(async () => { await result.current.loadMessages(2); });
    await act(async () => {
      finishFirst({ data: { messages: [{ id: 1 }] } });
      await firstRequest;
    });

    expect(result.current.messages).toEqual([{ id: 2 }]);
    expect(result.current.hasMoreMessages).toBe(true);
    expect(onConversationLoaded).toHaveBeenCalledTimes(1);
    expect(onConversationLoaded).toHaveBeenCalledWith(expect.any(Object), 2);
  });

  it('returns to the latest history before sending a text reply', async () => {
    const incoming = { id: 10, body: 'Hello' };
    conversationAPI.sendMessage.mockResolvedValue({ data: { message: incoming } });
    const jumpToLatest = vi.fn().mockResolvedValue(undefined);
    const setMessages = vi.fn();
    const options = {
      selectedId: 2, selectedIdRef: ref(2), botPaused: true, user: { name: 'Alex' },
      hasNewerRef: ref(true), jumpToLatest, setShowCannedPicker: vi.fn(),
      setMessages, setConversations: vi.fn(), messageInputRef: ref(null),
    };
    const { result } = renderHook(() => useInboxComposer(options));

    act(() => result.current.setMessageText(' Hello '));
    await act(async () => { await result.current.handleSendMessage(); });

    expect(jumpToLatest).toHaveBeenCalledBefore(conversationAPI.sendMessage);
    expect(conversationAPI.sendMessage).toHaveBeenCalledWith(2, expect.objectContaining({
      content: 'Hello', senderName: 'Alex',
    }));
    const append = setMessages.mock.calls[0][0];
    expect(append([])).toEqual([incoming]);
    const alreadyReceived = [incoming];
    expect(append(alreadyReceived)).toBe(alreadyReceived);
    expect(result.current.messageText).toBe('');
  });

  it('uses the current selection after a reconnect without reopening the socket', () => {
    const reconnect = new Map();
    const disconnect = vi.fn();
    io.mockReturnValue({ on: vi.fn(), io: { on: (event, handler) => reconnect.set(event, handler) }, disconnect });
    const selectedIdRef = ref(1);
    const loadConversationsRef = ref(vi.fn());
    const loadMessages = vi.fn();
    const user = {};
    const { rerender, unmount } = renderHook(() => useInboxLiveUpdates({
      user, selectedIdRef, loadConversationsRef, loadMessages,
    }));

    selectedIdRef.current = 2;
    rerender();
    reconnect.get('reconnect')();

    expect(io).toHaveBeenCalledTimes(1);
    expect(loadConversationsRef.current).toHaveBeenCalledTimes(1);
    expect(loadMessages).toHaveBeenCalledWith(2);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
