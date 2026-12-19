jest.mock('../../SecureIdService', () => {
  let credential = 0;
  return { createSecureDurableId: jest.fn((namespace: string) => namespace + ':generated' + (namespace === 'credential' ? String(++credential) : '')) };
});
const mockValues = new Map<string, string>();
let mockMetadataWriteFailure = false;
const mockCredentialWrites: string[] = [];
const mockCredentialDeletes: string[] = [];
let mockCredentialReadGate: Promise<void> | undefined;
let mockCredentialReadStarted: (() => void) | undefined;
jest.mock('../settingsStorage', () => ({
  aiSettingsMetadataStorage: {
    read: () => Promise.resolve(mockValues.get('metadata') ?? null),
    write: (value: string) => {
      if (mockMetadataWriteFailure) throw new Error('write_failed');
      mockValues.set('metadata', value);
    },
    remove: () => {
      mockValues.delete('metadata');
    },
  },
}));

jest.mock('expo-secure-store', () => ({
  deleteItemAsync: (key: string) => {
    if (key.startsWith('memeloop_ai_credential_')) mockCredentialDeletes.push(key);
    return Promise.resolve(mockValues.delete(key));
  },
  getItemAsync: (key: string) => {
    if (key.startsWith('memeloop_ai_credential_') && mockCredentialReadGate) {
      mockCredentialReadStarted?.();
      return mockCredentialReadGate.then(() => mockValues.get(key) ?? null);
    }
    return Promise.resolve(mockValues.get(key) ?? null);
  },
  setItemAsync: (key: string, value: string) => {
    if (key.startsWith('memeloop_ai_credential_')) mockCredentialWrites.push(key);
    mockValues.set(key, value);
    return Promise.resolve();
  },
}));

import { clearExternalAPIConfig, loadExternalAPIConfig, normalizeExternalAPIConfig, saveExternalAPIConfig } from '../config';

describe('Mobile External API configuration', () => {
  beforeEach(() => {
    mockValues.clear();
  });

  it('persists an explicit provider/model/API mode without model-name inference', async () => {
    await saveExternalAPIConfig({
      apiKey: ' secret ',
      apiMode: 'responses',
      baseURL: 'https://cpa.k3s.onetwo.website',
      modelId: 'gpt-5.6-sol',
      wireModelId: 'gpt-5.6-sol',
      providerId: 'cpa',
    });
    await expect(loadExternalAPIConfig()).resolves.toEqual({
      apiKey: 'secret',
      apiMode: 'responses',
      baseURL: 'https://cpa.k3s.onetwo.website/v1',
      modelId: 'gpt-5.6-sol',
      wireModelId: 'gpt-5.6-sol',
      providerId: 'cpa',
    });
    await clearExternalAPIConfig();
    await expect(loadExternalAPIConfig()).resolves.toBeUndefined();
  });

  it('keeps DeepSeek/Kimi Chat Completions explicit and rejects unsafe URLs', () => {
    expect(
      normalizeExternalAPIConfig({
        apiKey: 'secret',
        apiMode: 'chat-completions',
        baseURL: 'https://cpa.k3s.onetwo.website/v1',
        modelId: 'westlake/deepseek',
        wireModelId: 'westlake/deepseek',
        providerId: 'cpa',
      }).apiMode,
    ).toBe('chat-completions');
    expect(() =>
      normalizeExternalAPIConfig({
        apiKey: 'secret',
        apiMode: 'responses',
        baseURL: 'http://public.example.test',
        modelId: 'gpt-5.6-sol',
        wireModelId: 'gpt-5.6-sol',
        providerId: 'cpa',
      })
    ).toThrow('external_api_invalid_url');
  });

  it('keeps logical and wire model identifiers as an explicit canonical route', async () => {
    await saveExternalAPIConfig({
      apiKey: 'secret',
      apiMode: 'responses',
      baseURL: 'https://cpa.k3s.onetwo.website',
      modelId: 'reasoning',
      wireModelId: 'vendor/reasoning-v7',
      providerId: 'cpa',
    });

    await expect(loadExternalAPIConfig()).resolves.toMatchObject({
      modelId: 'reasoning',
      wireModelId: 'vendor/reasoning-v7',
    });
  });

  it('fails closed for persisted configurations without a wire model route', async () => {
    mockValues.set(
      'memeloop_external_api_config_v1',
      JSON.stringify({
        apiKey: 'secret',
        apiMode: 'responses',
        baseURL: 'https://cpa.k3s.onetwo.website',
        modelId: 'reasoning',
        providerId: 'cpa',
      }),
    );

    await expect(loadExternalAPIConfig()).resolves.toBeUndefined();
  });

  it('rejects invalid runtime API modes and bounded provider identifiers at the storage boundary', () => {
    const valid = {
      apiKey: 'secret',
      apiMode: 'responses' as const,
      baseURL: 'https://cpa.k3s.onetwo.website',
      modelId: 'gpt-5.6-sol',
      wireModelId: 'gpt-5.6-sol',
      providerId: 'cpa',
    };
    expect(() => normalizeExternalAPIConfig({ ...valid, apiMode: 'inferred' } as never))
      .toThrow('external_api_invalid_api_mode');
    expect(() => normalizeExternalAPIConfig({ ...valid, providerId: `cpa\n${'x'.repeat(10)}` }))
      .toThrow('external_api_invalid_identifier');
    expect(() => normalizeExternalAPIConfig({ ...valid, modelId: 'x'.repeat(513) }))
      .toThrow('external_api_config_too_large');
  });
});

