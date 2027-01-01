import type { AgentModelConfig, WorkflowSettings } from 'memeloop/mobile';
import { ColorSchemeName } from 'react-native';
import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { DEFAULT_ATTACHMENT_CACHE_MIB } from '../services/AgentStorageService/attachmentCachePolicy';
import { expoFileSystemStorage } from '../utils/expoFileSystemStorage';

export interface ConfigState {
  /** Local-device chat entry. Undefined creates a new conversation on entry. */
  defaultConversationId?: string;
  agentSplitRatio?: number;
  autoDownloadAttachments: boolean;
  attachmentCacheLimitMiB: number;
  workflowSettings: Record<string, WorkflowSettings>;
  sharedModelShortcuts: Record<string, string[]>;
  smallModel?: AgentModelConfig;
  analyticsOptOut: boolean;
  androidHardwareAcceleration?: boolean;
  /** the initial value should be undefined, so an initial true value won't immediately trigger autoOpen */
  autoOpenDefaultWiki?: boolean;
  defaultDownloadLocation?: string;
  fastImport: boolean;
  hideStatusBar?: boolean;
  keepAliveInBackground: boolean;
  preferredLanguage?: string;
  rememberLastVisitState: boolean;
  /** Save media and files as attachments using only _canonical_uri instead of embedding full content */
  saveMediaAsAttachment: boolean;
  syncInBackground: boolean;
  syncInterval: number;
  syncIntervalBackground: number;
  /** Undefined means unset, use default value. If is empty string, then means user deleted the default value, then don't set the tag. */
  tagForSharedContent?: string;
  theme: ColorSchemeName | 'default';
  translucentStatusBar?: boolean;
  userName: string;
}
const defaultConfig: ConfigState = {
  defaultConversationId: undefined,
  agentSplitRatio: undefined,
  autoDownloadAttachments: false,
  attachmentCacheLimitMiB: DEFAULT_ATTACHMENT_CACHE_MIB,
  workflowSettings: {},
  sharedModelShortcuts: {},
  smallModel: undefined,
  analyticsOptOut: false,
  androidHardwareAcceleration: true,
  autoOpenDefaultWiki: undefined,
  fastImport: true,
  hideStatusBar: false,
  keepAliveInBackground: true,
  preferredLanguage: undefined,
  rememberLastVisitState: true,
  saveMediaAsAttachment: true,
  syncInBackground: true,
  syncInterval: 60 * 1000,
  syncIntervalBackground: 60 * 30 * 1000,
  tagForSharedContent: undefined,
  theme: 'default',
  translucentStatusBar: false,
  userName: '',
};
const configKeys = new Set(Object.keys(defaultConfig));
interface ConfigActions {
  set: (newConfig: Partial<ConfigState>) => void;
}

export const useConfigStore = create<ConfigState & ConfigActions>()(
  immer(devtools(
    persist(
      (set) => ({
        ...defaultConfig,
        set: (newConfig) => {
          set((state) => {
            const acceptedEntries = Object.entries(newConfig).filter(([key]) => configKeys.has(key));
            Object.assign(state, Object.fromEntries(acceptedEntries));
          });
        },
      }),
      {
        name: 'config-storage',
        storage: expoFileSystemStorage,
      },
    ),
  )),
);
