import { createOpenAI } from '@ai-sdk/openai';
import type { ProviderAccountConfig } from 'memeloop/mobile';
import { createFetchLLMProvider } from 'memeloop/mobile/providers';
import type { AISettings } from '../ExternalAPIService/config';
import { loadCachedModelCatalog } from '../ModelCatalogService';
import { createMobileModelRegistry } from './modelRoutes';

/** Only native accounts can be advertised. Never spread credential-bearing settings. */
export function localModelAccounts(settings: AISettings): ProviderAccountConfig[] {
  return settings.providers.map(account => ({
    providerId: account.id,
    providerType: account.catalogProviderId ?? 'openai',
    catalogProvider: { id: account.id, name: account.name, env: [], models: [] },
    models: account.models.map(model => ({
      modelId: model.id,
      wireModelId: model.wireModelId,
      apiMode: model.apiMode,
      ...(model.limit ? { limit: model.limit } : {}),
    })),
  }));
}

export async function createLocalModelBindings(settings: AISettings) {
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
  const selection = settings.defaultModel?.ownerPeerId ? undefined : settings.defaultModel;
  const selected = selection && bindings.find(binding => binding.route.providerId === selection.providerId && binding.route.modelId === selection.modelId);
  return { registry, selected };
}