import { loadAISettings, removeAIModel, removeAIProvider, saveAIModel, saveAIProvider, setDefaultAIModel } from '../config';

describe('named AI provider and model settings', () => {
  beforeEach(() => {
    mockValues.clear();
  });
  it('migrates legacy IDs and preserves them when names change', async () => {
    mockValues.set(
      'memeloop_external_api_config_v1',
      JSON.stringify({
        apiKey: 'secret',
        baseURL: 'https://example.test/v1',
        providerId: 'legacy-provider',
        modelId: 'legacy-model',
        wireModelId: 'vendor/model',
        apiMode: 'responses',
      }),
    );
    const migrated = await loadAISettings();
    expect(migrated.defaultModel).toEqual({ providerId: 'legacy-provider', modelId: 'legacy-model' });
    await saveAIProvider({ ...migrated.providers[0], name: 'My account' });
    await saveAIModel('legacy-provider', { ...migrated.providers[0].models[0], name: 'My reasoning model' });
    expect((await loadAISettings()).providers[0]).toMatchObject({ id: 'legacy-provider', name: 'My account', models: [{ id: 'legacy-model', name: 'My reasoning model' }] });
    expect(await loadExternalAPIConfig()).toMatchObject({ providerId: 'legacy-provider', modelId: 'legacy-model', wireModelId: 'vendor/model' });
  });
  it('generates IDs independently of human names and resolves the selected route', async () => {
    const saved = await saveAIProvider({ name: '我的账号 / Account', baseURL: 'https://example.test', apiKey: 'secret' });
    const providerId = saved.providers[0].id;
    expect(providerId).toBe('provider-generated');
    await saveAIModel(providerId, { name: 'Friendly model', wireModelId: 'vendor/model-v2', apiMode: 'responses' });
    expect(await loadExternalAPIConfig()).toMatchObject({ providerId, modelId: 'model-generated', wireModelId: 'vendor/model-v2', apiMode: 'responses' });
    await expect(setDefaultAIModel(providerId, 'missing')).rejects.toThrow();
    await removeAIModel(providerId, 'model-generated');
    expect(await loadExternalAPIConfig()).toBeUndefined();
  });
  it('keeps a shared default when a matching local route is removed', async () => {
    await saveExternalAPIConfig({ apiKey: 'secret', baseURL: 'https://example.test', providerId: 'same', modelId: 'same-model', wireModelId: 'wire', apiMode: 'responses' });
    await setDefaultAIModel('same', 'same-model', 'desktop');
    expect(await loadExternalAPIConfig()).toBeUndefined();
    await removeAIModel('same', 'same-model');
    await removeAIProvider('same');
    expect((await loadAISettings()).defaultModel).toEqual({ ownerPeerId: 'desktop', providerId: 'same', modelId: 'same-model' });
  });

  it('serializes concurrent edits and does not resurrect deleted legacy defaults', async () => {
    await saveExternalAPIConfig({ apiKey: 'secret', baseURL: 'https://example.test', providerId: 'old', modelId: 'old-model', wireModelId: 'wire', apiMode: 'chat-completions' });
    await Promise.all([
      saveAIProvider({ id: 'old', name: 'Renamed', baseURL: 'https://example.test', apiKey: 'new-secret' }),
      saveAIModel('old', { id: 'old-model', name: 'Renamed model', wireModelId: 'new-wire', apiMode: 'responses' }),
    ]);
    expect(await loadExternalAPIConfig()).toMatchObject({ apiKey: 'new-secret', wireModelId: 'new-wire' });
    await removeAIProvider('old');
    expect(await loadExternalAPIConfig()).toBeUndefined();
    await clearExternalAPIConfig();
    expect(mockValues.size).toBe(0);
  });
});

