import type { AISettings } from '../../ExternalAPIService/config';
const mockListActive = jest.fn<Promise<{ items: Array<{ conversationId: string }> }>, [string]>();
const mockActiveRuns = jest.fn<Promise<Array<{ runId: string }>>, []>();
const mockWorkflowConfig = {
  workflowSettings: { 'builtin:agent-tool-loop/default': { defaultSendMode: 'queue', threshold: 0.73 } },
  smallModel: { providerId: 'configured-provider', modelId: 'selected-model' },
};
const mockLoadConfig = jest.fn<
  Promise<
    {
      providerId: string;
      modelId: string;
      wireModelId: string;
      apiMode: string;
      baseURL: string;
      apiKey: string;
    } | null
  >,
  []
>();
const mockLoadSettings = jest.fn<Promise<AISettings>, []>();
const mockInitializeService = jest.fn<undefined, [string]>();
const mockRuntimeConstructor = jest.fn<undefined, unknown[]>();
const mockResponsesModel = jest.fn((modelId: string) => ({ modelId }));
const mockChatModel = jest.fn((modelId: string) => ({ modelId }));
const mockProviderFactory = jest.fn((options: { name: string }) => ({ name: options.name, options }));

jest.mock('@ai-sdk/openai', () => ({ createOpenAI: () => ({ responses: mockResponsesModel, chat: mockChatModel }) }));
jest.mock('memeloop/mobile', () => ({
  AgentRunFailure: class extends Error {},
  createMissingProviderSettingAgentRunError: () => 'provider key required',
}));
jest.mock('memeloop/mobile/providers', () => ({ createFetchLLMProvider: (options: { name: string }) => mockProviderFactory(options) }));
jest.mock('../../../store/config', () => ({ useConfigStore: { getState: () => mockWorkflowConfig } }));
jest.mock('../../AgentStorageService', () => ({
  mobileAgentStorage: { goals: { listActive: (peerId: string) => mockListActive(peerId) }, listActive: () => mockActiveRuns() },
}));
jest.mock('../../DeviceNetworkService', () => ({ deviceNetworkService: { getLocalIdentity: () => Promise.resolve({ peerId: 'phone-peer' }) } }));
jest.mock('../../ExternalAPIService/config', () => ({ loadExternalAPIConfig: () => mockLoadConfig(), loadAISettings: () => mockLoadSettings() }));
jest.mock(
  '../../ModelCatalogService',
  () => ({ loadCachedModelCatalog: () => Promise.resolve(jest.requireActual<typeof import('memeloop/model-catalog')>('memeloop/model-catalog').EMBEDDED_MODEL_CATALOG) }),
);
jest.mock('../../SecureIdService', () => ({ createSecureDurableId: () => 'test-id' }));
jest.mock('..', () => ({
  MobileAgentLoopService: function(...arguments_: unknown[]) {
    mockRuntimeConstructor(...arguments_);
  },
  getMobileAgentLoopService: (identity: string, create: () => unknown) => {
    mockInitializeService(identity);
    return Promise.resolve(create());
  },
}));

import { getConfiguredMobileAgentLoopService, restoreConfiguredMobileGoals } from '../configuredRuntime';
import { localModelAccounts } from '../localModelAccounts';

