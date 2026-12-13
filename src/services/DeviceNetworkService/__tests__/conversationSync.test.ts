import type { Device, SyncResult } from 'memeloop/device-network';
import { type ConversationSyncService, MobileConversationSync } from '../conversationSync';

const flush = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve();
};
const device = (peerId: string, trusted: boolean) => ({ peerId, trusted }) as Device;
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

  it('continues past unavailable peers and resumes an incomplete frontier promptly', async () => {
    const syncWithDevice = jest.fn<ReturnType<ConversationSyncService['syncWithDevice']>, Parameters<ConversationSyncService['syncWithDevice']>>().mockRejectedValueOnce(
      new Error('offline'),
    ).mockResolvedValue({ ...success, complete: false });
    const sync = new MobileConversationSync({ listDevices: () => Promise.resolve([device('offline', true), device('desktop', true)]), syncWithDevice });
    sync.setActive(true);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(syncWithDevice).toHaveBeenCalledTimes(4);
    sync.setActive(false);
  });
});