it('keeps metadata credential-free and all SecureStore entries below its byte limit', async () => {
  mockValues.clear();
  const apiKey = '密'.repeat(2000);
  await saveExternalAPIConfig({ apiKey, baseURL: 'https://example.test', providerId: 'provider', modelId: 'model', wireModelId: 'wire', apiMode: 'responses' });
  const metadata = mockValues.get('metadata')!;
  expect(metadata).not.toContain('密');
  expect(metadata).not.toContain('apiKey');
  for (const [key, value] of mockValues) if (key !== 'metadata') expect(new TextEncoder().encode(value).byteLength).toBeLessThanOrEqual(1800);
  expect((await loadExternalAPIConfig())?.apiKey).toBe(apiKey);
  const before = new Map(mockValues);
  mockMetadataWriteFailure = true;
  try {
    await expect(saveAIProvider({ id: 'provider', name: 'Changed', baseURL: 'https://example.test', apiKey: 'new-secret' })).rejects.toThrow('write_failed');
  } finally {
    mockMetadataWriteFailure = false;
  }
  expect(mockValues).toEqual(before);
  expect((await loadExternalAPIConfig())?.apiKey).toBe(apiKey);
  await clearExternalAPIConfig();
  expect(mockValues.size).toBe(0);
});

it('loads catalogs beyond the previous artificial provider and model count limits', async () => {
  mockValues.clear();
  mockValues.set(
    'memeloop_ai_settings_v2',
    JSON.stringify({
      version: 2,
      providers: Array.from({ length: 101 }, (_, index) => ({
        id: 'provider-' + String(index),
        name: 'Account',
        apiKey: 'secret',
        baseURL: 'https://example.test/v1',
        models: index ? [] : Array.from({ length: 501 }, (_, model) => ({ id: 'model-' + String(model), name: 'Model', wireModelId: 'wire', apiMode: 'responses' })),
      })),
    }),
  );
  const settings = await loadAISettings();
  expect(settings.providers).toHaveLength(101);
  expect(settings.providers[0].models).toHaveLength(501);
  await saveAIProvider({ ...settings.providers[0], name: 'Renamed' });
  expect((await loadAISettings()).providers[0].models).toHaveLength(501);
  expect(mockValues.has('memeloop_ai_settings_v2')).toBe(false);
});

