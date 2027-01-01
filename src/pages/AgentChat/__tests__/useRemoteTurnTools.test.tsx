import type { MemeLoopMessageDetailLoader } from '@memeloop/react-ui/native';
import type { AgentDeviceRpcClient, ConversationMessageListProjection as Message } from 'memeloop/mobile';
import React from 'react';
import { useRemoteTurnTools } from '../useRemoteTurnTools';

jest.mock('react-native-paper', () => ({ Button: 'Button' }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@memeloop/react-ui/native', () => ({ createMessageTextDetailLoader: () => mockRemoteDetail }));
jest.mock('memeloop/mobile', () => ({ readAgentRpcMessageDetailPage: jest.fn() }));

type GetTurn = AgentDeviceRpcClient['getTurnDetail'];
type Page = Awaited<ReturnType<GetTurn>>;
const getTurnDetail = jest.fn<ReturnType<GetTurn>, Parameters<GetTurn>>();
const remoteClient = jest.fn((_peerId: string) => ({ getTurnDetail }) as unknown as AgentDeviceRpcClient);
const localDetail = jest.fn<ReturnType<MemeLoopMessageDetailLoader>, Parameters<MemeLoopMessageDetailLoader>>().mockResolvedValue(null);
const mockRemoteDetail = jest.fn<ReturnType<MemeLoopMessageDetailLoader>, Parameters<MemeLoopMessageDetailLoader>>().mockResolvedValue(null);

const answer: Message = {
  conversationId: 'chat',
  turnId: 'turn',
  messageId: 'answer',
  role: 'assistant',
  content: 'reply',
  timestamp: 20,
  originNodeId: 'server',
  originSequence: 20,
  lamportClock: 20,
};
const call: Message = {
  ...answer,
  messageId: 'call',
  content: '',
  metadata: { toolActivity: [{ kind: 'call', name: 'search', callId: 'id' }] },
};
const result: Message = { ...answer, messageId: 'result', role: 'tool', content: 'tool result' };

function page(items: Message[], nextCursor?: string): Page {
  return { turnId: answer.turnId, items, hasMoreBefore: false, hasMoreAfter: !!nextCursor, nextCursor };
}

interface Renderer {
  root: { findAllByType: (type: string) => Array<{ props: { children: string; onPress: () => void; disabled?: boolean } }> };
  update: (element: React.ReactElement) => void;
  unmount: () => void;
}
const { create, act } = jest.requireActual<{
  create: (element: React.ReactElement) => Renderer;
  act: (callback: () => void | Promise<void>) => Promise<void>;
}>(require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }));

let view: Renderer | undefined;
let tools: ReturnType<typeof useRemoteTurnTools>;
function History({ messages }: { messages: readonly Message[] }) {
  tools = useRemoteTurnTools(messages, 'phone', remoteClient, localDetail);
  return <>{tools.messages.map(row => <React.Fragment key={row.messageId}>{tools.disclosure(row)}</React.Fragment>)}</>;
}

function show(messages: readonly Message[]) {
  return act(() => {
    const history = <History messages={messages} />;
    if (view) view.update(history);
    else view = create(history);
  });
}

function button(label: string) {
  return view?.root.findAllByType('Button').find(item => item.props.children === `AgentChat.RemoteTools.${label}`);
}

function press(label: string) {
  const control = button(label);
  expect(control).toBeDefined();
  expect(control?.props.disabled).not.toBe(true);
  return act(() => {
    control!.props.onPress();
    return Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
  getTurnDetail.mockReset();
});

afterEach(async () => {
  await act(() => { view?.unmount(); });
  view = undefined;
});

it('loads the original peer only on press, pages scoped tool rows before the one reply, then collapses', async () => {
  getTurnDetail.mockResolvedValueOnce(page([call], 'peer-cursor')).mockResolvedValueOnce(page([
    { ...result, messageId: 'wrong-turn', turnId: 'other' },
    { ...result, messageId: 'wrong-chat', conversationId: 'other' },
    { ...answer, messageId: 'plain' },
    result,
    answer,
  ]));
  await show([answer]);
  expect(remoteClient).not.toHaveBeenCalled();
  await press('Show');
  expect(remoteClient).toHaveBeenCalledWith('server');
  expect(getTurnDetail).toHaveBeenCalledTimes(1);
  expect(getTurnDetail.mock.calls[0][0]).toEqual({ conversationId: 'chat', turnId: 'turn', direction: 'forward', limit: 50 });
  expect(tools.messages).toEqual([answer, call]);
  await press('More');
  expect(getTurnDetail.mock.calls[1][0]).toMatchObject({ conversationId: 'chat', turnId: 'turn', cursor: 'peer-cursor' });
  expect(tools.messages).toEqual([answer, call, result]);
  expect(button('More')).toBeUndefined();
  const request = { limit: 50, maxBytes: 256 * 1024, signal: new AbortController().signal } as const;
  await tools.detail(result, request);
  await tools.detail(answer, request);
  expect(mockRemoteDetail).toHaveBeenCalledWith(result, request);
  expect(localDetail).toHaveBeenCalledWith(answer, request);
  await press('Hide');
  expect(tools.messages).toEqual([answer]);
  expect(tools.detail).toBe(localDetail);
  expect(button('Show')).toBeDefined();
});

it('keeps the first page on failure and retries only the failed cursor', async () => {
  getTurnDetail.mockResolvedValueOnce(page([call], 'next')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page([result]));
  await show([answer]);
  await press('Show');
  await press('More');
  expect(tools.messages).toEqual([answer, call]);
  await press('Retry');
  expect(getTurnDetail.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'next', 'next']);
  expect(tools.messages).toEqual([answer, call, result]);
  expect(button('Retry')).toBeUndefined();
});

it('cancels on conversation switch even with reused turn and message IDs and ignores the late reply', async () => {
  const late = Promise.withResolvers<Page>();
  getTurnDetail.mockReturnValueOnce(late.promise);
  await show([answer]);
  await press('Show');
  const signal = getTurnDetail.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  const next = { ...answer, conversationId: 'next-chat', originNodeId: 'other-peer' };
  await show([next]);
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    late.resolve(page([result]));
    await late.promise;
  });
  expect(tools.messages).toEqual([next]);
  expect(button('Show')).toBeDefined();
});

it('offers no duplicate disclosure for local or resident work and reports an empty remote turn', async () => {
  for (const messages of [[{ ...answer, originNodeId: 'phone' }], [call, answer], [result, answer]]) {
    await show(messages);
    expect(button('Show')).toBeUndefined();
  }
  getTurnDetail.mockResolvedValueOnce(page([answer]));
  await show([answer]);
  await press('Show');
  expect(button('Empty')).toBeDefined();
  expect(tools.messages).toEqual([answer]);
});
