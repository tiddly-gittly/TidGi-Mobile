import * as SecureStore from 'expo-secure-store';
import { createSecureDurableId } from '../SecureIdService';
import { deleteCredential, readCredential, writeCredential } from './credentialsStorage';
import { aiSettingsMetadataStorage } from './settingsStorage';

const EXTERNAL_API_CONFIG_KEY = 'memeloop_external_api_config_v1';
const MAXIMUM_API_KEY_LENGTH = 16_384;
const MAXIMUM_IDENTIFIER_LENGTH = 512;
const MAXIMUM_URL_LENGTH = 2_048;
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1F || code === 0x7F) return true;
  }
  return false;
}

export interface ExternalAPIConfig {
  apiKey: string;
  apiMode: 'chat-completions' | 'responses';
  baseURL: string;
  modelId: string;
  wireModelId: string;
  providerId: string;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function requiredText(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('external_api_config_incomplete');
  const trimmed = value.trim();
  if (trimmed.length > maximum) throw new Error('external_api_config_too_large');
  return trimmed;
}
function identifier(value: unknown): string {
  const normalized = requiredText(value, MAXIMUM_IDENTIFIER_LENGTH);
  if (hasControlCharacter(normalized)) throw new Error('external_api_invalid_identifier');
  return normalized;
}
function normalizeProviderConnection(value: Pick<ExternalAPIConfig, 'apiKey' | 'baseURL' | 'providerId'>) {
  const apiKey = requiredText(value.apiKey, MAXIMUM_API_KEY_LENGTH);
  const providerId = identifier(value.providerId);
  const rawURL = requiredText(value.baseURL, MAXIMUM_URL_LENGTH).replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(rawURL);
  } catch {
    throw new Error('external_api_invalid_url');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) throw new Error('external_api_invalid_url');
  if (url.username || url.password || url.search || url.hash) throw new Error('external_api_invalid_url');
  const pathname = url.pathname === '/' ? '/v1' : url.pathname.replace(/\/+$/, '');
  return { apiKey, providerId, baseURL: url.origin + pathname };
}
type ModelRoute = Pick<ExternalAPIConfig, 'apiMode' | 'modelId' | 'wireModelId'>;
function normalizeModelRoute(value: ModelRoute): ModelRoute {
  const modelId = identifier(value.modelId);
  const wireModelId = identifier(value.wireModelId);
  const apiMode: unknown = value.apiMode;
  if (apiMode !== 'chat-completions' && apiMode !== 'responses') throw new Error('external_api_invalid_api_mode');
  return { modelId, wireModelId, apiMode };
}
export function normalizeExternalAPIConfig(value: ExternalAPIConfig): ExternalAPIConfig {
  return { ...normalizeProviderConnection(value), ...normalizeModelRoute(value) };
}

export function parseExternalAPIConfig(value: string | null): ExternalAPIConfig | undefined {
  if (!value) return undefined;
  try {
    const record = JSON.parse(value) as Partial<ExternalAPIConfig>;
    if (
      typeof record.apiKey !== 'string' || typeof record.baseURL !== 'string' ||
      typeof record.modelId !== 'string' || typeof record.wireModelId !== 'string' ||
      typeof record.providerId !== 'string' ||
      (record.apiMode !== 'chat-completions' && record.apiMode !== 'responses')
    ) return undefined;
    return normalizeExternalAPIConfig(record as ExternalAPIConfig);
  } catch {
    return undefined;
  }
}

export async function loadExternalAPIConfig(): Promise<ExternalAPIConfig | undefined> {
  const settings = await loadAISettings();
  if (settings.defaultModel?.ownerPeerId) return undefined;
  const provider = settings.providers.find(item => item.id === settings.defaultModel?.providerId);
  const model = provider?.models.find(item => item.id === settings.defaultModel?.modelId);
  return provider && model
    ? normalizeExternalAPIConfig({
      apiKey: provider.apiKey,
      baseURL: provider.baseURL,
      providerId: provider.id,
      modelId: model.id,
      wireModelId: model.wireModelId,
      apiMode: model.apiMode,
    })
    : undefined;
}