it('keeps catalog capabilities after saving generated account/model IDs and supports custom exact wire models', async () => {
  mockValues.clear();
  const { EMBEDDED_MODEL_CATALOG } = jest.requireActual<typeof import('memeloop/model-catalog')>('memeloop/model-catalog');
  const { createMobileModelRegistry } = jest.requireActual<typeof import('../../AgentLoopService/modelRoutes')>('../../AgentLoopService/modelRoutes');
  const catalogProvider = EMBEDDED_MODEL_CATALOG.providers.find(provider => provider.models.some(model => model.reasoning))!;
  const catalogModel = catalogProvider.models.find(model => model.reasoning)!;
  await saveAIProvider({ name: 'Personal preset', apiKey: 'secret', baseURL: 'https://example.test/v1', catalogProviderId: catalogProvider.id });
  const accountId = (await loadAISettings()).providers[0].id;
  await saveAIModel(accountId, { name: 'Reasoning model', wireModelId: catalogModel.id, apiMode: 'responses' });
  const saved = (await loadAISettings()).providers[0];
  expect(saved.id).not.toBe(catalogProvider.id);
  expect(saved.models[0].id).not.toBe(catalogModel.id);
  const provider = { name: saved.id, chat: async function*() {} };
  const route = { providerId: saved.id, modelId: saved.models[0].id, wireModelId: saved.models[0].wireModelId, apiMode: saved.models[0].apiMode };
  const registry = createMobileModelRegistry([{ provider, route, catalogProviderId: saved.catalogProviderId }]);
  expect(registry.getCatalogModel?.(saved.id, saved.models[0].id)).toEqual(catalogModel);
  expect(createMobileModelRegistry([{ provider, route }]).getCatalogModel?.(saved.id, saved.models[0].id)?.id).toBe(catalogModel.id);
  expect(createMobileModelRegistry([{ provider, route: { ...route, wireModelId: 'unknown-model-not-in-catalog' } }]).getCatalogModel?.(saved.id, route.modelId)).toBeUndefined();
});

it('reuses unchanged credentials without writes and serializes a read against key rotation', async () => {
  mockValues.clear();
  const config = { apiKey: 'first-secret', baseURL: 'https://example.test', providerId: 'first', modelId: 'model', wireModelId: 'wire', apiMode: 'responses' as const };
  await saveExternalAPIConfig(config);
  await saveExternalAPIConfig({ ...config, providerId: 'second', apiKey: 'second-secret' });
  mockCredentialWrites.length = 0;
  mockCredentialDeletes.length = 0;
  await setDefaultAIModel('first', 'model');
  await saveAIModel('first', { id: 'model', name: 'Renamed model', wireModelId: 'updated-wire', apiMode: 'responses' });
  expect(mockCredentialWrites).toHaveLength(0);
  expect(mockCredentialDeletes).toHaveLength(0);
  let releaseRead!: () => void;
  const started = new Promise<void>(resolve => {
    mockCredentialReadStarted = resolve;
  });
  mockCredentialReadGate = new Promise<void>(resolve => {
    releaseRead = resolve;
  });
  const reading = loadAISettings();
  await started;
  const saving = saveAIProvider({ id: 'first', name: 'First', baseURL: config.baseURL, apiKey: 'rotated-secret' });
  await Promise.resolve();
  expect(mockCredentialWrites).toHaveLength(0);
  mockCredentialReadGate = undefined;
  mockCredentialReadStarted = undefined;
  releaseRead();
  expect((await reading).providers.find(provider => provider.id === 'first')?.apiKey).toBe('first-secret');
  await saving;
  expect(mockCredentialWrites).toHaveLength(1);
  expect(mockCredentialDeletes).toHaveLength(1);
  const reloaded = await loadAISettings();
  expect(reloaded.providers.find(provider => provider.id === 'first')?.apiKey).toBe('rotated-secret');
  expect(reloaded.providers.find(provider => provider.id === 'second')?.apiKey).toBe('second-secret');
});
