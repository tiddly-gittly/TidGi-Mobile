import { useWikiTextPreview, type WikiTextRenderer } from '@memeloop/react-ui/native';
import { RenderHTMLConfigProvider, RenderHTMLSource, TRenderEngineProvider, useRendererProps } from '@native-html/render';
import type { ConversationMessageListProjection } from 'memeloop/mobile';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useTheme } from 'react-native-paper';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import type { OpenWiki } from './ConversationWikiLayout';
import { localWikiRender, subscribeLocalWikiReady } from './localWikiRender';
import { remoteWikiRequest } from './remoteWikiRequest';

const textProps = { selectable: true };
const tagsStyles = { p: { marginTop: 2, marginBottom: 4 }, pre: { padding: 6 } };
const ChatPaneWidth = createContext(0);

// One HTML engine for all visible bubbles. Only a full Wiki page needs a WebView.
export function WikiTextProvider({ children, renderWiki, onOpen }: {
  children: ReactNode;
  renderWiki?: OpenWiki;
  onOpen: (wiki: OpenWiki) => void;
}) {
  const { colors } = useTheme();
  const [paneWidth, setPaneWidth] = useState(0);
  const baseStyle = useMemo(() => ({ color: colors.onSurface, fontSize: 15 }), [colors.onSurface]);
  const { onPress: externalPress } = useRendererProps('a');
  const active = useRef(renderWiki);
  useLayoutEffect(() => {
    active.current = renderWiki;
    return () => {
      active.current = undefined;
    };
  }, [renderWiki]);
  const renderersProps = useMemo(() => {
    const onPress: typeof externalPress = (event, url, attributes, target) => {
      // The HTML engine may have resolved a fragment against a <base> URL.
      const href = (attributes.href || url).trim();
      if (!href.startsWith('#')) return externalPress?.(event, url, attributes, target);
      if (!renderWiki || active.current !== renderWiki || href.length === 1) return;
      let title: string;
      try {
        title = decodeURIComponent(href.slice(1));
      } catch {
        return; // Never hand a malformed internal link to the OS.
      }
      if (title.trim()) onOpen({ ...renderWiki, navigation: { title } });
    };
    return { a: { onPress } };
  }, [externalPress, onOpen, renderWiki]);
  return (
    <TRenderEngineProvider baseStyle={baseStyle} tagsStyles={tagsStyles}>
      <RenderHTMLConfigProvider defaultTextProps={textProps} renderersProps={renderersProps}>
        <View
          style={{ flex: 1 }}
          onLayout={event => {
            const next = event.nativeEvent.layout.width;
            if (next > 0) setPaneWidth(next);
          }}
        >
          <ChatPaneWidth.Provider value={paneWidth}>{children}</ChatPaneWidth.Provider>
        </View>
      </RenderHTMLConfigProvider>
    </TRenderEngineProvider>
  );
}

function WikiTextBubble({ message, render, streaming }: {
  message: ConversationMessageListProjection;
  streaming: boolean;
  render?: WikiTextRenderer;
}) {
  const { colors } = useTheme();
  // Both gutters are 8dp and body padding is 10dp per side.
  // Measure HTML at its final width even during
  // Yoga's intrinsic-size pass; otherwise long lists leave a blank tail.
  const width = Math.max(0, useContext(ChatPaneWidth) - 2 * (8 + 10));
  // Completed replies are snapshots. Cache by renderer, message and exact
  // source, without invalidating historical replies on Wiki edits.
  const preview = useWikiTextPreview(render, message.content, streaming, 0, undefined, message.messageId);
  const html = preview?.stale ? undefined : preview?.html;
  const source = useMemo(() => ({ html: html ?? '' }), [html]);
  return (
    <View style={html && width > 0 ? { width } : undefined}>
      {html && width > 0
        ? <RenderHTMLSource source={source} contentWidth={width} />
        : <Text selectable style={{ color: colors.onSurface }}>{message.content}</Text>}
    </View>
  );
}

export function useConversationWikiText(conversationId: string, localPeerId: string, executionPeerId: string, recovery: number) {
  const [selection, setSelection] = useState<{ conversationId: string; wiki?: { nodeId: string; workspaceId: string } | null }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setRevision(value => value + 1);
  }, []);
  useEffect(() => mobileAgentStorage.observeConversationDirectory(refresh), [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    void mobileAgentStorage.getConversationMeta(conversationId, { signal: controller.signal }).then(meta => {
      if (!controller.signal.aborted) setSelection({ conversationId, wiki: meta?.wiki });
    }).catch(() => {
      if (!controller.signal.aborted) setSelection(undefined);
    });
    return () => {
      controller.abort();
    };
  }, [conversationId, revision]);
  const ready = selection?.conversationId === conversationId;
  const nodeId = selection?.wiki?.nodeId ?? executionPeerId;
  const workspaceId = selection?.wiki?.workspaceId ?? 'default';
  const renderWiki = useMemo(() => ready ? { peerId: nodeId, workspaceId } : undefined, [ready, nodeId, workspaceId]);
  const previewWikiId = ready && nodeId === localPeerId ? workspaceId : undefined;
  const [boot, setBoot] = useState(0);
  useEffect(() => {
    if (previewWikiId) {
      return subscribeLocalWikiReady(previewWikiId, () => {
        setBoot(value => value + 1);
      });
    }
  }, [previewWikiId]);
  const render = useMemo<WikiTextRenderer | undefined>(() => {
    if (!ready) return;
    if (nodeId === localPeerId) return (text, signal) => localWikiRender(workspaceId, text, signal);
    return async (text, signal) => {
      const response = await remoteWikiRequest(nodeId, { method: 'RENDER', path: '/', workspaceId, body: text }, signal);
      return response.status === 200 ? response.body : undefined;
    };
  }, [ready, nodeId, localPeerId, workspaceId, recovery, boot]);
  const renderAssistantText = useCallback(
    (message: ConversationMessageListProjection, streaming: boolean) => <WikiTextBubble message={message} render={render} streaming={streaming} />,
    [render],
  );
  return { refresh, renderAssistantText, previewWikiId, renderWiki };
}
