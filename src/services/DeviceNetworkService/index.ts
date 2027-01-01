import {
  CloudDeviceAuthorizer,
  createDeviceIdentity,
  createSignedDevicePairingInvite,
  Libp2pDeviceNetworkService,
  parseVerifiedDevicePairingInvite,
  type RawSeedDeviceIdentity,
  signDeviceBinding,
  signDeviceIdentityPayload,
  WIKI_GIT_PROTOCOL,
} from '@memeloop/libp2p/browser';
import { wikiWebRpc } from '@memeloop/tiddlywiki/web';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import {
  AGENT_DEVICE_RPC_METHODS,
  assertAgentDeviceRpcRequest,
  assertDeviceRpcRequest,
  buildDeviceHeartbeatMessage,
  CloudDeviceFetchClient,
  type CloudDeviceRecord,
  cloudRecordToDevice,
  type Device,
  type DeviceCapabilities,
  type DeviceCloudCommitFence,
  type DeviceCloudConnectionSnapshot,
  type DeviceConnectionGrant,
  type DeviceConnectionGrantStringScope,
  type DeviceStreamOptions,
  type DeviceSyncOptions,
  type DeviceTrustStore,
  encodeDevicePairingInvite,
  type LocalDeviceIdentity,
  type LocalPairingRequestOptions,
  LocalTrustDeviceAuthorizer,
  type MemeLoopDuplexStream,
  type MemeLoopProtocol,
  MutableDeviceAuthorizer,
  type PairingSession,
  StandardDeviceCloudConnectionAdapter,
  type SyncResult,
  type TrustedDeviceRecord,
  WORKSPACE_IMPORT_RPC_REGISTRATIONS,
} from 'memeloop/device-network';
import {
  ARTIFACT_STREAM_PROTOCOL,
  createConversationArtifactProvider,
  createPairedScriptDevices,
  isScriptToolsRpcMethod,
  SCRIPT_TOOLS_RPC_REGISTRATIONS,
} from 'memeloop/device-network/portable';

import { readConversationAttachmentChunk, SettingsInbox, settingsOfferMethod } from 'memeloop/mobile';
import { useWorkspaceStore } from '../../store/workspace';
import { mobileAgentStorage } from '../AgentStorageService';
import { buildMobileCapabilities } from './capabilities';
import { type DeviceNetworkCloudConfig, normalizeCloudConfig } from './cloudConfig';
import { createMobileCloudConnectionCoordinator } from './cloudCoordinator';
import { cloudTrustPeerIdsToRemove, locallyPairedRecord } from './cloudTrust';
import { MobileConversationSync } from './conversationSync';
import { mobileProfile, profileMethod } from './deviceProfile';
import { MobileLanDiscovery } from './lanDiscovery';
import { createMobileModelSharing } from './modelSharing';
import { createMobilePairingInvite, parseMobilePairingInvite } from './pairingInvites';
import { canAdvertiseMobilePairingInvite, isMobilePairingRoute, selectMobilePairingMultiaddrs } from './pairingNetworkPolicy';
import { parseStoredIdentity, parseTrustedDeviceStoreEnvelope, type StoredIdentity, type StoredTrustedDeviceStoreEnvelope } from './storage';

const IDENTITY_KEY = 'device_network_identity_v1';
const TRUSTED_DEVICES_KEY = 'device_network_trusted_devices_v2';
const pairingAddressKey = (peerId: string) => `device_network_addresses_${peerId}`;
const RELAY_RENEWAL_WINDOW_MS = 2 * 60_000;

export type DeviceNetworkCloudStatus = DeviceCloudConnectionSnapshot;

/** Retain only transport addresses for the stored paired identity, including legacy unsuffixed records. */
function storedPairingAddresses(peerId: string, serialized: string | null): string[] {
  let addresses: unknown;
  try {
    addresses = serialized === null ? [] : JSON.parse(serialized);
  } catch {
    return [];
  }
  if (!Array.isArray(addresses)) return [];
  return [
    ...new Set(
      addresses.filter((address): address is string => typeof address === 'string' && isMobilePairingRoute(address)).flatMap(address => {
        const target = /\/p2p\/([^/]+)$/u.exec(address)?.[1];
        if (target) return target === peerId ? [address] : [];
        return [address + '/p2p/' + peerId];
      }),
    ),
  ];
}

function stringScope(value: unknown): DeviceConnectionGrantStringScope {
  return typeof value === 'string' && value.length > 0
    ? { mode: 'ids', ids: [value] }
    : { mode: 'none' };
}

/** Validate a persisted raw-seed identity with the shared libp2p signer. */
export async function validateMobileIdentity(identity: RawSeedDeviceIdentity): Promise<boolean> {
  try {
    await signDeviceIdentityPayload({ identity, payload: new Uint8Array(0) });
    return true;
  } catch {
    return false;
  }
}

class SecureStoreDeviceTrustStore implements DeviceTrustStore {
  private readonly epoch = randomUUID();
  private mutationQueue = Promise.resolve();

  public async loadTrustedDevices(): Promise<TrustedDeviceRecord[]> {
    await this.mutationQueue;
    return (await this.loadEnvelope()).records;
  }

  public async saveTrustedDevice(record: TrustedDeviceRecord): Promise<void> {
    await this.mutate(async () => {
      const current = await this.loadEnvelope();
      const records = current.records.filter(candidate => candidate.peerId !== record.peerId);
      records.push({ ...record });
      await this.saveEnvelope({ ...current, records: this.sort(records) });
    });
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    await this.mutate(async () => {
      const current = await this.loadEnvelope();
      await this.saveEnvelope({
        ...current,
        records: current.records.filter(record => record.peerId !== peerId),
      });
    });
  }

