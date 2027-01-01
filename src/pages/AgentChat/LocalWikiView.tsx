import { randomUUID } from 'expo-crypto';
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { Portal, Snackbar, Text } from 'react-native-paper';
import { registrations } from 'react-native-postmessage-cat';
import { webViewCallbackKey } from 'react-native-postmessage-cat/utils';
import { WikiHookServiceChannel } from '../../services/WikiHookService/descriptor';
import { useWorkspaceStore } from '../../store/workspace';
import { HtmlWikiViewer } from '../WikiWebView/HtmlWikiViewer';
import { registerLazyWiki, subscribeWikiReady } from '../WikiWebView/localWikiBridge';
import { getWebviewSideReceiver } from '../WikiWebView/useStreamChunksToWebView/webviewSideReceiver';
import { WikiViewer } from '../WikiWebView/WikiViewer';
import type { WikiNavigation } from './ConversationWikiLayout';
import { resolveLocalWiki } from './localWikiRender';

/** Keep this in one stable slot per conversation. Toggle visible, not its key. */
export function LocalWikiView({ workspaceId, visible = true, navigation }: { workspaceId: string; visible?: boolean; navigation?: WikiNavigation }) {
  const { t } = useTranslation();
  const workspace = useWorkspaceStore(state => resolveLocalWiki(state, workspaceId));
  const [started, setStarted] = useState<string>();
  const [dismissed, setDismissed] = useState(false);
  const id = workspace?.id;
  const isHtml = workspace?.type === 'html';
  const receiver = useMemo(() => randomUUID(), [id]);
  // Use the viewer's existing PostMessageCat transport. Only this embedded
  // instance listens to this receiver; never navigate the global share target.
  const preload = useMemo(() => `${getWebviewSideReceiver()}
    ;(() => {
      let lastRequest;
      window[${JSON.stringify(webViewCallbackKey)}].on(${JSON.stringify(receiver)}, event => {
        const {request, title, workspaceId} = event.detail.response;
        const tw = window.$tw;
        if (!tw?.rootWidget || window.meta().workspaceID !== workspaceId || request === lastRequest) return;
        lastRequest = request;
        new tw.Story({wiki: tw.wiki}).navigateTiddler(title);
      });
    })();`, [receiver]);
  useEffect(() => {
    if (!visible || !id || !navigation || isHtml) return;
    const request = randomUUID();
    const navigate = () => {
      const channel = WikiHookServiceChannel.name;
      registrations[channel]?.sendDataToWebView(receiver, channel, { workspaceId: id, title: navigation.title, request });
    };
    const unsubscribe = subscribeWikiReady(id, navigate);
    navigate();
    return unsubscribe;
  }, [id, navigation, receiver, visible, isHtml]);
  useLayoutEffect(() => {
    if (!id) return;
    return registerLazyWiki(id, () => { setStarted(id); });
  }, [id]);
  useLayoutEffect(() => {
    if (visible) setStarted(id);
  }, [id, visible]);

  if (!workspace) {
    const label = t('AgentWiki.ChooseExisting');
    if (visible) return <Text accessibilityRole='alert'>{label}</Text>;
    if (dismissed || workspaceId !== 'default') return null;
    return (
      <Portal>
        <Snackbar visible onDismiss={() => { setDismissed(true); }}>{label}</Snackbar>
      </Portal>
    );
  }
  if (!visible && started !== id) return null;
  return (
    <View
      style={visible ? styles.page : styles.preview}
      pointerEvents={visible ? 'auto' : 'none'}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
    >
      {workspace.type === 'html'
        ? <HtmlWikiViewer key={workspace.id} workspace={workspace} />
        : <WikiViewer embedded key={workspace.id} wikiWorkspace={workspace} webviewSideReceiver={preload} quickLoad={workspace.enableQuickLoad ?? false} />}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  preview: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 },
});
