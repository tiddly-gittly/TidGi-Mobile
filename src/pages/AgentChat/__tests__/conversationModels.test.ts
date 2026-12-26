import { sameModelSelection } from 'memeloop/mobile';
import type { MobileAgentStorage } from '../../../services/AgentStorageService';
import type { AISettings } from '../../../services/ExternalAPIService/config';
import { defaultConversationModel, executionModelOptions, modelOptions, saveConversationModel } from '../conversationModels';

const settings: AISettings = {
  version: 2,
  providers: [{
    id: 'common',
    name: 'Account',
    apiKey: 'private-key',
    baseURL: 'https://private.invalid',
    models: [{ id: 'model', name: 'Friendly', apiMode: 'responses', wireModelId: 'wire' }],
  }],
  defaultModel: { providerId: 'common', modelId: 'model' },
};

it('distinguishes identical routes by key holder and only persists a portable selection', async () => {
  const options = modelOptions(settings, 'phone', 'This phone', [{
    ownerPeerId: 'desk',
    ownerDisplayName: 'Studio',
    providerId: 'common',
    providerType: 'openai',
    models: [{ modelId: 'model', wireModelId: 'wire', apiMode: 'responses' }],
  }]);
  expect(options.map(item => item.source)).toEqual(['This phone · Account', 'Studio · common']);
  expect(sameModelSelection(options[0].selection, options[1].selection)).toBe(false);
  expect(JSON.stringify(options)).not.toMatch(/private-key|private\.invalid/u);
  const appendLocalEvent = jest.fn();
  const storage = {
    getConversationMeta: () => Promise.resolve({ instanceDelta: { workflowInputs: { custom: 'preserved' }, contributions: { prompts: [] } } }),
    getAgentDefinition: () => Promise.resolve(null),
    appendLocalEvent,
  } as unknown as MobileAgentStorage;
  expect(await defaultConversationModel(storage, 'custom', 'phone', () => Promise.resolve(settings))).toEqual(options[0].selection);
  const sharedSettings = { ...settings, defaultModel: options[1].selection };
  expect(await defaultConversationModel(storage, 'custom', 'phone', () => Promise.resolve(sharedSettings))).toEqual(options[1].selection);
  await saveConversationModel(storage, 'chat', 'phone', options[1].selection, 'event');
  expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
    patch: {
      instanceDelta: { workflowInputs: { custom: 'preserved' }, contributions: { prompts: [] }, modelConfig: { ownerPeerId: 'desk', providerId: 'common', modelId: 'model' } },
    },
  }));
});

it('uses only the execution host directory even for a new chat and never falls back to phone grants', async () => {
  const windows = {
    ownerPeerId: 'windows',
    ownerDisplayName: 'Windows',
    providerId: 'common',
    providerType: 'openai',
    models: [{ modelId: 'model', wireModelId: 'wire', apiMode: 'responses' as const }],
  };
  const listExecutionModels = jest.fn().mockResolvedValueOnce({ accounts: [windows] }).mockResolvedValueOnce({ accounts: [] }).mockRejectedValueOnce(new Error('offline'));
  const input = {
    conversationId: 'new-chat',
    definitionId: 'custom',
    signal: new AbortController().signal,
    localPeerId: 'phone',
    localName: 'Phone',
    loadLocal: jest.fn(() => Promise.resolve(settings)),
    listShared: jest.fn(() => Promise.resolve([windows])),
    client: { listExecutionModels },
  };
  const granted = await executionModelOptions(input);
  expect(granted.map(item => item.selection.ownerPeerId)).toEqual(['windows']);
  expect(listExecutionModels).toHaveBeenCalledWith({ conversationId: 'new-chat', definitionId: 'custom' }, { signal: input.signal });
  await expect(executionModelOptions(input)).resolves.toEqual([]);
  await expect(executionModelOptions(input)).rejects.toThrow('offline');
  expect(input.loadLocal).not.toHaveBeenCalled();
  expect(input.listShared).not.toHaveBeenCalled();
  const local = await executionModelOptions({ ...input, client: undefined });
  expect(local.map(item => item.selection.ownerPeerId)).toEqual(['phone', 'windows']);
});