  /** Durable generation-CAS replacement for a complete Cloud-account snapshot. */
  public async commitCloudAccountSnapshot(
    records: readonly TrustedDeviceRecord[],
    fence: DeviceCloudCommitFence,
  ): Promise<readonly TrustedDeviceRecord[] | undefined> {
    const peerIds = new Set<string>();
    for (const record of records) {
      if (record.trustMode !== 'cloud-account' || peerIds.has(record.peerId)) {
        throw new TypeError('invalid_cloud_account_trust_snapshot');
      }
      peerIds.add(record.peerId);
    }
    return this.mutate(async () => {
      fence.throwIfStale();
      const current = await this.loadEnvelope();
      fence.throwIfStale();
      if (current.epoch === this.epoch && current.generation > fence.generation) return undefined;
      const nextByPeerId = new Map(
        current.records
          .filter(record => record.trustMode !== 'cloud-account')
          .map(record => [record.peerId, record]),
      );
      for (const record of records) {
        if (nextByPeerId.get(record.peerId)?.trustMode === 'local-pairing') continue;
        nextByPeerId.set(record.peerId, { ...record });
      }
      const next = this.sort([...nextByPeerId.values()]);
      fence.throwIfStale();
      await this.saveEnvelope({ epoch: this.epoch, generation: fence.generation, records: next });
      // A transition that wins during SecureStore's native write is serialized
      // behind this operation and clears/replaces the snapshot before it returns.
      fence.throwIfStale();
      return next.map(record => ({ ...record }));
    });
  }

  public async clearCloudAccountSnapshot(signal: AbortSignal): Promise<void> {
    await this.mutate(async () => {
      signal.throwIfAborted();
      const current = await this.loadEnvelope();
      signal.throwIfAborted();
      await this.saveEnvelope({
        epoch: this.epoch,
        generation: current.generation,
        records: current.records.filter(record => record.trustMode !== 'cloud-account'),
      });
      signal.throwIfAborted();
    });
  }

  private async loadEnvelope(): Promise<StoredTrustedDeviceStoreEnvelope> {
    const storedJson = await SecureStore.getItemAsync(TRUSTED_DEVICES_KEY);
    if (!storedJson) return { epoch: this.epoch, generation: -1, records: [] };
    const parsed = parseTrustedDeviceStoreEnvelope(storedJson);
    if (parsed) return parsed;
    console.warn('[DeviceNetworkService] invalid trusted device store; starting with an empty trust set');
    return { epoch: this.epoch, generation: -1, records: [] };
  }

  private saveEnvelope(envelope: StoredTrustedDeviceStoreEnvelope): Promise<void> {
    return SecureStore.setItemAsync(TRUSTED_DEVICES_KEY, JSON.stringify(envelope));
  }

  private sort(records: TrustedDeviceRecord[]): TrustedDeviceRecord[] {
    return records.sort((left, right) => left.peerId.localeCompare(right.peerId));
  }

  private async mutate<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function createMobileCloudClient(configuration: DeviceNetworkCloudConfig): CloudDeviceFetchClient {
  return new CloudDeviceFetchClient({
    baseUrl: configuration.cloudUrl,
    accessToken: configuration.accessToken,
  });
}

export class DeviceNetworkService {
  public readonly settingsInbox = new SettingsInbox();
  private readonly conversationSync = new MobileConversationSync(this);

  public setConversationSyncActive(active: boolean): void {
    this.conversationSync.setActive(active);
  }

  private core?: Libp2pDeviceNetworkService;
  private reconnectController?: AbortController;
  private identity?: RawSeedDeviceIdentity;
  private identityPromise?: Promise<void>;
  private started = false;
  private startPromise?: Promise<void>;
  private readonly trustStore = new SecureStoreDeviceTrustStore();
  private readonly modelSharing = createMobileModelSharing(peerId => this.core?.getTrustedDevice(peerId));
  private readonly authorizer: MutableDeviceAuthorizer;
  private cloudConfig?: DeviceNetworkCloudConfig;
  private cloudClient?: CloudDeviceFetchClient;
  private readonly cloudClientsByConfiguration = new WeakMap<DeviceNetworkCloudConfig, CloudDeviceFetchClient>();
  private cloudGrantCache = new Map<string, DeviceConnectionGrant>();
  private lastCloudDevices: CloudDeviceRecord[] = [];
  private standardCloudAdapter?: StandardDeviceCloudConnectionAdapter;
  private cloudStatus: DeviceNetworkCloudStatus = {
    status: 'not-configured',
    generation: 0,
    components: {
      authorizer: 'not-run',
      registration: 'not-run',
      relay: 'not-run',
      heartbeat: 'not-run',
      directory: 'not-run',
    },
  };
  private readonly cloudStatusListeners = new Set<(status: DeviceNetworkCloudStatus) => void>();
  private readonly cloudCoordinator;

