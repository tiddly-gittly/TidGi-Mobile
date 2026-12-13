import { createOpenAI } from '@ai-sdk/openai';
import { AgentRunFailure, createMissingProviderSettingAgentRunError } from 'memeloop/mobile';
import { createFetchLLMProvider } from 'memeloop/mobile/providers';

import { useConfigStore } from '../../store/config';
import { mobileAgentStorage } from '../AgentStorageService';
import { deviceNetworkService } from '../DeviceNetworkService';
import { loadAISettings, loadExternalAPIConfig } from '../ExternalAPIService/config';
import { loadCachedModelCatalog } from '../ModelCatalogService';
import { createSecureDurableId } from '../SecureIdService';
import { getMobileAgentLoopService, MobileAgentLoopService } from './index';
import { createMobileModelRegistry } from './modelRoutes';
import { workflowKey } from './workflows';

/** Shared entry for foreground chat and persisted local goal recovery. */
export async function getConfiguredMobileAgentLoopService(): Promise<MobileAgentLoopService> {
  const identity = await deviceNetworkService.getLocalIdentity();
  const settings = await loadAISettings();
  const selection = settings.defaultModel;
  const bindings = settings.providers.flatMap(account => {
    const openai = createOpenAI({ baseURL: account.baseURL, apiKey: account.apiKey });
    return account.models.map(model => ({
      catalogProviderId: account.catalogProviderId,
      route: { providerId: account.id, modelId: model.id, wireModelId: model.wireModelId, apiMode: model.apiMode, limit: model.limit },
      provider: createFetchLLMProvider({
        name: account.id,
        modelId: model.id,
        apiMode: model.apiMode,
        createModel: requestedModelId => {
          const modelId = requestedModelId ?? model.wireModelId;
          return model.apiMode === 'responses' ? openai.responses(modelId) : openai.chat(modelId);
        },
      }),
    }));
  });
  const registry = createMobileModelRegistry(bindings, await loadCachedModelCatalog());
  const selected = selection && bindings.find(binding => binding.route.providerId === selection.providerId && binding.route.modelId === selection.modelId);
  if (!selected) {
    throw new AgentRunFailure(createMissingProviderSettingAgentRunError({
      providerId: selection?.providerId ?? (settings.providers.length ? settings.providers[0].id : 'selected'),
      field: settings.providers.length ? 'model' : 'apiKey',
    }));
  }
  // Every route participates: an old conversation may use a non-default account.
  const configurationIdentity = JSON.stringify([identity.peerId, settings]);
  return getMobileAgentLoopService(
    configurationIdentity,
    () =>
      new MobileAgentLoopService(selected.provider, identity.peerId, mobileAgentStorage, createSecureDurableId, selected.route, registry, {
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
  if (!await loadExternalAPIConfig()) return;
  await getConfiguredMobileAgentLoopService();
}
