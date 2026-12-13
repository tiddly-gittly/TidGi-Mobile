import { Subject } from 'rxjs';

/** Update a mounted Wiki after the durable field write has completed. */
export const wikiConversationBindingChanges = new Subject<{ workspaceId: string; title: string; relatedChats: string }>();
