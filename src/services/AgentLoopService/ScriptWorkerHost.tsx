import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { scriptWorkers } from './scriptWorkers';

const source = {
  html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; worker-src blob:">
<script>
const workers = new Map();
const send = reply => window.ReactNativeWebView.postMessage(JSON.stringify(reply));
window.receive = ({id, program, message, terminate}) => {
  try {
    if (program) {
      const url = URL.createObjectURL(new Blob([program], {type: 'text/javascript'}));
      const worker = new Worker(url);
      URL.revokeObjectURL(url);
      workers.set(id, worker);
      worker.onmessage = event => send({id, message: event.data});
      worker.onerror = event => send({id, error: event.message});
    } else if (terminate) {
      workers.get(id)?.terminate();
      workers.delete(id);
    } else workers.get(id).postMessage(message);
  } catch (error) { send({id, error: error.message}); }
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
        source={source}
        originWhitelist={['*']}
        onLoad={() => {
          scriptWorkers.connect(command => reference.current?.injectJavaScript(`window.receive(${JSON.stringify(command)});true;`));
        }}
        onMessage={event => {
          scriptWorkers.receive(event.nativeEvent.data);
        }}
        onError={scriptWorkers.disconnect}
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
