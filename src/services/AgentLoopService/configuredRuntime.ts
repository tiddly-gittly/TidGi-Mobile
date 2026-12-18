import { AgentRunFailure, createMissingProviderSettingAgentRunError, resolvePeerModelRoute } from 'memeloop/mobile';

import { useConfigStore } from '../../store/config';
import { mobileAgentStorage } from '../AgentStorageService';
import { deviceNetworkService } from '../DeviceNetworkService';
import { loadAISettings } from '../ExternalAPIService/config';
import { createSecureDurableId } from '../SecureIdService';
import { getMobileAgentLoopService, MobileAgentLoopService } from './index';
import { createLocalModelBindings } from './localModelAccounts';
import { workflowKey } from './workflows';

/** Shared entry for foreground chat and persisted local goal recovery. */
export async function getConfiguredMobileAgentLoopService(): Promise<MobileAgentLoopService> {
  const identity = await deviceNetworkService.getLocalIdentity();
  const settings = await loadAISettings();
  const { registry, selected } = await createLocalModelBindings(settings);
  // A conversation can use a paired owner's provider without any local credentials.
  const provider = selected?.provider ?? {
    name: 'unconfigured',
    chat() {
      throw new AgentRunFailure(createMissingProviderSettingAgentRunError({
        providerId: settings.defaultModel?.providerId ?? settings.providers.at(0)?.id ?? 'selected',
        field: settings.providers.length ? 'model' : 'apiKey',
      }));
    },
  };
  // Every route participates: an old conversation may use a non-default account.
  const configurationIdentity = JSON.stringify([identity.peerId, settings]);
  return getMobileAgentLoopService(
    configurationIdentity,
    () =>
      new MobileAgentLoopService(provider, identity.peerId, mobileAgentStorage, createSecureDurableId, selected?.route ?? null, registry, {
        defaultModelConfig: settings.defaultModel?.ownerPeerId ? settings.defaultModel : undefined,
        resolvePeerModelRoute: async selection => {
          if (selection.ownerPeerId === identity.peerId) return undefined;
          await deviceNetworkService.start();
          return resolvePeerModelRoute(deviceNetworkService, selection);
        },
        getWorkflowSettings: profile => useConfigStore.getState().workflowSettings[workflowKey(profile)] ?? {},
        getSmallModel: () => useConfigStore.getState().smallModel,
      }),
  );
}

/** Opening the app recovers local work even while the chat screen is unmounted. */
export async function restoreConfiguredMobileGoals(): Promise<void> {
  const identity = await deviceNetworkService.getLocalIdentity();
  const goals = await mobileAgentStorage.goals.listActive(identity.peerId);
  if (goals.items.length === 0 && !(await mobileAgentStorage.listActive()).length) return;
  await getConfiguredMobileAgentLoopService();
}
