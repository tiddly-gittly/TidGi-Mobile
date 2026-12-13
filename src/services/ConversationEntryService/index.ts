import * as FileSystemLegacy from 'expo-file-system/legacy';
import { useConfigStore } from '../../store/config';
import { type IHtmlWorkspace, type IWikiWorkspace, useWorkspaceStore } from '../../store/workspace';
import { mobileAgentStorage } from '../AgentStorageService';
import { saveLocalHtmlWorkspace } from '../HtmlWorkspaceService';
import { wikiStorageServiceRegistry } from '../WikiStorageService/registry';
import { createHtmlConversationBindingStorage } from './htmlBindings';
import { createMobileConversationBindingPort } from './port';
import { stringifyRelatedChats } from './relatedChats';
import { wikiConversationBindingChanges } from './wikiBindingEvents';

export const mobileConversationBindings = createMobileConversationBindingPort({
  workspaces: () =>
    useWorkspaceStore.getState().workspaces.filter((workspace): workspace is IWikiWorkspace | IHtmlWorkspace =>
      workspace.type === 'wiki' || workspace.type === undefined || workspace.type === 'html'
    ),
  ready: workspace =>
    workspace.type === 'html'
      ? createHtmlConversationBindingStorage({
        key: workspace.htmlFileLocation,
        read: () => FileSystemLegacy.readAsStringAsync(workspace.htmlFileLocation),
        write: html => saveLocalHtmlWorkspace(workspace, html),
      })
      : wikiStorageServiceRegistry.getReady(workspace),
  defaultConversationId: () => useConfigStore.getState().defaultConversationId,
  setDefaultConversationId: defaultConversationId => {
    useConfigStore.getState().set({ defaultConversationId });
  },
  ensureConversation: async conversationId => {
    if (!await mobileAgentStorage.getConversationMeta(conversationId)) throw new Error('conversation_not_found');
  },
  changed: (workspaceId, title, ids) => {
    wikiConversationBindingChanges.next({ workspaceId, title, relatedChats: stringifyRelatedChats(ids) });
  },
});