  constructor() {
    this.authorizer = new MutableDeviceAuthorizer(this.createLocalPairingAuthorizer());
    this.cloudCoordinator = createMobileCloudConnectionCoordinator<DeviceNetworkCloudConfig>({
      adapter: {
        isConfigured: (configuration): configuration is DeviceNetworkCloudConfig => configuration !== undefined,
        ensureAuthorizer: (configuration, signal) => this.requireStandardCloudAdapter().ensureAuthorizer(this.clientFor(configuration), signal),
        registerDevice: (configuration, signal) => this.requireStandardCloudAdapter().registerDevice(this.clientFor(configuration), signal),
        ensureRelay: (configuration, signal) => this.requireStandardCloudAdapter().ensureRelay(this.clientFor(configuration), signal),
        heartbeat: (configuration, signal) => this.requireStandardCloudAdapter().heartbeat(this.clientFor(configuration), signal),
        syncDirectory: (configuration, signal) => this.requireStandardCloudAdapter().syncDirectory(this.clientFor(configuration), signal),
        dispose: (configuration, signal) => this.requireStandardCloudAdapter().dispose(this.clientFor(configuration), signal),
        classifyError: error => this.classifyCloudError(error),
      },
      onStatus: (snapshot, fence) => {
        fence.commitSynchronous(() => {
          this.applyCloudCoordinatorSnapshot(snapshot);
        });
      },
      logWarning: (message, error) => {
        console.warn(`[DeviceNetworkService] ${message}`, error);
      },
    });
  }

  public readonly lanDiscovery = new MobileLanDiscovery(async peer => {
    return await this.core?.discoverLanPeer(peer.peerId, peer.multiaddrs, peer.displayName);
  }, peerId => {
    this.core?.forgetLanPeer(peerId);
  });

  public async start(): Promise<void> {
    if (this.started) return;
    this.startPromise ??= this.startInternal().finally(() => {
      this.startPromise = undefined;
    });
    await this.startPromise;
  }

  private async startInternal(): Promise<void> {
    await this.ensureIdentity();

    const capabilities = this.buildCapabilities();
    const identity = this.requireIdentity();
    const trusted = await this.trustStore.loadTrustedDevices();
    const bootstrapMultiaddrs = (await Promise.all(
      trusted.filter(device => device.trustMode === 'local-pairing' && device.revokedAt === undefined).map(async device => {
        const stored = await SecureStore.getItemAsync(pairingAddressKey(device.peerId));
        return storedPairingAddresses(device.peerId, stored ?? JSON.stringify(device.multiaddrs ?? []));
      }),
    )).flat();
    this.core = new Libp2pDeviceNetworkService({
      identity,
      capabilities,
      trustStore: this.trustStore,
      rpcMethods: [...WORKSPACE_IMPORT_RPC_REGISTRATIONS, ...SCRIPT_TOOLS_RPC_REGISTRATIONS, profileMethod, settingsOfferMethod, wikiWebRpc],
      rpcHandler: async request => {
        // This built-in agent method is already validated by the transport. Do not expose a runtime.
        if (request.method === AGENT_DEVICE_RPC_METHODS.getAttachmentChunk) {
          this.requireAttachmentPeer(request.remotePeerId, request.presentedGrant);
          const { parameters, signal } = request;
          assertAgentDeviceRpcRequest(request.method, parameters);
          const meta = await mobileAgentStorage.getConversationMeta(parameters.conversationId, { signal });
          if (!meta?.isUserInitiated || (meta.lifecycle && meta.lifecycle.state !== 'active')) throw new Error('rpc_resource_not_found');
          const result = await readConversationAttachmentChunk(mobileAgentStorage, parameters, { signal });
          this.requireAttachmentPeer(request.remotePeerId, request.presentedGrant);
          return result;
        }
        if (request.method !== settingsOfferMethod.method) return mobileProfile(request);
        const peer = this.core?.getTrustedDevice(request.remotePeerId);
        if (request.presentedGrant || peer?.trustMode !== 'local-pairing' || peer.revokedAt !== undefined) throw new Error('device_not_trusted');
        return this.settingsInbox.receive(request.remotePeerId, request.parameters);
      },
      authorizer: this.authorizer,
      bootstrapMultiaddrs,
      // Native NSD/Bonjour resolves LAN WebSocket services; Node mDNS stays disabled.
      enableMdns: false,
      syncStorage: mobileAgentStorage,
      modelHandler: this.modelSharing.handler,
      artifactStream: createConversationArtifactProvider(mobileAgentStorage, async (peerId, conversationId) => {
        this.requireAttachmentPeer(peerId);
        return (await mobileAgentStorage.getConversationMeta(conversationId))?.isUserInitiated === true;
      }),
    });
    this.standardCloudAdapter = this.createStandardCloudAdapter();
    try {
      await this.core.start();
    } catch (error) {
      // Dispose partially opened transports before a user retries initialization.
      await this.core.stop().catch(() => undefined);
      this.core = undefined;
      this.standardCloudAdapter = undefined;
      throw error;
    }
    this.started = true;
    this.reconnectPairedDevices();
    this.lanDiscovery.start();
    // setConfiguration creates a fresh AbortController after a prior stop().
    await this.cloudCoordinator.setConfiguration(this.cloudConfig);
    await this.cloudCoordinator.start().catch((error: unknown) => {
      console.warn('[DeviceNetworkService] initial cloud maintenance failed', error);
    });
  }

  public async stop(): Promise<void> {
    this.conversationSync.setActive(false);
    await this.startPromise?.catch(() => undefined);
    if (!this.started && !this.core) return;
    this.reconnectController?.abort();
    this.lanDiscovery.stop();
    await this.cloudCoordinator.stop();
    await this.core?.stop();
    this.core = undefined;
    this.standardCloudAdapter = undefined;
    this.started = false;
    this.cloudGrantCache.clear();
  }

