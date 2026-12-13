import { navigationReference } from '../../utils/RootNavigation';
import { conversationIdFromUrl } from './entrySelection';

/** Intercept app conversation links in both filesystem and HTML Wiki views. */
export function openConversationEntryUrl(url: string): boolean {
  const conversationId = conversationIdFromUrl(url);
  if (!conversationId || !navigationReference.isReady()) return false;
  navigationReference.navigate('AgentChat', { conversationId, entryKey: String(Date.now()) });
  return true;
}
