import { useCallback, useEffect, useRef, useState } from 'react';

import type { Device, LocalDeviceIdentity, LocalPairingRequestOptions, PairingSession, SyncResult } from 'memeloop';

import { type DeviceNetworkCloudStatus, deviceNetworkService } from './index';
import type { LanDiscoveryStatus } from './lanDiscovery';

export interface UseDeviceNetworkResult {
  started: boolean;
  initializing: boolean;
  pairingInviteAvailable: boolean;
  discoveryStatus?: LanDiscoveryStatus;
  localDevice?: Device;
  devices: Device[];
  pairingSessions: PairingSession[];
  cloudStatus: DeviceNetworkCloudStatus;
  error?: Error;
  refresh(): Promise<void>;
  createPairingInvite(): Promise<string>;
  requestLocalPairing(peerId: string, options?: LocalPairingRequestOptions): Promise<PairingSession>;
  requestPairingInvite(serializedInvite: string): Promise<PairingSession>;
  connectDeviceAddress(peerId: string, options: LocalPairingRequestOptions): Promise<void>;
  acceptPairing(sessionId: string): Promise<void>;
  rejectPairing(sessionId: string): Promise<void>;
  removeTrustedDevice(peerId: string): Promise<void>;
  syncCloudDevices(): Promise<void>;
  syncWithDevice(peerId: string): Promise<SyncResult>;
}

export function useDeviceNetwork(): UseDeviceNetworkResult {
  const [discoveryStatus, setDiscoveryStatus] = useState<LanDiscoveryStatus>(deviceNetworkService.lanDiscovery.getStatus());
  const [started, setStarted] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [localDevice, setLocalDevice] = useState<Device | undefined>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [pairingSessions, setPairingSessions] = useState<PairingSession[]>([]);
  const [cloudStatus, setCloudStatus] = useState(deviceNetworkService.getCloudStatus());
  const [error, setError] = useState<Error | undefined>();
  const mountedReference = useRef(false);
  const refreshGeneration = useRef(0);
  const subscriptions = useRef<(() => void)[]>([]);

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    const isCurrent = () => mountedReference.current && generation === refreshGeneration.current;
    if (mountedReference.current) {
      setInitializing(true);
      setError(undefined);
    }
    try {
      await deviceNetworkService.start();
      if (!isCurrent()) return;
      // A retry after failed startup must install observers too.
      if (subscriptions.current.length === 0) {
        subscriptions.current.push(deviceNetworkService.observeDevices(nextDevices => {
          if (mountedReference.current) setDevices(nextDevices);
        }));
        subscriptions.current.push(deviceNetworkService.observePairingSessions(nextSessions => {
          if (mountedReference.current) setPairingSessions(nextSessions);
        }));
      }
      const [local, nextDevices, nextPairingSessions] = await Promise.all([
        deviceNetworkService.getLocalDevice(),
        deviceNetworkService.listDevices(),
        deviceNetworkService.listPairingSessions(),
      ]);
      if (!isCurrent()) return;
      setLocalDevice(local);
      setDevices(nextDevices);
      setPairingSessions(nextPairingSessions);
      setStarted(true);
    } catch (refreshError) {
      if (mountedReference.current && generation === refreshGeneration.current) {
        setError(refreshError instanceof Error ? refreshError : new Error(String(refreshError)));
      }
      throw refreshError;
    } finally {
      if (mountedReference.current && generation === refreshGeneration.current) setInitializing(false);
    }
  }, []);

  useEffect(() => {
    mountedReference.current = true;
    const unsubscribeDiscovery = deviceNetworkService.lanDiscovery.observe(setDiscoveryStatus);
    const unsubscribeCloudStatus = deviceNetworkService.observeCloudStatus(status => {
      if (mountedReference.current) setCloudStatus(status);
    });
    void refresh().catch(() => undefined);
    return () => {
      mountedReference.current = false;
      refreshGeneration.current += 1;
      for (const unsubscribe of subscriptions.current) unsubscribe();
      subscriptions.current = [];
      unsubscribeCloudStatus();
      unsubscribeDiscovery();
    };
  }, [refresh]);

  const requestLocalPairing = useCallback(async (peerId: string, options?: LocalPairingRequestOptions) => {
    const session = await deviceNetworkService.requestLocalPairing(peerId, options);
    await refresh();
    return session;
  }, [refresh]);

  const connectDeviceAddress = useCallback(async (peerId: string, options: LocalPairingRequestOptions) => {
    await deviceNetworkService.connectDeviceAddress(peerId, options);
    await refresh();
  }, [refresh]);

  const createPairingInvite = useCallback(() => deviceNetworkService.createPairingInvite(), []);

  const requestPairingInvite = useCallback(async (serializedInvite: string) => {
    const session = await deviceNetworkService.requestPairingInvite(serializedInvite);
    await refresh();
    return session;
  }, [refresh]);

  const acceptPairing = useCallback(async (sessionId: string) => {
    await deviceNetworkService.acceptPairing(sessionId);
    await refresh();
  }, [refresh]);

  const rejectPairing = useCallback(async (sessionId: string) => {
    await deviceNetworkService.rejectPairing(sessionId);
    await refresh();
  }, [refresh]);

  const removeTrustedDevice = useCallback(async (peerId: string) => {
    await deviceNetworkService.removeTrustedDevice(peerId);
    await refresh();
  }, [refresh]);

  const syncCloudDevices = useCallback(async () => {
    await deviceNetworkService.syncCloudDevices();
    await refresh();
  }, [refresh]);

  const syncWithDevice = useCallback(async (peerId: string) => {
    const result = await deviceNetworkService.syncWithDevice(peerId);
    await refresh();
    return result;
  }, [refresh]);

  return {
    started,
    discoveryStatus,
    initializing,
    pairingInviteAvailable: deviceNetworkService.canCreatePairingInvite(),
    localDevice,
    devices,
    pairingSessions,
    cloudStatus,
    error,
    refresh,
    createPairingInvite,
    requestLocalPairing,
    requestPairingInvite,
    connectDeviceAddress,
    acceptPairing,
    rejectPairing,
    removeTrustedDevice,
    syncCloudDevices,
    syncWithDevice,
  };
}

export async function getLocalDeviceIdentity(): Promise<LocalDeviceIdentity> {
  return deviceNetworkService.getLocalIdentity();
}

export { deviceNetworkService };