  public async configureCloud(config?: DeviceNetworkCloudConfig): Promise<void> {
    const normalized = config ? normalizeCloudConfig(config) : undefined;
    const restartCoordinator = this.started;
    this.cloudGrantCache.clear();
    // Abort and drain the old generation before mutating host state. Otherwise
    // an old directory commit could race with account trust cleanup.
    await this.cloudCoordinator.stop();
    this.cloudConfig = normalized ? { ...normalized } : undefined;
    this.cloudClient = this.cloudConfig ? this.clientFor(this.cloudConfig) : undefined;
    this.lastCloudDevices = [];
    await this.removeCloudAccountTrust(new AbortController().signal);
    await this.cloudCoordinator.setConfiguration(this.cloudConfig);
    if (restartCoordinator) await this.cloudCoordinator.start();
  }

  /** Returns the current cloud configuration, or undefined if not configured. */
  public getCloudConfig(): DeviceNetworkCloudConfig | undefined {
    return this.cloudConfig ? { ...this.cloudConfig } : undefined;
  }

  public getCloudStatus(): DeviceNetworkCloudStatus {
    return {
      ...this.cloudStatus,
      components: { ...this.cloudStatus.components },
    };
  }

  public observeCloudStatus(listener: (status: DeviceNetworkCloudStatus) => void): () => void {
    this.cloudStatusListeners.add(listener);
    listener(this.getCloudStatus());
    return () => this.cloudStatusListeners.delete(listener);
  }

  public async applyCloudConfig(config?: DeviceNetworkCloudConfig): Promise<void> {
    await this.configureCloud(config);
    if (!this.started) await this.start();
  }

  /** Validates account credentials before replacing a working runtime config. */
  public async applyVerifiedCloudConfig(config: DeviceNetworkCloudConfig): Promise<DeviceNetworkCloudConfig> {
    const normalized = normalizeCloudConfig(config);
    const client = createMobileCloudClient(normalized);
    await Promise.all([
      client.getConnectionGrantPublicKey(),
      // The key endpoint may be public; listing devices proves this token.
      client.listDevices(),
    ]);
    await this.applyCloudConfig(normalized);
    return normalized;
  }

  public scheduleCloudRecovery(_reason: 'app-foreground' | 'manual' = 'manual'): void {
    if (_reason === 'app-foreground') this.reconnectPairedDevices();
    if (!this.cloudClient) return;
    void this.cloudCoordinator.runNow().catch((error: unknown) => {
      console.warn('[DeviceNetworkService] scheduled cloud maintenance failed', error);
    });
  }

  public async recoverCloudConnectivity(_reason: 'app-foreground' | 'manual' = 'manual'): Promise<void> {
    if (!this.cloudClient) throw new Error('cloud_not_configured');
    await this.cloudCoordinator.runNow();
  }

  public async syncCloudDevices(): Promise<CloudDeviceRecord[]> {
    if (!this.cloudClient) throw new Error('cloud_not_configured');
    await this.cloudCoordinator.runNow();
    return [...this.lastCloudDevices];
  }

  private async applyCloudDirectory(
    result: CloudDeviceRecord[],
    signal: AbortSignal,
    fence: DeviceCloudCommitFence,
  ): Promise<void> {
    signal.throwIfAborted();
    fence.throwIfStale();
    const remoteDevices = result.filter(device => device.peerId !== this.identity?.peerId);
    if (this.core) {
      const storedRecords = await this.trustStore.loadTrustedDevices();
      signal.throwIfAborted();
      fence.throwIfStale();
      const existingByPeerId = new Map(storedRecords.map(record => [record.peerId, record]));
      const seenPeerIds = new Set<string>();
      const cloudAccountSnapshot: TrustedDeviceRecord[] = [];
      const now = Date.now();
      for (const device of remoteDevices) {
        if (seenPeerIds.has(device.peerId)) throw new Error('cloud_directory_duplicate_peer');
        seenPeerIds.add(device.peerId);
        if (device.revokedAt || existingByPeerId.get(device.peerId)?.trustMode === 'local-pairing') continue;
        cloudAccountSnapshot.push({
          peerId: device.peerId,
          publicKeyMultibase: device.publicKeyMultibase,
          deviceName: device.deviceName,
          platform: device.platform,
          trustMode: 'cloud-account',
          accountId: device.accountId,
          createdAt: existingByPeerId.get(device.peerId)?.createdAt ?? now,
          lastSeen: device.lastSeen,
        });
      }
      const committedRecords = await this.trustStore.commitCloudAccountSnapshot(cloudAccountSnapshot, fence);
      if (!committedRecords) {
        fence.throwIfStale();
        throw new Error('cloud_directory_commit_rejected');
      }
      signal.throwIfAborted();
      fence.throwIfStale();
      const committedByPeerId = new Map(committedRecords.map(record => [record.peerId, record]));
      const activePeerIds = new Set(remoteDevices.filter(device => !device.revokedAt).map(device => device.peerId));
      const peerIdsToRemove = new Set([
        ...cloudTrustPeerIdsToRemove(storedRecords, remoteDevices),
        ...this.core.listCloudDeviceAddressPeerIds().filter(peerId => !activePeerIds.has(peerId)),
      ]);
      for (const peerId of peerIdsToRemove) {
        this.cloudGrantCache.clear();
        signal.throwIfAborted();
        fence.throwIfStale();
        await this.core.removeCloudTrustedDevice(peerId);
        signal.throwIfAborted();
        fence.throwIfStale();
        fence.commitSynchronous(() => {
          this.core?.removeCloudDeviceAddresses(peerId);
          this.core?.removeCloudDiscoveredDevice(peerId);
        });
      }
      for (const device of remoteDevices) {
        signal.throwIfAborted();
        fence.throwIfStale();
        const existing = this.core.getTrustedDevice(device.peerId);
        if (device.revokedAt) {
          fence.commitSynchronous(() => {
            this.core?.removeCloudDeviceAddresses(device.peerId);
            this.core?.removeCloudDiscoveredDevice(device.peerId);
          });
          continue;
        }
        // A cloud directory refresh may improve routing for a locally paired
        // peer, but must never weaken or replace its explicit local trust.
        const trustMode = existing?.trustMode === 'local-pairing' ? 'local-pairing' as const : 'cloud-account' as const;
        const trustedDevice = trustMode === 'cloud-account'
          ? committedByPeerId.get(device.peerId)
          : existing;
        if (!trustedDevice) throw new Error('cloud_directory_trust_snapshot_missing');
        const discoveredDevice = cloudRecordToDevice(device, trustMode);
        fence.commitSynchronous(() => {
          if (trustMode === 'cloud-account') this.core?.upsertCloudTrustedDevice(trustedDevice);
          this.core?.setCloudDeviceAddresses(device.peerId, discoveredDevice.multiaddrs ?? []);
          this.core?.upsertCloudDiscoveredDevice(discoveredDevice);
        });
      }
    }
    signal.throwIfAborted();
    fence.throwIfStale();
    fence.commitSynchronous(() => {
      this.lastCloudDevices = remoteDevices.filter(device => !device.revokedAt);
    });
  }

