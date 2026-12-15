import type { MobileAgentLoopService } from '../../../services/AgentLoopService';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import { getMobileExecutionRuntime } from '../executionRuntime';

it('keeps execution and cancellation available after the screen signal and subscription end', async () => {
  let finish!: (result: { runId: string }) => void;
  const executePreparedMessage = jest.fn((_input: unknown, _signal: AbortSignal, onAccepted: () => void) =>
    new Promise<{ runId: string }>(resolve => {
      finish = resolve;
      onAccepted();
    })
  );
  const cancel = jest.fn(() => Promise.resolve());
  const service = { executePreparedMessage, cancel } as unknown as MobileAgentLoopService;
  let id = 0;
  const options = {
    createId: () => String(++id),
    createRemoteClient: jest.fn(),
    getActiveLocalLoopService: () => service,
    getLocalLoopService: () => Promise.resolve(service),
    localPeerId: 'lifecycle-test-phone',
    storage: { getConversationMeta: () => Promise.resolve({ definitionId: 'definition' }) } as unknown as MobileAgentStorage,
    syncConversation: () => Promise.resolve(),
  };
  const runtime = getMobileExecutionRuntime(options);
  runtime.switchTarget('conversation', { kind: 'local' });
  const listener = jest.fn();
  const unsubscribe = runtime.subscribe('conversation', listener);
  const screen = new AbortController();
  const pending = runtime.execute('conversation', 'hello', undefined, undefined, screen.signal);
  const observed = pending.catch((error: unknown) => error);
  for (let index = 0; index < 30; index++) await Promise.resolve();
  expect(executePreparedMessage).toHaveBeenCalledTimes(1);
  unsubscribe();
  const calls = listener.mock.calls.length;
  screen.abort();
  const reopened = getMobileExecutionRuntime(options);
  expect(reopened).toBe(runtime);
  expect(reopened.getSnapshot('conversation').status).toBe('running');
  expect(cancel).not.toHaveBeenCalled();
  await reopened.cancel('conversation');
  expect(cancel).toHaveBeenCalledWith('conversation');
  finish({ runId: 'run' });
  await observed;
  expect(listener).toHaveBeenCalledTimes(calls);
  await runtime.dispose();
});
