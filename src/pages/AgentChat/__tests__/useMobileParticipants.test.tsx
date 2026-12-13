import type { AgentSessionController, ConversationMessageListProjection } from 'memeloop/mobile';
import React from 'react';
import { useMobileParticipants } from '../useMobileParticipants';
const mockObserve = new Map<string, Set<() => void>>();
const mockArrivals = new Set<() => void>();
const mockAppend = jest.fn((..._arguments: unknown[]) => Promise.resolve());
const mockSave = jest.fn((..._arguments: unknown[]) => Promise.resolve());
const mockRelease = jest.fn((..._arguments: unknown[]) => Promise.resolve());
let mockUri: string | undefined;
const mockReference = { contentHash: 'sha256:' + 'a'.repeat(64), filename: 'avatar.png', mimeType: 'image/png', size: 1 };
jest.mock('../../../services/AgentStorageService', () => ({
  mobileAgentStorage: {
    getConversationMeta: (id: string) => Promise.resolve({ conversationId: id, title: 'Title ' + id, avatar: mockReference }),
    getVerifiedAttachmentFileUri: () => Promise.resolve(mockUri ? { uri: mockUri, reference: mockReference } : null),
    getMessageById: (_id: string, messageId: string) => Promise.resolve({ messageId, turnId: 'source-turn' }),
    observeConversation: (id: string, listener: () => void) => {
      const set = mockObserve.get(id) ?? new Set();
      set.add(listener);
      mockObserve.set(id, set);
      return () => set.delete(listener);
    },
    observeAttachmentArrival: (listener: () => void) => {
      mockArrivals.add(listener);
      return () => mockArrivals.delete(listener);
    },
    stageAttachmentChunk: (...arguments_: unknown[]) => mockSave(...arguments_),
    commitStagedAttachment: () => Promise.resolve(),
    appendLocalEvent: (...arguments_: unknown[]) => mockAppend(...arguments_),
  },
}));
jest.mock('../../../store/config', () => ({ useConfigStore: (select: (state: { userName: string }) => unknown) => select({ userName: 'Alice' }) }));
jest.mock('../../../utils/RootNavigation', () => ({ navigationReference: { navigate: jest.fn() } }));
jest.mock('../../../services/SecureIdService', () => {
  let id = 0;
  return { createSecureDurableId: () => 'request-' + String(++id) };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { name: string }) => key + (values?.name ? ':' + values.name : '') }) }));
jest.mock('../attachmentAdapter', () => ({
  pickMobileAttachment: () => Promise.resolve({ uri: 'cache://avatar', filename: 'avatar.png', type: 'image/png', size: 1 }),
  prepareMobileSendMessage: () => ({
    attachment: { kind: 'source', filename: 'avatar.png', mimeType: 'image/png', totalBytes: 1, readChunk: () => Promise.resolve(new Uint8Array([1])) },
  }),
  releaseMobilePickedAttachment: (...arguments_: unknown[]) => mockRelease(...arguments_),
}));
const { create, act } = jest.requireActual<
  { create: (element: React.ReactElement) => { update(element: React.ReactElement): void; unmount(): void }; act: (work: () => Promise<void>) => Promise<void> }