  public async getLocalIdentity(): Promise<LocalDeviceIdentity> {
    await this.ensureIdentity();
    return this.requireIdentity();
  }

  public async getLocalDevice(): Promise<Device> {
    return this.requireCore().getLocalDevice();
  }

  public async listDevices(): Promise<Device[]> {
    return this.requireCore().listDevices();
  }

  public observeDevices(listener: (devices: Device[]) => void): () => void {
    return this.requireCore().observeDevices(listener);
  }

  public async listPairingSessions(): Promise<PairingSession[]> {
    return this.requireCore().listPairingSessions();
  }

  public observePairingSessions(listener: (sessions: PairingSession[]) => void): () => void {
    return this.requireCore().observePairingSessions(listener);
  }

  public async requestLocalPairing(peerId: string, options?: LocalPairingRequestOptions): Promise<PairingSession> {
    await this.start();
    const core = this.requireCore();
    const session = await core.requestLocalPairing(peerId, {
      ...options,
      ...(options?.multiaddrs === undefined ? {} : { multiaddrs: selectMobilePairingMultiaddrs(options.multiaddrs) }),
    });
    if (session.status === 'accepted') await this.rememberPairing(core, session);
    return session;
  }

  private async rememberPairing(core: Libp2pDeviceNetworkService, session: PairingSession): Promise<void> {
    const record = core.getTrustedDevice(session.remotePeerId);
    if (
      core !== this.core || record?.trustMode !== 'local-pairing' || record.revokedAt !== undefined ||
      record.publicKeyMultibase !== session.remotePublicKeyMultibase
    ) return;
    const routes = storedPairingAddresses(session.remotePeerId, JSON.stringify(session.remoteMultiaddrs));
    if (routes.length) await SecureStore.setItemAsync(pairingAddressKey(session.remotePeerId), JSON.stringify(routes));
  }

  private reconnectPairedDevices(): void {
    const core = this.core;
    if (!core || !this.started) return;
    this.reconnectController?.abort();
    const controller = new AbortController();
    this.reconnectController = controller;
    const { signal } = controller;
    const reconnect = async () => {
      const records = (await this.trustStore.loadTrustedDevices()).filter(record => record.trustMode === 'local-pairing' && record.revokedAt === undefined);
      if (!records.length || signal.aborted) return;
      const online = new Set((await core.listDevices()).filter(device => device.reachability.state === 'online').map(device => device.peerId));
      const targets = await Promise.all(
        records.filter(record => !online.has(record.peerId)).map(async ({ peerId, multiaddrs }) => ({
          peerId,
          multiaddrs: storedPairingAddresses(peerId, (await SecureStore.getItemAsync(pairingAddressKey(peerId))) ?? JSON.stringify(multiaddrs ?? [])),
        })),
      );
      // A bare circuit needs its intermediary connected first.
      for (const circuit of [false, true]) {
        await Promise.all(targets.map(async ({ peerId, multiaddrs }) => {
          if (signal.aborted || online.has(peerId)) return;
          const routes = multiaddrs.filter(address => address.includes('/p2p-circuit/') === circuit);
          if (!routes.length) return;
          try {
            await core.connectLocalPairedDevice(peerId, { multiaddrs: routes, retainedMultiaddrs: multiaddrs, signal });
            online.add(peerId);
          } catch {
            // An offline peer is normal; leave the saved route available for foreground recovery.
          }
        }));
      }
    };
    void reconnect().catch((error: unknown) => {
      if (!signal.aborted) console.warn('[DeviceNetworkService] local reconnect failed', error);
    });
  }

