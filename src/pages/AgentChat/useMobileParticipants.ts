import { readMessageConversationSources, useConversationParticipantTargets } from '@memeloop/react-ui/chat/core';
import type { MemeLoopParticipant, MemeLoopParticipants } from '@memeloop/react-ui/native';
import type { AgentSessionController, ConversationMessageListProjection } from 'memeloop/mobile';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { useConfigStore } from '../../store/config';
import { navigationReference } from '../../utils/RootNavigation';
import { pickMobileAttachment, prepareMobileSendMessage, releaseMobilePickedAttachment } from './attachmentAdapter';
import { readParticipantAvatar, storeParticipantAvatar } from './participantAvatar';
import { consumeParticipantRequest, requestParticipantAction, useParticipantRequest } from './participantRequests';

export function mobileMessageSources(message: ConversationMessageListProjection): MemeLoopParticipant[] {
  return [...readMessageConversationSources(message)];
}
export function useMobileParticipants(
  input: {
    conversationId: string;
    name?: string;
    messages: readonly ConversationMessageListProjection[];
    localPeerId: string;
    controller: AgentSessionController;
    revision?: string;
    ready: boolean;
    onConversationChange: (id: string) => Promise<void>;
  },
) {
  const { t } = useTranslation();
  const userName = useConfigStore(state => state.userName);
  const [identities, setIdentities] = useState<Record<string, MemeLoopParticipant>>({});
  const [error, setError] = useState<Error>();
  const { targets, observeConversation } = useConversationParticipantTargets();
  const observations = useRef(new Map<string, { release: () => void; controller: AbortController; refresh: () => void }>());
  const sourceKey = JSON.stringify(
    [...new Set([input.conversationId, ...targets, ...input.messages.flatMap(message => mobileMessageSources(message).map(source => source.id))])].slice(0, 65),
  );
  useEffect(() => {
    const ids = JSON.parse(sourceKey) as string[];
    const wanted = new Set(ids);
    for (const [id, observation] of observations.current) {
      if (!wanted.has(id)) {
        observation.controller.abort();
        observation.release();
        observations.current.delete(id);
      }
    }
    setIdentities(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => wanted.has(id))));
    for (const id of ids) {
      if (observations.current.has(id)) continue;
      const controller = new AbortController();
      let generation = 0;
      const refresh = async () => {
        const currentGeneration = ++generation;
        try {
          const metadata = await mobileAgentStorage.getConversationMeta(id);
          if (!metadata || controller.signal.aborted || generation !== currentGeneration) return;
          const avatarUrl = await readParticipantAvatar(mobileAgentStorage, metadata, controller.signal);
          if (observations.current.get(id)?.controller === controller && generation === currentGeneration) {
            setIdentities(previous => ({ ...previous, [id]: { id, conversationId: id, name: metadata.shortName || metadata.title || id, avatarUrl } }));
          }
        } catch (failure) {
          if (!controller.signal.aborted) setError(failure instanceof Error ? failure : new Error(String(failure)));
        }
      };
      const observation = {
        controller,
        refresh: () => {
          void refresh();
        },
        release: () => {},
      };
      observations.current.set(id, observation);
      observation.release = mobileAgentStorage.observeConversation(id, observation.refresh);
      observation.refresh();
    }
  }, [sourceKey]);
  useEffect(() => {
    const releaseArrival = mobileAgentStorage.observeAttachmentArrival(() => {
      for (const observation of observations.current.values()) observation.refresh();
    });
    return () => {
      releaseArrival();
      for (const observation of observations.current.values()) {
        observation.controller.abort();
        observation.release();
      }
      observations.current.clear();
    };
  }, []);
  const request = useParticipantRequest(input.conversationId);
  useEffect(() => {
    const revision = input.revision;
    if (!request?.messageId || !input.ready || !revision) return;
    const controller = new AbortController();
    void (async () => {
      const message = await mobileAgentStorage.getMessageById(request.conversationId, request.messageId!, { signal: controller.signal });
      if (!message) throw new Error('mobile_source_message_not_found');
      const result = await input.controller.seekToMessage(message.messageId, message.turnId, undefined, { signal: controller.signal, expectedRevision: revision });
      if (result?.reset) {
        const retried = await input.controller.seekToMessage(message.messageId, message.turnId, undefined, { signal: controller.signal, expectedRevision: result.revision });
        if (retried?.reset) throw new Error('mobile_source_message_revision_changed');
      }
      controller.signal.throwIfAborted();
      consumeParticipantRequest(request);
    })().catch((failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure : new Error(String(failure)));
        consumeParticipantRequest(request);
      }
    });
    return () => {
      controller.abort();
    };
  }, [request, input.ready, input.controller, input.revision]);
  const composerDraft = useMemo(() =>
    request?.text
      ? {
        ...request,
        text: request.text,
        onApplied: () => {
          consumeParticipantRequest(request);
        },
      }
      : undefined, [request]);
  const participants = useMemo((): MemeLoopParticipants => ({
    user: { id: 'user:' + input.conversationId, conversationId: input.conversationId, name: userName || t('AgentChat.User'), editableAvatar: false },
    agent: identities[input.conversationId] ?? { id: input.conversationId, conversationId: input.conversationId, name: input.name || t('AgentChat.Agent') },
    byConversationId: identities,
    observeConversation,
    byMessageId: Object.fromEntries(input.messages.flatMap(message => {
      const sources = mobileMessageSources(message);
      return sources.length ? [[message.messageId, sources.map(source => ({ ...source, ...identities[source.id], messageId: source.messageId }))]] : [];
    })),
    labels: {
      openProfile: name => t('AgentChat.ParticipantOpen', { name }),
      avatarActions: name => t('AgentChat.ParticipantActions', { name }),
      uploadAvatar: t('AgentChat.ParticipantUpload'),
      generateAvatar: t('AgentChat.ParticipantGenerate'),
    },
    onOpen: async participant => {
      if (participant.id.startsWith('user:')) {
        navigationReference.navigate('Config', { focusItem: 'userName' });
        return;
      }
      const target = participant.conversationId ?? participant.id;
      const queued = participant.messageId ? requestParticipantAction({ conversationId: target, messageId: participant.messageId }) : undefined;
      try {
        if (target !== input.conversationId) await input.onConversationChange(target);
      } catch (failure) {
        if (queued) consumeParticipantRequest(queued);
        throw failure;
      }
    },
    uploadAvatar: async (participant, context) => {
      const file = await pickMobileAttachment(context);
      if (!file) return;
      try {
        const prepared = prepareMobileSendMessage({ text: '', file }, context);
        if (!prepared.attachment) throw new Error('mobile_avatar_missing');
        await storeParticipantAvatar(mobileAgentStorage, participant.conversationId ?? participant.id, input.localPeerId, prepared.attachment, context.signal);
      } finally {
        await releaseMobilePickedAttachment(file);
      }
    },
    generateAvatar: async (participant, context) => {
      context.signal.throwIfAborted();
      const target = participant.conversationId ?? participant.id;
      const queued = requestParticipantAction({ conversationId: target, text: t('AgentChat.ParticipantGeneratePrompt', { name: participant.name }) });
      try {
        if (target !== input.conversationId) await input.onConversationChange(target);
      } catch (failure) {
        consumeParticipantRequest(queued);
        throw failure;
      }
    },
  }), [observeConversation, identities, input.conversationId, input.name, input.messages, input.localPeerId, input.onConversationChange, userName, t]);
  return { participants, composerDraft, participantError: error };
}