export async function saveExternalAPIConfig(config: ExternalAPIConfig): Promise<ExternalAPIConfig> {
  const normalized = normalizeExternalAPIConfig(config);
  await mutateAISettings(settings => {
    let provider = settings.providers.find(item => item.id === normalized.providerId);
    if (!provider) {
      provider = { id: normalized.providerId, name: normalized.providerId, apiKey: normalized.apiKey, baseURL: normalized.baseURL, models: [] };
      settings.providers.push(provider);
    }
    provider.apiKey = normalized.apiKey;
    provider.baseURL = normalized.baseURL;
    const existing = provider.models.find(item => item.id === normalized.modelId);
    const model = { id: normalized.modelId, name: existing?.name ?? normalized.modelId, wireModelId: normalized.wireModelId, apiMode: normalized.apiMode };
    if (existing) Object.assign(existing, model);
    else provider.models.push(model);
    settings.defaultModel = { providerId: normalized.providerId, modelId: normalized.modelId };
  });
  return normalized;
}

export async function clearExternalAPIConfig(): Promise<void> {
  await withSettingsStorage(async () => {
    const stored = await readStoredSettings();
    await deleteCredential(stored?.providers.flatMap(provider => provider.credentialKeys) ?? []);
    await aiSettingsMetadataStorage.remove();
    await SecureStore.deleteItemAsync(EXTERNAL_API_CONFIG_KEY);
    await SecureStore.deleteItemAsync(AI_SETTINGS_KEY);
    listeners.forEach(listener => {
      listener();
    });
  });
}
export interface AIModel {
  id: string;
  name: string;
  wireModelId: string;
  apiMode: ExternalAPIConfig['apiMode'];
  limit?: { context?: number; input?: number; output?: number };
}
export interface AIProvider {
  id: string;
  name: string;
  baseURL: string;
  apiKey: string;
  catalogProviderId?: string;
  models: AIModel[];
}
export interface AISettings {
  version: 2;
  providers: AIProvider[];
  defaultModel?: import('memeloop/mobile').AgentModelConfig;
}
const AI_SETTINGS_KEY = 'memeloop_ai_settings_v2';
const listeners = new Set<() => void>();
let mutation: Promise<unknown> = Promise.resolve();
/** Reads share the mutation queue so old metadata and credentials remain valid for the whole read. */
function withSettingsStorage<T>(operation: () => Promise<T>): Promise<T> {
  const next = mutation.then(operation);
  mutation = next.catch(() => undefined);
  return next;
}
export function subscribeAISettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function humanName(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('external_api_config_incomplete');
  if (value.length > 512 || hasControlCharacter(value)) throw new Error('external_api_invalid_identifier');
  return value.trim();
}
function normalizeAISettings(settings: AISettings): AISettings {
  if ((settings.version as unknown) !== 2 || !Array.isArray(settings.providers)) throw new Error('external_api_config_incomplete');
  const ids = new Set<string>();
  const providers = settings.providers.map(provider => {
    if (ids.has(provider.id.trim()) || !Array.isArray(provider.models)) throw new Error('external_api_invalid_identifier');
    ids.add(provider.id.trim());
    const normalized = normalizeProviderConnection({ ...provider, providerId: provider.id });
    const modelIds = new Set<string>();
    return {
      id: normalized.providerId,
      name: humanName(provider.name),
      apiKey: normalized.apiKey,
      baseURL: normalized.baseURL,
      ...(provider.catalogProviderId ? { catalogProviderId: humanName(provider.catalogProviderId) } : {}),
      models: provider.models.map(model => {
        const route = normalizeModelRoute({ modelId: model.id, wireModelId: model.wireModelId, apiMode: model.apiMode });
        if (modelIds.has(route.modelId)) throw new Error('external_api_invalid_identifier');
        modelIds.add(route.modelId);
        const limit = Object.fromEntries((['context', 'input', 'output'] as const).flatMap(key => {
          const value = model.limit?.[key];
          if (value === undefined) return [];
          if (!Number.isSafeInteger(value) || value < 1) throw new Error('external_api_invalid_model_limit');
          return [[key, value]];
        }));
        return {
          id: route.modelId,
          name: humanName(model.name),
          wireModelId: route.wireModelId,
          apiMode: route.apiMode,
          ...(Object.keys(limit).length ? { limit } : {}),
        };
      }),
    };
  });
  const selected = settings.defaultModel;
  if (selected && !selected.ownerPeerId && !providers.some(provider => provider.id === selected.providerId && provider.models.some(model => model.id === selected.modelId))) {
    throw new Error('external_api_config_incomplete');
  }
  return { version: 2, providers, ...(selected ? { defaultModel: { ...selected } } : {}) };
}
interface StoredAISettings {
  version: 3;
  providers: (Omit<AIProvider, 'apiKey'> & { credentialKeys: string[] })[];
  defaultModel?: AISettings['defaultModel'];
}
async function readStoredSettings(): Promise<StoredAISettings | undefined> {
  const text = await aiSettingsMetadataStorage.read();
  if (text === null) return undefined;
  const value = JSON.parse(text) as StoredAISettings;
  if ((value.version as unknown) !== 3 || !Array.isArray(value.providers)) throw new Error('external_api_config_incomplete');
  for (const provider of value.providers) {
    if (!Array.isArray(provider.credentialKeys) || !provider.credentialKeys.every(key => typeof key === 'string' && /^memeloop_ai_credential_[a-zA-Z0-9_-]+_[0-9]+$/.test(key))) {
      throw new Error('external_api_config_incomplete');
    }
  }
  return value;
}
async function persistAISettings(settings: AISettings, previous: StoredAISettings | undefined, previousKeys: Map<string, string>): Promise<void> {
  const stored: StoredAISettings = { version: 3, providers: [], ...(settings.defaultModel ? { defaultModel: settings.defaultModel } : {}) };
  const created: string[] = [];
  try {
    for (const { apiKey, ...provider } of settings.providers) {
      const existing = previous?.providers.find(item => item.id === provider.id);
      const unchanged = existing && previousKeys.get(provider.id) === apiKey;
      const credentialKeys = unchanged ? existing.credentialKeys : await writeCredential(apiKey);
      if (!unchanged) created.push(...credentialKeys);
      stored.providers.push({ ...provider, credentialKeys });
    }
    await aiSettingsMetadataStorage.write(JSON.stringify(stored));
  } catch (error) {
    await deleteCredential(created).catch(() => undefined);
    throw error;
  }
  const retained = new Set(stored.providers.flatMap(provider => provider.credentialKeys));
  const obsolete = previous?.providers.flatMap(provider => provider.credentialKeys).filter(key => !retained.has(key)) ?? [];
  // Cleanup cannot turn a committed save into a reported failure, and never removes reused credentials.
  await deleteCredential(obsolete).catch(() => undefined);
  if (!previous) {
    await SecureStore.deleteItemAsync(AI_SETTINGS_KEY).catch(() => undefined);
    await SecureStore.deleteItemAsync(EXTERNAL_API_CONFIG_KEY).catch(() => undefined);
  }
}
export function loadAISettings(): Promise<AISettings> {
  return withSettingsStorage(async () => loadAISettingsUnlocked(await readStoredSettings()));
}
async function loadAISettingsUnlocked(metadata: StoredAISettings | undefined): Promise<AISettings> {
  if (metadata) {
    const providers = await Promise.all(metadata.providers.map(async ({ credentialKeys, ...provider }) => {
      return { ...provider, apiKey: await readCredential(credentialKeys) };
    }));
    return normalizeAISettings({ version: 2, providers, ...(metadata.defaultModel ? { defaultModel: metadata.defaultModel } : {}) });
  }
  const stored = await SecureStore.getItemAsync(AI_SETTINGS_KEY);
  if (stored !== null) return normalizeAISettings(JSON.parse(stored) as AISettings);
  const legacy = parseExternalAPIConfig(await SecureStore.getItemAsync(EXTERNAL_API_CONFIG_KEY));
  if (!legacy) return { version: 2, providers: [] };
  return {
    version: 2,
    providers: [{
      id: legacy.providerId,
      name: legacy.providerId,
      baseURL: legacy.baseURL,
      apiKey: legacy.apiKey,
      models: [{ id: legacy.modelId, name: legacy.modelId, wireModelId: legacy.wireModelId, apiMode: legacy.apiMode }],
    }],
    defaultModel: { providerId: legacy.providerId, modelId: legacy.modelId },
  };
}
function mutateAISettings(update: (settings: AISettings) => void): Promise<AISettings> {
  return withSettingsStorage(async () => {
    const previous = await readStoredSettings();
    const settings = await loadAISettingsUnlocked(previous);
    const previousKeys = new Map(settings.providers.map(provider => [provider.id, provider.apiKey]));
    update(settings);
    const normalized = normalizeAISettings(settings);
    await persistAISettings(normalized, previous, previousKeys);
    listeners.forEach(listener => {
      listener();
    });
    return normalized;
  });
}
export function saveAIProvider(input: Omit<AIProvider, 'id' | 'models'> & { id?: string }): Promise<AISettings> {
  return mutateAISettings(settings => {
    const existing = settings.providers.find(provider => provider.id === input.id);
    if (input.id && !existing) throw new Error('external_api_config_incomplete');
    if (existing) Object.assign(existing, input);
    else settings.providers.push({ ...input, id: createSecureDurableId('provider').replace(':', '-'), models: [] });
  });
}
export function saveAIModel(providerId: string, input: Omit<AIModel, 'id'> & { id?: string }): Promise<AISettings> {
  return mutateAISettings(settings => {
    const provider = settings.providers.find(item => item.id === providerId);
    if (!provider) throw new Error('external_api_config_incomplete');
    const existing = provider.models.find(model => model.id === input.id);
    if (input.id && !existing) throw new Error('external_api_config_incomplete');
    const model = { ...input, id: existing?.id ?? createSecureDurableId('model').replace(':', '-') };
    if (existing) Object.assign(existing, model);
    else provider.models.push(model);
    if (!settings.defaultModel) settings.defaultModel = { providerId, modelId: model.id };
  });
}
export function setDefaultAIModel(providerId: string, modelId: string, ownerPeerId?: string, parameters?: import('memeloop/mobile').AgentModelParameters): Promise<AISettings> {
  return mutateAISettings(settings => {
    settings.defaultModel = { providerId, modelId, ...(ownerPeerId && { ownerPeerId }), ...(parameters && { parameters }) };
  });
}
export function removeAIProvider(providerId: string): Promise<AISettings> {
  return mutateAISettings(settings => {
    settings.providers = settings.providers.filter(provider => provider.id !== providerId);
    if (!settings.defaultModel?.ownerPeerId && settings.defaultModel?.providerId === providerId) delete settings.defaultModel;
  });
}
export function removeAIModel(providerId: string, modelId: string): Promise<AISettings> {
  return mutateAISettings(settings => {
    const provider = settings.providers.find(item => item.id === providerId);
    if (provider) provider.models = provider.models.filter(model => model.id !== modelId);
    if (!settings.defaultModel?.ownerPeerId && settings.defaultModel?.providerId === providerId && settings.defaultModel.modelId === modelId) delete settings.defaultModel;
  });
}
