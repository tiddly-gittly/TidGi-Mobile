import { createMessageTextDetailLoader, type MemeLoopMessageDetailLoader } from '@memeloop/react-ui/native';
import { type AgentDeviceRpcClient, type ConversationMessageListProjection as Message, readAgentRpcMessageDetailPage } from 'memeloop/mobile';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from 'react-native-paper';

interface Turn {
  anchor: Message;
  rows: Message[];
  next?: string;
  loading?: boolean;
  failed?: boolean;
}

// Main sync deliberately omits tool events. Keep the opened turn in view
// state only: remote cursors and rows don't belong in the phone's timeline.
export function useRemoteTurnTools(
  messages: readonly Message[],
  localPeerId: string,
  remoteClient: (peerId: string) => AgentDeviceRpcClient,
  localDetail: MemeLoopMessageDetailLoader,
) {
  const { t } = useTranslation();
  const [turn, setTurn] = useState<Turn>();
  const pending = useRef<AbortController | undefined>(undefined);
  const close = useCallback(() => {
    pending.current?.abort();
    setTurn(undefined);
  }, []);
  useEffect(() => () => pending.current?.abort(), []);
  const anchors = useMemo(() => {
    const byTurn = new Map<string, Message>();
    for (const row of messages) {
      if (row.role === 'assistant' && row.originNodeId && row.originNodeId !== localPeerId && row.content) byTurn.set(row.turnId, row);
    }
    for (const row of messages) {
      if (row.role === 'tool' || row.metadata?.toolActivity) byTurn.delete(row.turnId);
    }
    return byTurn;
  }, [localPeerId, messages]);
  const current = turn && anchors.get(turn.anchor.turnId);
  const visible = current && current.conversationId === turn.anchor.conversationId && current.messageId === turn.anchor.messageId ? turn : undefined;
  useEffect(() => {
    if (turn && !visible) close();
  }, [close, turn, visible]);
  const load = useCallback(async (anchor: Message, previous?: Turn) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const start = previous ?? { anchor, rows: [] };
    setTurn({ ...start, loading: true, failed: false });
    try {
      const { originNodeId, conversationId, turnId } = anchor;
      const page = await remoteClient(originNodeId).getTurnDetail({
        conversationId,
        turnId,
        direction: 'forward',
        limit: 50,
        ...(start.next && { cursor: start.next }),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (page.hasMoreAfter && (!page.nextCursor || page.nextCursor === start.next)) throw new Error('invalid_turn_cursor');
      const rows = page.items.filter(row =>
        row.conversationId === conversationId && row.turnId === turnId && row.messageId !== anchor.messageId &&
        (row.role === 'tool' || row.metadata?.toolActivity)
      );
      setTurn({ anchor, rows: [...start.rows, ...rows], next: page.hasMoreAfter ? page.nextCursor : undefined });
    } catch {
      if (!controller.signal.aborted) setTurn({ ...start, failed: true, loading: false });
    }
  }, [remoteClient]);
  const expanded = useMemo(() => {
    if (!visible?.rows.length) return messages;
    const existing = new Set(messages.map(row => row.messageId));
    // Work disclosure treats text before the last tool as intermediate output.
    // Keep the final reply and its disclosure button outside the collapsed group.
    return messages.flatMap(row => row.messageId === visible.anchor.messageId ? [...visible.rows.filter(item => !existing.has(item.messageId)), row] : [row]);
  }, [messages, visible]);
  const detail = useMemo<MemeLoopMessageDetailLoader>(() => {
    if (!visible?.rows.length) return localDetail;
    const remote = createMessageTextDetailLoader((request, options) => readAgentRpcMessageDetailPage(remoteClient(visible.anchor.originNodeId), request, options));
    return (message, request) => visible.rows.some(row => row.messageId === message.messageId) ? remote(message, request) : localDetail(message, request);
  }, [localDetail, remoteClient, visible]);
  const disclosure = useCallback((message: Message) => {
    if (anchors.get(message.turnId)?.messageId !== message.messageId) return null;
    const active = visible?.anchor.messageId === message.messageId ? visible : undefined;
    return (
      <>
        {(!active || active.next || active.failed || active.loading) && (
          <Button
            compact
            loading={active?.loading}
            disabled={active?.loading}
            onPress={() => void load(message, active)}
          >
            {active?.failed ? t('AgentChat.RemoteTools.Retry') : active?.next ? t('AgentChat.RemoteTools.More') : t('AgentChat.RemoteTools.Show')}
          </Button>
        )}
        {active && (
          <Button compact onPress={close}>
            {active.loading || active.failed || active.rows.length ? t('AgentChat.RemoteTools.Hide') : t('AgentChat.RemoteTools.Empty')}
          </Button>
        )}
      </>
    );
  }, [anchors, close, load, t, visible]);
  return { messages: expanded, detail, disclosure };
}
