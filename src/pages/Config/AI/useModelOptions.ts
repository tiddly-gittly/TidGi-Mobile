import { listSharedModelAccounts, type SharedModelAccount } from 'memeloop/mobile';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceNetworkService } from '../../../services/DeviceNetworkService';
import type { AISettings } from '../../../services/ExternalAPIService/config';
import { modelOptions } from '../../AgentChat/conversationModels';

export function modelOptionId(selection: AISettings['defaultModel']) {
  if (!selection) return '';
  const { providerId, modelId, ownerPeerId } = selection;
  return JSON.stringify(ownerPeerId ? [providerId, modelId, ownerPeerId] : [providerId, modelId]);
}

export function useModelOptions(settings: AISettings) {
  const { t } = useTranslation();
  const [shared, setShared] = useState<SharedModelAccount[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void deviceNetworkService.start().then(() => listSharedModelAccounts(deviceNetworkService, signal)).then(accounts => {
      if (!signal.aborted) setShared(accounts);
    }).catch(() => {
      if (!signal.aborted) setShared([]);
    });
    return () => {
      controller.abort();
    };
  }, []);
  return modelOptions(settings, undefined, t('AgentChat.ThisPhone'), shared).map(({ name, source, selection }) => ({
    value: modelOptionId(selection),
    label: name,
    description: source,
    selection,
  }));
}
