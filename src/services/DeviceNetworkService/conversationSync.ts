import type { Device, DeviceSyncOptions, SyncResult } from 'memeloop/device-network';

export interface ConversationSyncService {
  listDevices(): Promise<Pick<Device, 'peerId' | 'trusted' | 'reachability'>[]>;
  syncWithDevice(peerId: string, options?: DeviceSyncOptions): Promise<SyncResult>;
}

/** Discover all durable conversations while the application is in the foreground.
 * Each pass is sequential and cancellable; durable frontiers resume large syncs. */
export class MobileConversationSync {
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;

  constructor(private readonly service: ConversationSyncService) {}

  public setActive(active: boolean): void {
    if (!active) {
      this.controller?.abort();
      this.controller = undefined;
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    const previous = this.running;
    this.running = (async () => {
      await previous;
      if (!controller.signal.aborted) await this.refresh(controller);
    })();
  }

  private async refresh(controller: AbortController): Promise<void> {
    let incomplete = false;
    try {
      const devices = (await this.service.listDevices()).filter(device => device.trusted);
      // Reuse live connections before dialing discovered routes. The network
      // service handles reconnecting saved peers independently of chat sync.
      const online = devices.filter(device => device.reachability.state === 'online');
      const nearby = devices.filter(device => device.reachability.state === 'nearby');
      for (const device of [...online, ...nearby]) {
        if (controller.signal.aborted) return;
        try {
          // Omit conversationIds: this includes existing and future chats,
          // independently of the conversation currently open on the phone.
          const result = await this.service.syncWithDevice(device.peerId, { signal: controller.signal });
          incomplete ||= !result.complete;
        } catch {
          // An unavailable device must not prevent the remaining trusted peers
          // from syncing. Retry on the next foreground pass.
        }
      }
    } catch {
      // Network startup and directory recovery may still be in flight.
    } finally {
      if (!controller.signal.aborted) {
        this.timer = setTimeout(() => {
          this.running = this.refresh(controller);
        }, incomplete ? 1_000 : 15_000);
      }
    }
  }
}
