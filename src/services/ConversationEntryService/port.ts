import type { ConversationBindingPort, ConversationBindingReadOptions, ConversationBindingTarget } from '@memeloop/react-ui/chat/core';
import type { IHtmlWorkspace, IWikiWorkspace } from '../../store/workspace';
import type { RelatedChatAction } from './relatedChats';

export interface ConversationBindingStorage {
  searchTiddlerTitles(query: string): string[];
  getConversationBindings(conversationId: string): Array<{ title: string; isDefault: boolean }>;
  updateRelatedChats(title: string, conversationId: string, action: RelatedChatAction): Promise<string[]>;
}
export interface MobileConversationBindingDependencies {
  workspaces: () => Array<IWikiWorkspace | IHtmlWorkspace>;
  ready: (workspace: IWikiWorkspace | IHtmlWorkspace) => Promise<ConversationBindingStorage>;
  defaultConversationId: () => string | undefined;
  setDefaultConversationId: (conversationId: string | undefined) => void;
  ensureConversation: (conversationId: string) => Promise<void>;
  changed: (workspaceId: string, title: string, ids: readonly string[]) => void;
}

export function createMobileConversationBindingPort(dependencies: MobileConversationBindingDependencies): ConversationBindingPort {
  const ready = async (workspaceId: string, options?: ConversationBindingReadOptions) => {
    options?.signal?.throwIfAborted();
    const workspace = dependencies.workspaces().find(item => item.id === workspaceId);
    if (!workspace) throw new Error('workspace_not_found');
    const storage = await dependencies.ready(workspace);
    options?.signal?.throwIfAborted();
    return storage;
  };
  const change = async (conversationId: string, target: ConversationBindingTarget, action: RelatedChatAction) => {
    if (action !== 'remove') await dependencies.ensureConversation(conversationId);
    const storage = await ready(target.workspaceId);
    const ids = await storage.updateRelatedChats(target.tiddlerTitle, conversationId, action);
    dependencies.changed(target.workspaceId, target.tiddlerTitle, ids);
  };
  return {
    isDeviceDefault(conversationId, options) {
      options?.signal?.throwIfAborted();
      return Promise.resolve(dependencies.defaultConversationId() === conversationId);
    },
    async listBindings(workspaceId, conversationId, options) {
      const storage = await ready(workspaceId, options);
      const workspace = dependencies.workspaces().find(item => item.id === workspaceId);
      if (!workspace) throw new Error('workspace_not_found');
      return storage.getConversationBindings(conversationId).map(binding => ({
        workspaceId,
        workspaceName: workspace.name,
        tiddlerTitle: binding.title,
        isDefault: binding.isDefault,
      }));
    },
    listWorkspaces(options) {
      options?.signal?.throwIfAborted();
      return Promise.resolve(dependencies.workspaces().map(workspace => ({ workspaceId: workspace.id, workspaceName: workspace.name })));
    },
    async searchTiddlers(workspaceId, query, options) {
      return (await ready(workspaceId, options)).searchTiddlerTitles(query);
    },
    async setDeviceDefault(conversationId, enabled) {
      if (enabled) {
        await dependencies.ensureConversation(conversationId);
        dependencies.setDefaultConversationId(conversationId);
      } else if (dependencies.defaultConversationId() === conversationId) {
        dependencies.setDefaultConversationId(undefined);
      }
    },
    addBinding: (conversationId, target) => change(conversationId, target, 'add'),
    setTiddlerDefault: (conversationId, target) => change(conversationId, target, 'first'),
    removeBinding: (conversationId, target) => change(conversationId, target, 'remove'),
  };
}