  /** Address entry changes routes for a local pairing; unknown and Cloud-only identities retain explicit confirmation. */
  public async connectDeviceAddress(peerId: string, options: LocalPairingRequestOptions): Promise<void> {
    await this.start();
    const core = this.requireCore();
    const record = core.getTrustedDevice(peerId);
    const multiaddrs = selectMobilePairingMultiaddrs(options.multiaddrs ?? []);
    if (record?.trustMode !== 'local-pairing' || record.revokedAt !== undefined) {
      await this.requestLocalPairing(peerId, { ...options, multiaddrs });
      return;
    }
    const retainedMultiaddrs = storedPairingAddresses(peerId, await SecureStore.getItemAsync(pairingAddressKey(peerId)));
    const connected = await core.connectLocalPairedDevice(peerId, { multiaddrs, retainedMultiaddrs, signal: options.signal });
    options.signal?.throwIfAborted();
    const current = core.getTrustedDevice(peerId);
    if (current?.trustMode !== 'local-pairing' || current.revokedAt !== undefined) throw new Error('device_not_locally_paired');
    await SecureStore.setItemAsync(pairingAddressKey(peerId), JSON.stringify(connected.multiaddrs));
  }

  public async requestPairingInvite(serializedInvite: string): Promise<PairingSession> {
    const invite = await parseMobilePairingInvite(serializedInvite, {
      parseVerifiedInvite: parseVerifiedDevicePairingInvite,
    });
    return this.requestLocalPairing(invite.peerId, { multiaddrs: invite.multiaddrs });
  }

  public canCreatePairingInvite(): boolean {
    return canAdvertiseMobilePairingInvite(this.core?.getMultiaddrs() ?? []);
  }

  public async createPairingInvite(): Promise<string> {
    await this.start();
    await this.ensureIdentity();
    const core = this.requireCore();
    const identity = this.requireIdentity();
    return createMobilePairingInvite(identity, core.getMultiaddrs(), {
      createSignedInvite: createSignedDevicePairingInvite,
      encodeInvite: encodeDevicePairingInvite,
      parseVerifiedInvite: parseVerifiedDevicePairingInvite,
    });
  }

  public async acceptPairing(sessionId: string): Promise<void> {
    const core = this.requireCore();
    const session = (await core.listPairingSessions()).find(candidate => candidate.sessionId === sessionId);
    await core.acceptPairing(sessionId);
    if (session) await this.rememberPairing(core, session);
  }

  public async rejectPairing(sessionId: string): Promise<void> {
    return this.requireCore().rejectPairing(sessionId);
  }

  public isModelSharingEnabled(peerId: string): Promise<boolean> {
    return this.modelSharing.isSharedWith(peerId);
  }

  public setModelSharing(peerId: string, enabled: boolean): Promise<void> {
    return this.modelSharing.setSharedWith(peerId, enabled);
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    this.settingsInbox.replace(peerId);
    await this.setModelSharing(peerId, false);
    await this.requireCore().removeTrustedDevice(peerId);
    await SecureStore.deleteItemAsync(pairingAddressKey(peerId));
  }

