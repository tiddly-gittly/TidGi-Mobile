import { conversationGetTool, conversationUpdateTool, type IToolRegistry, type ToolInvocationContext } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../AgentStorageService';

export function createMobileToolRegistry(storage: MobileAgentStorage, localNodeId: string): IToolRegistry {
  const get = async (parameters: unknown, { conversationId, signal }: ToolInvocationContext) => {
    conversationGetTool.parameters.parse(parameters);
    const meta = await storage.getConversationMeta(conversationId, { signal });
    if (!meta || (meta.lifecycle?.state ?? 'active') !== 'active') throw new Error('conversation_unavailable');
    const { folder, wiki } = meta;
    return {
      result: {
        conversationId,
        nodeId: localNodeId,
        title: meta.title,
        shortName: meta.shortName,
        executionPeerId: meta.executionPeerId,
        resources: meta.resources ?? [],
        folder: folder?.nodeId === localNodeId ? folder.path : null,
        wiki: wiki?.nodeId === localNodeId ? wiki.workspaceId : null,
        ...(folder && folder.nodeId !== localNodeId && { remoteFolder: folder }),
        ...(wiki && wiki.nodeId !== localNodeId && { remoteWiki: wiki }),
        defaults: { folder: null, wiki: 'default' },
      },
    };
  };
  const update = async (parameters: unknown, { conversationId, signal }: ToolInvocationContext) => {
    signal?.throwIfAborted();
    const { folder, wiki, ...fields } = conversationUpdateTool.parameters.parse(parameters);
    const result = await storage.updateConversationFromTool(conversationId, localNodeId, {
      ...fields,
      ...(folder !== undefined && { folder: folder === null ? null : { nodeId: localNodeId, path: folder } }),
      ...(wiki !== undefined && { wiki: wiki === null || wiki === 'default' ? null : { nodeId: localNodeId, workspaceId: wiki } }),
    }, signal);
    return { result };
  };
  type Effect = Parameters<IToolRegistry['registerTool']>[3];
  const tools = new Map<string, { implementation: unknown; schema?: unknown; effect?: Effect }>();
  // Bind script access to this implementation, not to a name a later registration could reuse.
  const declaration = (id: string) => {
    const implementation = tools.get(id)?.implementation;
    if (id === conversationUpdateTool.toolId && implementation === update) return conversationUpdateTool;
    if (id === conversationGetTool.toolId && implementation === get) return conversationGetTool;
  };
  const registry: IToolRegistry = {
    registerTool(id, implementation, schema, effect) {
      tools.set(id, { implementation, schema, effect });
    },
    getTool: id => tools.get(id)?.implementation,
    listTools: () => [...tools.keys()],
    getToolParameterSchema: id => tools.get(id)?.schema,
    getToolMetadata: id => declaration(id),
    getToolEffect: id => tools.get(id)?.effect,
    canCallFromScript: id => !!declaration(id),
  };
  registry.registerTool(conversationGetTool.toolId, get, conversationGetTool.parameters, 'read');
  registry.registerTool(conversationUpdateTool.toolId, update, conversationUpdateTool.parameters, 'update');
  return registry;
}
