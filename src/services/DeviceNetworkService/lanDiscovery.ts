import { AppState, NativeModules } from 'react-native';
import Zeroconf, { type Service } from 'react-native-zeroconf';

export type LanDiscoveryStatus = 'stopped' | 'scanning' | 'unavailable' | 'denied' | 'error' | 'connection-error';
export interface LanPeer {
  peerId: string;
  displayName: string;
  multiaddrs: string[];
}

function privateIPv4(address: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u.test(address)) return false;
  const [a, b, c, d] = address.split('.').map(Number);
  return [a, b, c, d].every(value => value <= 255) && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254));
}

/** Use resolved SRV/A data only. TXT URLs and advertised hostnames cannot redirect dialing. */
export function parseLanService(service: Partial<Service>): LanPeer | undefined {
  const peerId = service.txt?.peer;
  if (service.txt?.v !== '1' || service.txt.transport !== 'ws' || typeof peerId !== 'string' || !/^[A-Za-z0-9]{32,128}$/u.test(peerId)) return undefined;
  if (!Number.isInteger(service.port) || (service.port ?? 0) < 1 || (service.port ?? 0) > 65535 || !Array.isArray(service.addresses)) return undefined;
  const addresses = [...new Set(service.addresses.filter(address => typeof address === 'string' && privateIPv4(address)))].slice(0, 8);
  if (addresses.length === 0) return undefined;
  const displayName = typeof service.txt.name === 'string'
    ? Array.from(service.txt.name).filter(character => (character.codePointAt(0) ?? 0) >= 32 && character !== '\u007f').join('').slice(0, 80).trim()
    : '';
  return { peerId, displayName: displayName || 'TidGi Desktop', multiaddrs: addresses.map(address => '/ip4/' + address + '/tcp/' + String(service.port) + '/ws/p2p/' + peerId) };
}

/** One foreground-only native NSD/Bonjour browser. Discovery never writes trust. */
export class MobileLanDiscovery {
  private zeroconf?: Zeroconf;
  private generation = 0;
  private appStateSubscription?: { remove(): void };
  private retryTimer?: ReturnType<typeof setInterval>;
  private peers = new Map<string, LanPeer>();
  private failedPeers = new Set<string>();
  private status: LanDiscoveryStatus = 'stopped';
  private listeners = new Set<(status: LanDiscoveryStatus) => void>();

  constructor(private readonly connect: (peer: LanPeer) => Promise<boolean | undefined>, private readonly forget: (peerId: string) => void = () => undefined) {}

  private connectPeer(peer: LanPeer, generation: number): void {
    void this.connect(peer).then(connected => {
      if (generation !== this.generation || connected === false) return;
      this.failedPeers.delete(peer.peerId);
      if (this.failedPeers.size === 0 && this.status === 'connection-error') this.setStatus('scanning');
    }).catch((error: unknown) => {
      if (generation !== this.generation) return;
      this.failedPeers.add(peer.peerId);
      this.setStatus('connection-error');
      console.warn('[DeviceNetworkService] LAN device discovered but connection failed', {
        peerId: peer.peerId,
        multiaddrs: peer.multiaddrs,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  public getStatus(): LanDiscoveryStatus {
    return this.status;
  }
  public observe(listener: (status: LanDiscoveryStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setStatus(status: LanDiscoveryStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener(status);
  }

  public start(): void {
    if (this.appStateSubscription) return;
    this.appStateSubscription = AppState.addEventListener('change', state => {
      if (state === 'active') void this.scan();
      else this.stopScan();
    });
    if (AppState.currentState === 'active') void this.scan();
  }

  public retry(): void {
    if (!this.appStateSubscription) return;
    this.stopScan();
    if (AppState.currentState === 'active') void this.scan();
  }

  private async scan(): Promise<void> {
    if (this.zeroconf) return;
    if (!(NativeModules as Record<string, unknown> | undefined)?.RNZeroconf) {
      this.setStatus('unavailable');
      return;
    }
    const generation = ++this.generation;
    try {
      const zeroconf = new Zeroconf();
      this.zeroconf = zeroconf;
      const permission = await zeroconf.checkLocalNetworkAccess({ type: 'memeloop', protocol: 'tcp', request: true });
      if (generation !== this.generation) return;
      if (permission === 'denied') {
        this.stopScan();
        this.setStatus('denied');
        return;
      }
      zeroconf.on('resolved', service => {
        if (generation !== this.generation) return;
        const peer = parseLanService(service);
        if (!peer || (this.peers.size >= 64 && !this.peers.has(service.name))) return;
        this.peers.set(service.name, peer);
        this.connectPeer(peer, generation);
      });
      zeroconf.on('remove', name => {
        const peer = this.peers.get(name);
        this.peers.delete(name);
        if (peer) this.failedPeers.delete(peer.peerId);
        if (peer && ![...this.peers.values()].some(other => other.peerId === peer.peerId)) this.forget(peer.peerId);
      });
      zeroconf.on('error', () => {
        if (generation === this.generation) this.setStatus('error');
      });
      zeroconf.scan({ type: 'memeloop', protocol: 'tcp', domain: 'local.', implType: 'NSD' });
      this.setStatus('scanning');
      this.retryTimer = setInterval(() => {
        // NSD/Bonjour remove events track DNS-SD record expiry. Retry while
        // the native browser still considers the service present.
        for (const peer of this.peers.values()) this.connectPeer(peer, generation);
      }, 30_000);
    } catch {
      if (generation === this.generation) {
        this.stopScan();
        this.setStatus('error');
      }
    }
  }

  private stopScan(): void {
    this.generation += 1;
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = undefined;
    if (this.zeroconf) {
      try {
        this.zeroconf.stop();
      } catch { /* Native module may already be stopping. */ }
      this.zeroconf.removeDeviceListeners();
      this.zeroconf.removeAllListeners();
      this.zeroconf = undefined;
    }
    for (const peer of this.peers.values()) this.forget(peer.peerId);
    this.peers.clear();
    this.failedPeers.clear();
    this.setStatus('stopped');
  }

  public stop(): void {
    this.appStateSubscription?.remove();
    this.appStateSubscription = undefined;
    this.stopScan();
  }
}
