import type { PromptExecutionInspectorProps } from '@memeloop/react-ui/native';
import { randomUUID } from 'expo-crypto';
import type { AgentDeviceRpcClient, PersonaContributions } from 'memeloop/mobile';
import { PromptPreviewAuditSessionStore } from 'memeloop/mobile';
import { getActiveMobileAgentLoopService, type MobileAgentLoopService } from '../../services/AgentLoopService';
import { createSecureDurableId } from '../../services/SecureIdService';

export interface ConversationPromptAudit extends Pick<PromptExecutionInspectorProps, 'audit' | 'controller'> {
  template?: { definitionId: string } & Pick<PersonaContributions, 'prompts' | 'promptTrees'>;
  release(): void;
}

interface PromptContext {
  conversationId: string;
  client?: AgentDeviceRpcClient;
  getLoopService: () => Promise<MobileAgentLoopService>;
  draft?: string;
}

export function promptComparisonProps(context: PromptContext, source: 'next' | 'latest', locale?: { language: string; resolvedLanguage?: string }) {
  const historical = source === 'latest';
  return {
    locale: locale?.resolvedLanguage ?? locale?.language,
    comparison: {
      current: historical ? 'last-request' : 'next',
      loadOther: (signal: AbortSignal) => openConversationPromptAudit(context, historical ? 'next' : 'latest', signal),
    },
  } as const;
}

/** A visible preview and a comparison each own an independent, executor-bound session. */
export async function openConversationPromptAudit(
  { conversationId, client, getLoopService, draft }: PromptContext,
  source: 'next' | 'latest',
  signal: AbortSignal,
): Promise<ConversationPromptAudit | null> {
  signal.throwIfAborted();
  if (client) {
    const requestId = createSecureDurableId('prompt-request');
    const cancel = () => {
      void client.cancelPromptPreview({ conversationId, requestId }).catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const audit = await client.preparePromptPreviewExecutionModelRequest(
        { conversationId, requestId, ...(source === 'latest' ? { source: 'last-request' as const } : draft === undefined ? {} : { inputText: draft }) },
        { signal },
      );
      return {
        audit,
        controller: {
          getAuditPage: (request, options) => client.getPromptPreviewAuditPage({ ...request, conversationId }, options),
          getAuditDetail: (request, options) => client.getPromptPreviewAuditDetail({ ...request, conversationId }, options),
        },
        release() {
          void client.releasePromptPreviewAuditSession({ conversationId, sessionId: audit.sessionId, expectedRevision: audit.revision }).catch(() => undefined);
        },
      };
    } catch (error) {
      if (source === 'latest' && error instanceof Error && /(?:^|\s)prompt_preview_last_request_unavailable$/u.test(error.message)) return null;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  // Audit tokens cannot contain the ':' separator used by durable event IDs.
  const store = new PromptPreviewAuditSessionStore({ createSessionId: randomUUID, createRevision: randomUUID });
  let audit: ConversationPromptAudit['audit'];
  let template: ConversationPromptAudit['template'];
  if (source === 'latest') {
    // Looking up a capture must never start a runtime or reconfigure a provider.
    const snapshot = getActiveMobileAgentLoopService()?.getLatestModelRequest(conversationId);
    if (!snapshot) return null;
    audit = store.createSession(snapshot);
  } else {
    const service = await getLoopService();
    signal.throwIfAborted();
    const result = await service.preparePromptPreview(conversationId, draft, signal);
    signal.throwIfAborted();
    audit = store.createSession({ request: result.prepared.request, provenance: result.prepared.provenance });
    const { prompts, promptTrees } = result.definition.agentFrameworkConfig ?? {};
    template = { definitionId: result.definitionId, prompts, promptTrees };
  }
  return {
    audit,
    template,
    controller: {
      getAuditPage: request => Promise.resolve(store.getPage(request)),
      getAuditDetail: request => Promise.resolve(store.getDetail(request)),
    },
    release() {
      store.release({ sessionId: audit.sessionId, expectedRevision: audit.revision });
    },
  };
}
