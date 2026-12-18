import { listSharedModelAccounts, prioritizeModels, type SharedModelAccount } from 'memeloop/mobile';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceNetworkService } from '../../../services/DeviceNetworkService';
import { useDeviceNetwork } from '../../../services/DeviceNetworkService/useDeviceNetwork';
import type { AISettings } from '../../../services/ExternalAPIService/config';
import { useConfigStore } from '../../../store/config';
import { modelOptions } from '../../AgentChat/conversationModels';

export function modelOptionId(selection: AISettings['defaultModel']) {
  if (!selection) return '';
  const { providerId, modelId, ownerPeerId } = selection;
  return JSON.stringify(ownerPeerId ? [providerId, modelId, ownerPeerId] : [providerId, modelId]);
}

export function useModelOptions(settings: AISettings) {
  const { t } = useTranslation();
  const { started, devices, initializing } = useDeviceNetwork();
  const [shared, setShared] = useState<SharedModelAccount[]>();
  // Heartbeats change lastSeen; only directory changes need another RPC.
  const owners = devices.filter(device => device.trusted && device.trustMode === 'local-pairing')
    .map(device => JSON.stringify([device.peerId, device.displayName, device.reachability.state])).sort().join('\n');
  useEffect(() => {
    if (!started || !owners) {
      setShared(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void listSharedModelAccounts(deviceNetworkService, signal).then(accounts => {
      if (!signal.aborted) setShared(accounts);
    }).catch(() => {
      if (!signal.aborted) setShared([]);
    });
    return () => {
      controller.abort();
    };
  }, [started, owners]);
  const shortcuts = useConfigStore(state => state.sharedModelShortcuts);
  const options = modelOptions(settings, undefined, t('AgentChat.ThisPhone'), shared ?? []);
  const models = prioritizeModels(options, shortcuts, item => item.selection).map(({ name, source, selection }) => ({
    value: modelOptionId(selection),
    label: name,
    description: source,
    selection,
  }));
  return { models, loading: initializing || (started && !!owners && !shared) };
}
