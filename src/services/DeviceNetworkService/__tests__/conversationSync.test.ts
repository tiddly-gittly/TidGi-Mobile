import type { Device, SyncResult } from 'memeloop/device-network';
import { type ConversationSyncService, MobileConversationSync } from '../conversationSync';

const flush = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve();
};
const device = (peerId: string, trusted: boolean, state: Device['reachability']['state'] = 'online') => ({ peerId, trusted, reachability: { state, paths: [] } });
const success = { ok: true, complete: true } as SyncResult;

describe('foreground conversation synchronization', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('syncs every trusted peer without restricting conversations and discovers future chats', async () => {
    const syncWithDevice = jest.fn<ReturnType<ConversationSyncService['syncWithDevice']>, Parameters<ConversationSyncService['syncWithDevice']>>().mockResolvedValue(success);
    const sync = new MobileConversationSync({ listDevices: () => Promise.resolve([device('desktop', true), device('unknown', false)]), syncWithDevice });
    sync.setActive(true);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(1);
    expect(syncWithDevice.mock.calls[0][1]).not.toHaveProperty('conversationIds');
    jest.advanceTimersByTime(15_000);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(2);
    sync.setActive(false);
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(2);
  });

  it('aborts background work and waits for it before resuming', async () => {
    let resolve!: (result: SyncResult) => void;
    const syncWithDevice = jest.fn<ReturnType<ConversationSyncService['syncWithDevice']>, Parameters<ConversationSyncService['syncWithDevice']>>().mockImplementationOnce(() =>
      new Promise<SyncResult>(done => {
        resolve = done;
      })
    ).mockResolvedValue(success);
    const sync = new MobileConversationSync({ listDevices: () => Promise.resolve([device('desktop', true)]), syncWithDevice });
    sync.setActive(true);
    await flush();
    const signal = syncWithDevice.mock.calls[0][1]!.signal as AbortSignal;
    sync.setActive(false);
    sync.setActive(true);
    await flush();
    expect(signal.aborted).toBe(true);
    expect(syncWithDevice).toHaveBeenCalledTimes(1);
    resolve(success);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(2);
    sync.setActive(false);
  });

  it('syncs live connections first, then discovered peers, and picks up reconnects on the next pass', async () => {
    const syncWithDevice = jest.fn<ReturnType<ConversationSyncService['syncWithDevice']>, Parameters<ConversationSyncService['syncWithDevice']>>().mockRejectedValueOnce(
      new Error('offline'),
    ).mockResolvedValue({ ...success, complete: false });
    const devices = [device('saved', true, 'offline'), device('lan', true, 'nearby'), device('dialing', true, 'connecting'), device('desktop', true)];
    const sync = new MobileConversationSync({ listDevices: () => Promise.resolve(devices), syncWithDevice });
    sync.setActive(true);
    await flush();
    expect(syncWithDevice.mock.calls.map(([id]) => id)).toEqual(['desktop', 'lan']);
    devices[0] = device('saved', true);
    syncWithDevice.mockClear();
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(syncWithDevice.mock.calls.map(([id]) => id)).toEqual(['saved', 'desktop', 'lan']);
    sync.setActive(false);
  });
});
