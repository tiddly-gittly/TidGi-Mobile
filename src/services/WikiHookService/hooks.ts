import { RefObject, useEffect, useMemo } from 'react';
import { useRegisterProxy } from 'react-native-postmessage-cat';
import { WebView } from 'react-native-webview';
import { IWikiWorkspace } from '../../store/workspace';
import { wikiConversationBindingChanges } from '../ConversationEntryService/wikiBindingEvents';
import { nativeService } from '../NativeService';
import { FileSystemWikiStorageService } from '../WikiStorageService/FileSystemWikiStorageService';
import { WikiHookService } from '.';
import { WikiHookServiceIPCDescriptor } from './descriptor';

export function useWikiHookService(workspace: IWikiWorkspace) {
  const wikiHookService = useMemo(() => new WikiHookService(workspace), [workspace]);
  const [webViewReference, onMessageReference] = useRegisterProxy(wikiHookService, WikiHookServiceIPCDescriptor);
  return [webViewReference, onMessageReference, wikiHookService] as const;
}

export function useSetWebViewReferenceToService(
  servicesOfWorkspace: RefObject<{ wikiHookService: WikiHookService; wikiStorageService: FileSystemWikiStorageService } | undefined>,
  webViewReference: RefObject<WebView | null>,
  registerAsCurrent = true,
) {
  useEffect(() => {
    if (servicesOfWorkspace.current !== undefined) {
      servicesOfWorkspace.current.wikiHookService.setLatestWebViewReference(webViewReference);
      // Embedded conversation previews are not the target of OS share intents.
      if (registerAsCurrent) nativeService.setCurrentWikiServices(servicesOfWorkspace.current.wikiHookService, servicesOfWorkspace.current.wikiStorageService);
      const workspaceId = servicesOfWorkspace.current.wikiStorageService.getWorkspace().id;
      const subscription = wikiConversationBindingChanges.subscribe(change => {
        if (change.workspaceId !== workspaceId || !webViewReference.current) return;
        webViewReference.current.injectJavaScript(`(() => {
          if (typeof $tw === 'undefined' || !$tw.wiki) return;
          const title = ${JSON.stringify(change.title)};
          if ($tw.wiki.getTiddler(title)) $tw.wiki.setText(title, 'memeloop-relatedChats', undefined, ${JSON.stringify(change.relatedChats || undefined)});
        })(); true;`);
      });
      return () => {
        subscription.unsubscribe();
        if (registerAsCurrent) nativeService.clearCurrentWikiServices();
      };
    }
  }, [webViewReference, registerAsCurrent]);
}
