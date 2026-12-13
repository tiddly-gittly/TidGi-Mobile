import type { ILLMProvider, ProviderModelRoute, ProviderRegistryResolver } from 'memeloop/mobile';
import { EMBEDDED_MODEL_CATALOG, type ModelCatalog, type ModelCatalogModel } from 'memeloop/model-catalog';

export interface MobileModelBinding {
  provider: ILLMProvider;
  catalogProviderId?: string;
  route: ProviderModelRoute & { providerId: string };
}

export interface MobileModelRegistry extends ProviderRegistryResolver {
  getCatalogModel?(providerId: string, modelId: string): ModelCatalogModel | undefined;
}

/** Prefer account catalog metadata; custom compatible endpoints use exact wire IDs. */
export function resolveMobileCatalogModel(
  providerId: string,
  wireModelId: string,
  catalogProviderId?: string,
  catalog: ModelCatalog = EMBEDDED_MODEL_CATALOG,
): ModelCatalogModel | undefined {
  const provider = catalog.providers.find(value => value.id === (catalogProviderId ?? providerId));
  const model = provider?.models.find(value => value.id === wireModelId);
  if (model) return model;
  return catalog.providers.flatMap(value => value.models).find(value => value.id === wireModelId);
}

/** Each logical model keeps its own adapter, including its exact API protocol. */
export function createMobileModelRegistry(bindings: readonly MobileModelBinding[], catalog: ModelCatalog = EMBEDDED_MODEL_CATALOG): MobileModelRegistry {
  const providers = new Map<string, MobileModelBinding[]>();
  for (const binding of bindings) {
    if (binding.provider.name && binding.provider.name !== binding.route.providerId) throw new Error('mobile_agent_provider_route_mismatch');
    const models = providers.get(binding.route.providerId) ?? [];
    if (models.some(model => model.route.modelId === binding.route.modelId)) throw new Error('mobile_agent_duplicate_model_route');
    const limits = resolveMobileCatalogModel(binding.route.providerId, binding.route.wireModelId, binding.catalogProviderId, catalog)?.limit;
    models.push(limits ? { ...binding, route: { ...binding.route, limit: { ...limits, ...binding.route.limit } } } : binding);
    providers.set(binding.route.providerId, models);
  }
  const configs = new Map([...providers].map(([providerId, models]) => [providerId, {
    providerId,
    name: providerId,
    models: models.map(({ route: { providerId: _providerId, ...route } }) => route),
  }]));
  return {
    getCatalogModel: (providerId, modelId) => {
      const binding = providers.get(providerId)?.find(model => model.route.modelId === modelId);
      return binding && resolveMobileCatalogModel(providerId, binding.route.wireModelId, binding.catalogProviderId, catalog);
    },
    get: providerId => providers.get(providerId)?.[0]?.provider,
    getConfig: providerId => configs.get(providerId),
    list: () => [...providers.keys()],
    listConfigs: () => [...configs.values()],
    resolve: (providerId, modelId) => {
      const binding = providers.get(providerId)?.find(model => model.route.modelId === modelId);
      if (!binding) throw new Error('mobile_agent_model_route_not_found');
      return { ...binding.route, provider: binding.provider };
    },
  };
}
