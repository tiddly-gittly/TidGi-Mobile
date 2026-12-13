import { useSyncExternalStore } from 'react';
import { createSecureDurableId } from '../../services/SecureIdService';
export interface ParticipantRequest {
  requestId: string;
  conversationId: string;
  text?: string;
  messageId?: string;
}
const pending = new Map<string, ParticipantRequest>();
const listeners = new Set<() => void>();
let revision = 0;
const publish = () => {
  revision += 1;
  for (const listener of listeners) listener();
};
export function requestParticipantAction(input: Omit<ParticipantRequest, 'requestId'>): ParticipantRequest {
  const request = { ...input, requestId: createSecureDurableId('participant') };
  pending.set(input.conversationId, request);
  publish();
  return request;
}
export function consumeParticipantRequest(request: ParticipantRequest): void {
  if (pending.get(request.conversationId)?.requestId !== request.requestId) return;
  pending.delete(request.conversationId);
  publish();
}
export function useParticipantRequest(conversationId: string): ParticipantRequest | undefined {
  useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, () => revision);
  return pending.get(conversationId);
}
