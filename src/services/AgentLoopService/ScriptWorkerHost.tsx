import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { scriptWorkers } from './scriptWorkers';

export const scriptWorkerHostSource = {
  html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; worker-src blob:">
<script>
const workers = new Map();
const send = reply => window.ReactNativeWebView.postMessage(JSON.stringify(reply));
window.receive = ({id, program, message, terminate}) => {
  try {
    if (program) {
      const url = URL.createObjectURL(new Blob([program], {type: 'text/javascript'}));
      let worker;
      try {
        worker = new Worker(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      workers.set(id, worker);
      worker.onmessage = event => send({id, message: event.data});
      // A failed script resource load emits a plain Event, unlike a script exception (ErrorEvent).
      worker.onerror = event => send({id, error: event.message || 'Worker failed to load', startupFailed: !(event instanceof ErrorEvent)});
    } else if (terminate) {
      workers.get(id)?.terminate();
      workers.delete(id);
    } else workers.get(id).postMessage(message);
  } catch (error) { send({id, error: String(error.message || error), startupFailed: !!program}); }
};
</script>`,
};

const styles = StyleSheet.create({ host: { position: 'absolute', width: 1, height: 1, opacity: 0 } });

function WorkerView() {
  const reference = useRef<WebView>(null);
  useEffect(() => scriptWorkers.disconnect, []);
  return (
    <View pointerEvents='none' style={styles.host} importantForAccessibility='no-hide-descendants'>
      <WebView
        ref={reference}
        source={scriptWorkerHostSource}
        originWhitelist={['*']}
        onLoad={() => {
          scriptWorkers.connect(command => reference.current?.injectJavaScript(`window.receive(${JSON.stringify(command)});true;`));
        }}
        onMessage={event => {
          scriptWorkers.receive(event.nativeEvent.data);
        }}
        onError={scriptWorkers.loadFailed}
        onRenderProcessGone={scriptWorkers.disconnect}
        onContentProcessDidTerminate={scriptWorkers.disconnect}
      />
    </View>
  );
}

export function ScriptWorkerHost() {
  const running = useSyncExternalStore(scriptWorkers.subscribe, scriptWorkers.running);
  return running ? <WorkerView /> : null;
}
