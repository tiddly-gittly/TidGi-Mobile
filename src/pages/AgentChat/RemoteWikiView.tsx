import { randomUUID } from 'expo-crypto';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { ActivityIndicator, Button, Text } from 'react-native-paper';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { WikiNavigation } from './ConversationWikiLayout';
import { readWikiMessage, remoteWikiSource, wikiReplyScript } from './remoteWikiBridge';
import { remoteWikiRequest } from './remoteWikiRequest';

interface RemoteWikiViewProps {
  peerId: string;
  workspaceId: string;
  navigation?: WikiNavigation;
}

export function RemoteWikiView(props: RemoteWikiViewProps) {
  const [attempt, setAttempt] = useState(0);
  function retry() {
    setAttempt(value => value + 1);
  }
  return <WikiPage key={JSON.stringify([props.peerId, props.workspaceId, attempt])} {...props} retry={retry} />;
}

function WikiPage({ peerId, workspaceId, navigation, retry }: RemoteWikiViewProps & { retry: () => void }) {
  const { t } = useTranslation();
  const webView = useRef<WebView>(null);
  const pending = useRef(new Map<number, AbortController>());
  const [source, setSource] = useState<ReturnType<typeof remoteWikiSource>>();
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const failed = state === 'failed';
  useEffect(() => {
    if (state !== 'ready' || !navigation) return;
    // The document load event can precede asynchronous TW startup. A newer
    // click supersedes a pending one without reloading the authenticated page.
    webView.current?.injectJavaScript(`(() => {
      clearTimeout(window.__tidgiNavigateTimer);
      const title = ${JSON.stringify(navigation.title)};
      let attempts = 0;
      function navigate() {
        const tw = window.$tw;
        if (!tw?.rootWidget) {
          if (++attempts < 600) window.__tidgiNavigateTimer = setTimeout(navigate, 100);
          return;
        }
        new tw.Story({wiki: tw.wiki}).navigateTiddler(title);
      }
      navigate();
    })(); true;`);
  }, [state, navigation]);
  function fail() {
    setState('failed');
    setSource(undefined);
  }

  useEffect(() => {
    if (failed) return;
    const controller = new AbortController();
    const requests = pending.current;
    void remoteWikiRequest(peerId, { workspaceId, method: 'GET', path: '/' }, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      if (response.status !== 200 || !response.body) throw new Error('wiki_page_unavailable');
      setSource(remoteWikiSource(response.body, randomUUID()));
    }).catch(() => {
      if (!controller.signal.aborted) fail();
    });
    return () => {
      controller.abort();
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, [peerId, workspaceId, failed]);

  useEffect(() => {
    if (state !== 'loading') return;
    const timer = setTimeout(fail, 60_000);
    return () => {
      clearTimeout(timer);
    };
  }, [state]);

  function onMessage({ nativeEvent }: WebViewMessageEvent) {
    // Android WebMessageListener reports a serialized origin (no trailing
    // slash). The legacy Android bridge and iOS report a full document URL.
    if (!source || (nativeEvent.url !== source.baseUrl.slice(0, -1) && !nativeEvent.url.startsWith(source.baseUrl))) return;
    const message = readWikiMessage(nativeEvent.data, workspaceId);
    if (!message) return;
    if ('booted' in message) {
      if (message.booted) setState('ready');
      else fail();
      return;
    }
    const { id } = message;
    const requests = pending.current;
    if ('cancel' in message) {
      requests.get(id)?.abort();
      return;
    }
    if (requests.has(id)) return;
    const controller = new AbortController();
    requests.set(id, controller);
    void remoteWikiRequest(peerId, message.request, controller.signal).catch(() => null).then(response => {
      requests.delete(id);
      if (!controller.signal.aborted) webView.current?.injectJavaScript(wikiReplyScript(id, response));
    });
  }

  if (failed) {
    return (
      <View style={styles.center}>
        <Text accessibilityRole='alert'>{t('AddWorkspace.WikiNotStarted')}</Text>
        <Button onPress={retry}>{t('Import.Retry')}</Button>
      </View>
    );
  }
  return (
    <View style={styles.page}>
      {source && (
        <WebView
          ref={webView}
          source={source}
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={({ url }) => url === source.baseUrl || url.startsWith(`${source.baseUrl}#`)}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          thirdPartyCookiesEnabled={false}
          mixedContentMode='never'
          onMessage={onMessage}
          onError={fail}
          onRenderProcessGone={fail}
          onContentProcessDidTerminate={fail}
        />
      )}
      {state === 'loading' && <ActivityIndicator style={StyleSheet.absoluteFill} />}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
});
