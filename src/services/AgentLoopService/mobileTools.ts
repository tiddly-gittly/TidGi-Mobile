import { conversationIdentityTool, type IToolRegistry, type ToolInvocationContext } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../AgentStorageService';

const { toolId, displayName, description, parameters: identitySchema } = conversationIdentityTool;

export function createMobileToolRegistry(storage: MobileAgentStorage, localNodeId: string): IToolRegistry {
  const updateIdentity = async (parameters: unknown, { conversationId, signal }: ToolInvocationContext) => {
    signal?.throwIfAborted();
    const result = await storage.updateConversationIdentityFromTool(conversationId, localNodeId, identitySchema.parse(parameters), signal);
    return { result };
  };
  type Effect = Parameters<IToolRegistry['registerTool']>[3];
  const tools = new Map<string, { implementation: unknown; schema?: unknown; effect?: Effect }>();
  // Bind script access to this implementation, not to a name a later registration could reuse.
  const isIdentity = (id: string) => id === toolId && tools.get(id)?.implementation === updateIdentity;
  const registry: IToolRegistry = {
    registerTool(id, implementation, schema, effect) {
      tools.set(id, { implementation, schema, effect });
    },
    getTool: id => tools.get(id)?.implementation,
    listTools: () => [...tools.keys()],
    getToolParameterSchema: id => tools.get(id)?.schema,
    getToolMetadata: id => isIdentity(id) ? { displayName, description } : undefined,
    getToolEffect: id => tools.get(id)?.effect,
    canCallFromScript: isIdentity,
  };
  registry.registerTool(toolId, updateIdentity, identitySchema, 'update');
  return registry;
}