>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));
const message = {
  conversationId: 'current',
  messageId: 'inbox',
  role: 'user',
  content: '',
  timestamp: 1,
  turnId: 'turn',
  originNodeId: 'phone',
  originSequence: 1,
  lamportClock: 1,
  metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Sender', messages: [{ messageId: 'original' }] }] } },
} as ConversationMessageListProjection;
let binding: ReturnType<typeof useMobileParticipants>;
const change = jest.fn((..._arguments: unknown[]) => Promise.resolve());
const seek = jest.fn(() => Promise.resolve(undefined));
let view: ReturnType<typeof create>;
function Harness({ id = 'current' }: { id?: string }) {
  binding = useMobileParticipants({
    conversationId: id,
    localPeerId: 'phone',
    messages: [message],
    ready: true,
    revision: 'rev',
    controller: { seekToMessage: seek } as unknown as AgentSessionController,
    onConversationChange: change,
  });
  return null;
}
async function flush(work: () => void | Promise<void>) {
  await act(async () => {
    await work();
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}
beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mockUri = undefined;
  jest.clearAllMocks();
  await flush(() => {
    view = create(<Harness />);
  });
});
afterEach(async () => {
  await flush(() => {
    if (binding.composerDraft) binding.composerDraft.onApplied();
    view.unmount();
  });
});
it('uses real source identity and refreshes when its synchronized attachment arrives', async () => {
  expect(binding.participants.user?.name).toBe('Alice');
  expect(binding.participants.byMessageId?.inbox).toEqual([expect.objectContaining({ id: 'source', name: 'Title source', messageId: 'original', avatarUrl: undefined })]);
  await flush(() => {
    mockUri = 'file://verified/avatar.png';
    for (const listener of mockArrivals) listener();
  });
  expect(binding.participants.byMessageId?.inbox).toEqual([expect.objectContaining({ avatarUrl: mockUri })]);
  await flush(() => {
    view.unmount();
  });
  expect(mockArrivals.size).toBe(0);
  expect(mockObserve.get('source')?.size).toBe(0);
});
it('opens the source conversation and seeks the original durable message after handoff', async () => {
  const source = (binding.participants.byMessageId!.inbox as readonly { id: string; name: string }[])[0];
  await flush(async () => {
    await binding.participants.onOpen!(source, { conversationId: 'current', signal: new AbortController().signal });
  });
  expect(change).toHaveBeenCalledWith('source');
  await flush(() => {
    view.update(<Harness id='source' />);
  });
  expect(seek).toHaveBeenCalledWith('original', 'source-turn', undefined, expect.objectContaining({ expectedRevision: 'rev' }));
});
it('queues generation only as a draft for the source and consumes it on application', async () => {
  await flush(async () => {
    await binding.participants.generateAvatar!({ id: 'source', name: 'Sender' }, { conversationId: 'current', signal: new AbortController().signal });
  });
  expect(mockAppend).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
  await flush(() => {
    view.update(<Harness id='source' />);
  });
  expect(binding.composerDraft?.text).toContain('ParticipantGeneratePrompt:Sender');
  await flush(() => {
    binding.composerDraft!.onApplied();
  });
  expect(binding.composerDraft).toBeUndefined();
});
it('stores the picked raster as an avatar attachment event and releases the picker cache', async () => {
  await flush(async () => {
    await binding.participants.uploadAvatar!({ id: 'source', name: 'Sender' }, { conversationId: 'current', signal: new AbortController().signal });
  });
  expect(mockSave).toHaveBeenCalledWith(
    expect.objectContaining({ contentHash: expect.stringMatching(/^sha256:/u) as string }),
    0,
    new Uint8Array([1]),
    expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }),
  );
  expect(mockAppend).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'metadataPatch', conversationId: 'source', patch: { avatar: expect.objectContaining({ filename: 'avatar.png' }) as { filename: string } } }),
  );
  expect(mockRelease).toHaveBeenCalled();
});

it('shares duplicate visible tool targets with the source cache and releases unused observations', async () => {
  let releaseSource: () => void = () => {};
  let releaseTarget: () => void = () => {};
  let releaseDuplicate: () => void = () => {};
  await flush(() => {
    releaseSource = binding.participants.observeConversation!('source');
    releaseTarget = binding.participants.observeConversation!('target');
    releaseDuplicate = binding.participants.observeConversation!('target');
  });
  expect(mockObserve.get('source')?.size).toBe(1);
  expect(mockObserve.get('target')?.size).toBe(1);
  expect(binding.participants.byConversationId?.target.name).toBe('Title target');
  await flush(() => {
    mockUri = 'file://verified/new.png';
    mockObserve.get('target')?.forEach(listener => {
      listener();
    });
  });
  expect(binding.participants.byConversationId?.target.avatarUrl).toBe('file://verified/new.png');
  await flush(() => {
    releaseSource();
    releaseTarget();
  });
  expect(mockObserve.get('source')?.size).toBe(1);
  expect(mockObserve.get('target')?.size).toBe(1);
  await flush(() => {
    releaseDuplicate();
  });
  expect(mockObserve.get('target')?.size).toBe(0);
});