describe('configured mobile goal startup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListActive.mockResolvedValue({ items: [] });
    mockActiveRuns.mockResolvedValue([]);
    mockLoadSettings.mockResolvedValue({
      version: 2,
      providers: [{
        id: 'configured-provider',
        name: 'Configured',
        apiKey: 'configured-key',
        baseURL: 'https://provider.example/v1',
        models: [{ id: 'selected-model', name: 'Selected', wireModelId: 'provider-model', apiMode: 'responses' }],
      }],
      defaultModel: { providerId: 'configured-provider', modelId: 'selected-model' },
    });
    mockLoadConfig.mockResolvedValue({
      providerId: 'configured-provider',
      modelId: 'selected-model',
      wireModelId: 'provider-model',
      apiMode: 'responses',
      baseURL: 'https://provider.example/v1',
      apiKey: 'configured-key',
    });
  });

  it('advertises only native account labels and portable routes, without key or endpoint', async () => {
    const settings = await mockLoadSettings();
    const id = 'provider-40c8c30b-bd67-417b-9108-32f4251b489f';
    settings.providers.push({ ...settings.providers[0], id, name: 'My OpenAI account', catalogProviderId: 'openai' });
    const { createDeviceModelStreamHandler, listDeviceModelAccounts } = jest.requireActual<typeof import('memeloop/mobile')>('memeloop/mobile');
    const handler = createDeviceModelStreamHandler({
      isSharedWith: peer => peer === 'desktop',
      listAccounts: () => Promise.resolve(localModelAccounts(settings)),
      resolveLocal: jest.fn(),
    });
    const frames: Uint8Array[] = [];
    const close = () => Promise.resolve();
    const directory = await listDeviceModelAccounts({
      openStream: () =>
        Promise.resolve({
          source: {
            async *[Symbol.asyncIterator]() {
              for (const frame of frames) yield await Promise.resolve(frame);
            },
          },
          sink: source =>
            handler({
              remotePeerId: 'desktop',
              stream: {
                source,
                async sink(parts) {
                  for await (const part of parts) frames.push(part);
                },
                abort: close,
                close,
              },
            }),
          abort: close,
          close,
        }),
    }, 'phone');
    expect(directory.map(account => account.providerId)).toEqual(['configured-provider', id]);
    expect(directory[1]).toMatchObject({
      providerId: id,
      catalogProvider: { id, name: 'My OpenAI account' },
      models: [{ modelId: 'selected-model', wireModelId: 'provider-model', apiMode: 'responses' }],
    });
    expect(JSON.stringify(directory)).not.toMatch(/configured-key|provider\.example|baseUrl|apiKey|secretRef/iu);
  });

  it('keeps provider startup lazy when this device has no active goals', async () => {
    await restoreConfiguredMobileGoals();
    expect(mockListActive).toHaveBeenCalledWith('phone-peer');
    expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(mockInitializeService).not.toHaveBeenCalled();
  });

  it('recovers queued sends without active goals and reads shared workflow preferences from the current configuration', async () => {
    mockActiveRuns.mockResolvedValue([{ runId: 'queued' }]);
    await restoreConfiguredMobileGoals();
    const workflow = mockRuntimeConstructor.mock.calls[0][6] as {
      getWorkflowSettings(profile: { id: string; scriptReference: { kind: 'builtin'; id: string } }): unknown;
      getSmallModel(): unknown;
    };
    expect(workflow.getWorkflowSettings({ id: 'agent', scriptReference: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } }))
      .toEqual({ defaultSendMode: 'queue', threshold: 0.73 });
    expect(workflow.getSmallModel()).toEqual(mockWorkflowConfig.smallModel);
  });

  it('initializes the singleton directly from app startup for persisted active goals', async () => {
    mockListActive.mockResolvedValue({ items: [{ conversationId: 'goal' }] });
    await restoreConfiguredMobileGoals();
    expect(mockInitializeService).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockInitializeService.mock.calls[0][0])).toEqual(['phone-peer', await mockLoadSettings()]);
    expect(mockRuntimeConstructor.mock.calls[0][1]).toBe('phone-peer');
    expect(mockRuntimeConstructor.mock.calls[0][4]).toEqual({
      apiMode: 'responses',
      modelId: 'selected-model',
      wireModelId: 'provider-model',
      providerId: 'configured-provider',
    });
    const options = mockProviderFactory.mock.calls[0][0] as unknown as { createModel: (modelId?: string) => unknown };
    options.createModel();
    expect(mockResponsesModel).toHaveBeenCalledWith('provider-model');
    options.createModel('explicit-model');
    expect(mockResponsesModel).toHaveBeenCalledWith('explicit-model');
  });

  it('routes old selections and mixed API modes independently of the new default', async () => {
    const settings = await mockLoadSettings();
    settings.providers[0].models.push({ id: 'old-model', name: 'Old', wireModelId: 'wire-old', apiMode: 'chat-completions' });
    settings.providers.push({
      id: 'other-provider',
      name: 'Other',
      baseURL: 'https://other.example/v1',
      apiKey: 'other-key',
      models: [{ id: 'selected-model', name: 'Other selected', wireModelId: 'wire-other', apiMode: 'responses' }],
    });
    await getConfiguredMobileAgentLoopService();
    const registry = mockRuntimeConstructor.mock.calls[0][5] as import('memeloop/mobile').ProviderRegistryResolver;
    expect(registry.list()).toEqual(['configured-provider', 'other-provider']);
    const old = registry.resolve('configured-provider', 'old-model');
    expect(old).toMatchObject({ modelId: 'old-model', wireModelId: 'wire-old', apiMode: 'chat-completions' });
    const factory = (old.provider as unknown as { options: { createModel: () => unknown } }).options;
    factory.createModel();
    expect(mockChatModel).toHaveBeenCalledWith('wire-old');
    expect(registry.resolve('other-provider', 'selected-model')).toMatchObject({ wireModelId: 'wire-other', apiMode: 'responses' });
    expect(() => registry.resolve('configured-provider', 'wire-old')).toThrow('mobile_agent_model_route_not_found');
    expect(() => registry.resolve('removed-provider', 'old-model')).toThrow('mobile_agent_model_route_not_found');
    const firstIdentity = mockInitializeService.mock.calls[0][0];
    settings.providers[1].apiKey = 'rotated-other-key';
    await getConfiguredMobileAgentLoopService();
    expect(mockInitializeService.mock.calls[1][0]).not.toBe(firstIdentity);
  });

  it('can restore a peer-backed conversation without local credentials, but never sends through an unconfigured provider', async () => {
    mockListActive.mockResolvedValue({ items: [{ conversationId: 'goal' }] });
    mockLoadConfig.mockResolvedValue(null);
    mockLoadSettings.mockResolvedValue({ version: 2, providers: [] });
    await restoreConfiguredMobileGoals();
    expect(mockInitializeService).toHaveBeenCalledTimes(1);
    const [provider, , , , route, registry, context] = mockRuntimeConstructor.mock.calls[0];
    expect(route).toBeNull();
    expect((registry as import('memeloop/mobile').ProviderRegistryResolver).list()).toEqual([]);
    expect((context as { resolvePeerModelRoute: unknown }).resolvePeerModelRoute).toBeInstanceOf(Function);
    expect(() => {
      (provider as { chat(): void }).chat();
    }).toThrow('provider key required');
    expect(mockProviderFactory).not.toHaveBeenCalled();
  });
});