  public async openStream(
    peerId: string,
    protocol: MemeLoopProtocol,
    options: DeviceStreamOptions = {},
  ): Promise<MemeLoopDuplexStream> {
    const core = this.requireCore();
    if (protocol === ARTIFACT_STREAM_PROTOCOL) {
      this.requireAttachmentPeer(peerId, options.presentedGrant);
      return core.openStream(peerId, protocol, { signal: options.signal });
    }
    if (protocol === WIKI_GIT_PROTOCOL) {
      if (!locallyPairedRecord(core.getTrustedDevice(peerId))) throw new Error('wiki_git_local_pairing_required');
      return core.openStream(peerId, protocol, { signal: options.signal });
    }
    const presentedGrant = options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
      conversationScope: { mode: 'none' },
      definitionScope: { mode: 'none' },
      protocols: [protocol],
      rpcMethodScope: { mode: 'none' },
    });
    return core.openStream(peerId, protocol, { ...options, presentedGrant });
  }

  private requireAttachmentPeer(peerId: string, grant?: DeviceConnectionGrant): void {
    const peer = locallyPairedRecord(this.core?.getTrustedDevice(peerId));
    if (grant || !peer || peer.revokedAt !== undefined || peer.locallyUnpaired) throw new Error('device_not_trusted');
  }

  public pairedScriptDevices(localNodeId: string) {
    return createPairedScriptDevices({
      localNodeId,
      getTrustedDevice: peerId => this.core?.getTrustedDevice(peerId),
      listDevices: () => this.listDevices(),
      sendRpc: (peerId, method, parameters, options) => this.sendRpc(peerId, method, parameters, options),
    });
  }

  public async sendRpc<T>(
    peerId: string,
    method: string,
    parameters: unknown,
    options: DeviceStreamOptions = {},
  ): Promise<T> {
    const core = this.requireCore();
    assertDeviceRpcRequest(method, parameters, [...WORKSPACE_IMPORT_RPC_REGISTRATIONS, ...SCRIPT_TOOLS_RPC_REGISTRATIONS, settingsOfferMethod, wikiWebRpc]);
    if (
      isScriptToolsRpcMethod(method) || method === wikiWebRpc.method ||
      method === AGENT_DEVICE_RPC_METHODS.getAttachmentChunk || method === AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload ||
      method === AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk || method === AGENT_DEVICE_RPC_METHODS.commitAttachmentUpload
    ) {
      this.requireAttachmentPeer(peerId, options.presentedGrant);
      // Script tools, Wiki requests and file transfers require a local pairing, never a cloud grant.
      const result = await core.sendRpc<T>(peerId, method, parameters, { signal: options.signal });
      this.requireAttachmentPeer(peerId);
      return result;
    }
    const parametersRecord = parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)
      ? parameters as Record<string, unknown>
      : undefined;
    const presentedGrant = options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
      conversationScope: stringScope(parametersRecord?.conversationId),
      definitionScope: stringScope(parametersRecord?.definitionId),
      protocols: ['/memeloop/rpc/2.0.0'],
      rpcMethodScope: { mode: 'ids', ids: [method] },
    });
    return core.sendRpc(peerId, method, parameters, { ...options, presentedGrant });
  }

  private readonly syncListeners = new Set<(result: SyncResult) => void>();

  public observeSync(listener: (result: SyncResult) => void): () => void {
    this.syncListeners.add(listener);
    return () => {
      this.syncListeners.delete(listener);
    };
  }

  public async syncWithDevice(peerId: string, options: DeviceSyncOptions = {}): Promise<SyncResult> {
    const core = this.requireCore();
    const presentedGrant = options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
      conversationScope: options.conversationIds === undefined
        ? { mode: 'all' }
        : { mode: 'ids', ids: [...new Set(options.conversationIds)].sort() },
      definitionScope: { mode: 'none' },
      protocols: ['/memeloop/sync/2.0.0'],
      rpcMethodScope: { mode: 'none' },
    });
    const result = await core.syncWithDevice(peerId, { ...options, presentedGrant });
    for (const listener of this.syncListeners) listener(result);
    return result;
  }

  private createStandardCloudAdapter(): StandardDeviceCloudConnectionAdapter {
    const identity = this.identity;
    const core = this.core;
    if (!identity || !core) throw new Error('device_network_not_started');
    return new StandardDeviceCloudConnectionAdapter({
      capabilities: () => this.buildCapabilities(),
      configureConnectionGrantPublicKey: (publicKey, signal, fence) => {
        signal.throwIfAborted();
        fence.throwIfStale();
        const cloudAuthorizer = new CloudDeviceAuthorizer({
          localPeerId: identity.peerId,
          grantVerificationPublicKeyMultibase: publicKey.publicKeyMultibase,
          getTrustedDevice: peerId => locallyPairedRecord(core.getTrustedDevice(peerId)),
        });
        if (!this.authorizer.setDelegate(cloudAuthorizer, fence)) fence.throwIfStale();
        return Promise.resolve();
      },
      clearConnectionGrantPublicKey: (signal) => {
        this.authorizer.resetDelegate(signal);
        return Promise.resolve();
      },
      clearTokenCache: async (client, signal) => {
        signal.throwIfAborted();
        if (client instanceof CloudDeviceFetchClient) await client.clearCachedTokens(signal);
        signal.throwIfAborted();
        this.cloudGrantCache.clear();
        this.lastCloudDevices = [];
      },
      commitCloudDirectorySnapshot: async (input, fence) => {
        await this.applyCloudDirectory([...input.cloudDevices], fence.signal, fence);
      },
      identity,
      liveDirectory: core,
      network: {
        getMultiaddrs: () => core.getMultiaddrs(),
        configureRelayReservation: async (token, signal, fence) => {
          if (signal !== fence.signal) throw new TypeError('relay_generation_signal_mismatch');
          await core.configureRelayReservation(token, signal, fence);
          fence.throwIfStale();
        },
        clearRelayReservation: async (signal) => {
          signal.throwIfAborted();
          await core.clearRelayReservation(signal);
          signal.throwIfAborted();
        },
      },
      relayTokenSafetyMarginMs: RELAY_RENEWAL_WINDOW_MS,
      signDeviceBinding: async ({ accountId, identity, nonce, signal }) => {
        signal.throwIfAborted();
        const signature = await signDeviceBinding({ identity: identity as RawSeedDeviceIdentity, accountId, nonce });
        signal.throwIfAborted();
        return signature;
      },
      signHeartbeat: async ({ signal, ...unsigned }) => {
        signal.throwIfAborted();
        const nonce = randomUUID();
        const signature = await signDeviceIdentityPayload({
          identity,
          payload: buildDeviceHeartbeatMessage({ ...unsigned, nonce }),
        });
        signal.throwIfAborted();
        return { nonce, signature };
      },
      syncDevice: async (_client, peerId, signal) => this.syncWithDevice(peerId, { signal }),
      trustStore: this.trustStore,
    });
  }

  private requireStandardCloudAdapter(): StandardDeviceCloudConnectionAdapter {
    if (!this.standardCloudAdapter) throw new Error('device_network_not_started');
    return this.standardCloudAdapter;
  }

  private requireCore(): Libp2pDeviceNetworkService {
    const core = this.core;
    if (!core || !this.started) throw new Error('device_network_not_started');
    return core;
  }

  private requireIdentity(): RawSeedDeviceIdentity {
    const identity = this.identity;
    if (!identity) throw new Error('device_network_identity_unavailable');
    return identity;
  }

  private clientFor(configuration: DeviceNetworkCloudConfig): CloudDeviceFetchClient {
    let client = this.cloudClientsByConfiguration.get(configuration);
    if (!client) {
      client = createMobileCloudClient(configuration);
      this.cloudClientsByConfiguration.set(configuration, client);
    }
    return client;
  }

  private async removeCloudAccountTrust(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const records = await this.trustStore.loadTrustedDevices();
    signal.throwIfAborted();
    await this.trustStore.clearCloudAccountSnapshot(signal);
    for (const record of records) {
      if (record.trustMode !== 'cloud-account') continue;
      signal.throwIfAborted();
      if (this.core) await this.core.removeCloudTrustedDevice(record.peerId);
      else await this.trustStore.removeTrustedDevice(record.peerId);
      signal.throwIfAborted();
    }
    if (this.core) {
      for (const peerId of this.core.listCloudDeviceAddressPeerIds()) {
        signal.throwIfAborted();
        this.core.removeCloudDeviceAddresses(peerId);
        this.core.removeCloudDiscoveredDevice(peerId);
      }
    }
  }

  private applyCloudCoordinatorSnapshot(snapshot: DeviceCloudConnectionSnapshot): void {
    this.cloudStatus = {
      status: snapshot.status,
      generation: snapshot.generation,
      components: { ...snapshot.components },
      ...(snapshot.lastError ? { lastError: { ...snapshot.lastError } } : {}),
      ...(snapshot.nextRetryAt === undefined ? {} : { nextRetryAt: snapshot.nextRetryAt }),
    };
    for (const listener of this.cloudStatusListeners) listener(this.getCloudStatus());
  }

  private classifyCloudError(error: unknown): 'error' | 'offline' {
    const message = error instanceof Error ? error.message : String(error);
    return /^(400|401|403|404)\b|cloud_config|invalid_json|public_key|identity_/.test(message)
      ? 'error'
      : 'offline';
  }

  private createLocalPairingAuthorizer(): LocalTrustDeviceAuthorizer {
    return new LocalTrustDeviceAuthorizer({
      getTrustedDevice: peerId => locallyPairedRecord(this.core?.getTrustedDevice(peerId)),
    });
  }

  private async resolveOutboundGrant(
    peerId: string,
    scopes: {
      conversationScope: DeviceConnectionGrantStringScope;
      definitionScope: DeviceConnectionGrantStringScope;
      protocols: MemeLoopProtocol[];
      rpcMethodScope: DeviceConnectionGrantStringScope;
    },
  ): Promise<DeviceConnectionGrant | undefined> {
    const trustedDevice = this.core?.getTrustedDevice(peerId);
    // Local pairing is an independent authorization boundary. Cloud configuration
    // must not make a locally trusted LAN peer depend on the Cloud being online.
    if (trustedDevice?.trustMode !== 'cloud-account') return undefined;
    if (!this.cloudClient || !this.identity) {
      throw new Error(`device_cloud_grant_unavailable:${peerId}`);
    }
    const cacheKey = JSON.stringify([peerId, scopes.protocols, scopes.rpcMethodScope, scopes.conversationScope, scopes.definitionScope]);
    const cached = this.cloudGrantCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached;
    try {
      const grant = await this.cloudClient.createConnectionGrant({
        subjectPeerId: this.identity.peerId,
        allowedPeerIds: [peerId],
        ...scopes,
      });
      this.cloudGrantCache.set(cacheKey, grant);
      return grant;
    } catch (error) {
      throw new Error(`device_cloud_grant_unavailable:${peerId}`, { cause: error });
    }
  }

  private async ensureIdentity(): Promise<void> {
    if (this.identity) return;
    const pending = this.identityPromise ?? (this.identityPromise = this.loadOrCreateIdentity());
    try {
      await pending;
    } finally {
      if (this.identityPromise === pending) this.identityPromise = undefined;
    }
  }

  private async loadOrCreateIdentity(): Promise<void> {
    const storedJson = await SecureStore.getItemAsync(IDENTITY_KEY);
    if (storedJson !== null) {
      const stored = parseStoredIdentity(storedJson);
      if (stored) {
        const identity: RawSeedDeviceIdentity = {
          peerId: stored.peerId,
          publicKeyMultibase: stored.publicKeyMultibase,
          privateKeyRef: 'secure-store-raw-seed',
          privateKeyRawSeedBase64Url: stored.encryptedPrivateKey,
          createdAt: stored.createdAt,
          deviceName: stored.deviceName,
          platform: 'mobile',
        };
        if (await this.validateIdentity(identity)) {
          this.identity = identity;
          return;
        }
      }
      throw new Error('invalid_device_identity');
    }
    const identity = await this.createIdentity();
    await this.saveIdentity(identity);
    this.identity = identity;
  }

  /**
   * The shared signer derives the raw seed and verifies both the pinned
   * public key and PeerId before signing. An empty payload lets startup use
   * that canonical validator without inventing a second identity format.
   */
  private async validateIdentity(identity: RawSeedDeviceIdentity): Promise<boolean> {
    return validateMobileIdentity(identity);
  }

  private async createIdentity(): Promise<RawSeedDeviceIdentity> {
    return createDeviceIdentity('mobile', 'TidGi Mobile');
  }

  private async saveIdentity(identity: RawSeedDeviceIdentity): Promise<void> {
    const stored: StoredIdentity = {
      peerId: identity.peerId,
      publicKeyMultibase: identity.publicKeyMultibase,
      encryptedPrivateKey: identity.privateKeyRawSeedBase64Url,
      deviceName: identity.deviceName,
      platform: 'mobile',
      createdAt: identity.createdAt,
    };
    await SecureStore.setItemAsync(IDENTITY_KEY, JSON.stringify(stored));
  }

  private buildCapabilities(): DeviceCapabilities {
    return buildMobileCapabilities(useWorkspaceStore.getState().workspaces);
  }
}

export const deviceNetworkService = new DeviceNetworkService();
