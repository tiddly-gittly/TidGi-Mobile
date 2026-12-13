import type { ConfigFocusTarget } from './focus';

export const configDetailPages = {
  'device-network': { titleKey: 'Preference.DeviceNetwork', descriptionKey: 'Preference.DevicePairingSummary', icon: 'devices' },
  'external-api': { titleKey: 'Preference.ExternalAPI', descriptionKey: 'Preference.AIProvidersSummary', icon: 'key-outline' },
  models: { titleKey: 'Preference.ModelSettings', descriptionKey: 'Preference.AIModelsSummary', icon: 'tune-variant' },
  workflows: { titleKey: 'Workflow.Title', descriptionKey: 'Workflow.Description', icon: 'source-branch' },
} as const;

export type ConfigDetailPage = keyof typeof configDetailPages;
export type ConfigDetailParameters = Pick<ConfigFocusTarget, 'providerId' | 'modelId'> & { page: ConfigDetailPage; focusField?: ConfigFocusTarget['field'] };