it('preserves the selected catalog provider independently of generated account and model IDs', async () => {
  const { EMBEDDED_MODEL_CATALOG } = jest.requireActual<typeof import('memeloop/model-catalog')>('memeloop/model-catalog');
  const catalogProvider = EMBEDDED_MODEL_CATALOG.providers.find(provider => provider.models.some(model => model.reasoning));
  expect(catalogProvider).toBeDefined();
  const catalogModel = catalogProvider!.models.find(model => model.reasoning)!;
  mockRuntimeConstructor.mockClear();
  mockLoadSettings.mockResolvedValue({
    version: 2,
    providers: [{
      id: 'provider-generated',
      name: 'My account',
      apiKey: 'secret',
      baseURL: 'https://example.test/v1',
      catalogProviderId: catalogProvider!.id,
      models: [{ id: 'model-generated', name: 'My model', wireModelId: catalogModel.id, apiMode: 'responses' }],
    }],
    defaultModel: { providerId: 'provider-generated', modelId: 'model-generated' },
  });
  await getConfiguredMobileAgentLoopService();
  const registry = mockRuntimeConstructor.mock.calls[0][5] as import('../modelRoutes').MobileModelRegistry;
  expect(registry.getCatalogModel?.('provider-generated', 'model-generated')).toEqual(catalogModel);
});
