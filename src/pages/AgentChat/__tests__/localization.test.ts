import { createInstance } from 'i18next';

jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'ja' }] }));
jest.mock('react-native', () => ({}));
jest.mock('expo-file-system', () => ({
  Directory: jest.fn(() => ({ exists: true, create: jest.fn() })),
  File: jest.fn(() => ({ exists: false, write: jest.fn() })),
  Paths: { document: { uri: '/tmp/doc/' }, cache: { uri: '/tmp/cache/' } },
}));

import i18n, { supportedLanguages } from '../../../i18n';
import en from '../../../i18n/localization/locales/en/translation.json';
import ja from '../../../i18n/localization/locales/ja/translation.json';
import zhCN from '../../../i18n/localization/locales/zh_CN/translation.json';
import { useConfigStore } from '../../../store/config';

describe('AgentChat localization coverage', () => {
  function flattenTranslation(value: unknown, prefix = '', output: Record<string, string> = {}): Record<string, string> {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, nested] of Object.entries(value)) {
        flattenTranslation(nested, prefix ? `${prefix}.${key}` : key, output);
      }
    } else if (typeof value === 'string') {
      output[prefix] = value;
    }
    return output;
  }

  it('keeps every registered locale on the same non-empty translation-key surface', () => {
    const english = flattenTranslation(en);
    for (const [locale, translation] of [['en', en], ['ja', ja], ['zh_CN', zhCN]] as const) {
      const flattened = flattenTranslation(translation);
      expect(Object.keys(flattened).sort()).toEqual(Object.keys(english).sort());
      for (const value of Object.values(flattened)) {
        expect(value.trim()).not.toHaveLength(0);
      }
      expect(locale).toBeTruthy();
    }
  });

  it('preserves the current language when the device shortcut changes', () => {
    const change = jest.spyOn(i18n, 'changeLanguage');
    const previous = useConfigStore.getState().defaultConversationId;
    try {
      useConfigStore.setState({ defaultConversationId: 'chosen-chat' });
      expect(change).not.toHaveBeenCalled();
    } finally {
      useConfigStore.setState({ defaultConversationId: previous });
      change.mockRestore();
    }
  });

  it('registers Japanese resources in the runtime i18n instance', async () => {
    expect(supportedLanguages).toEqual(expect.arrayContaining([{ label: '日本語', value: 'ja' }]));
    await i18n.changeLanguage('ja');
    expect(i18n.hasResourceBundle('ja', 'translation')).toBe(true);
    expect(i18n.t('AgentChat.TimelineMoreResponses', { count: 2 })).toBe(ja.AgentChat.TimelineMoreResponses.replace('{{count}}', '2'));
  });

  const nativeChatLabelKeys = [
    'User',
    'Agent',
    'Waiting',
    'Working',
    'CompletedWork',
    'ToolGroup',
    'LoadedToolCalls',
    'ToolInput',
    'ToolResult',
    'ToolInputTruncated',
    'LoadDetails',
    'ReloadDetails',
    'LoadMoreDetails',
    'NoDetails',
    'Attachment',
    'AttachmentAlt',
    'OpenAttachment',
    'OpeningAttachment',
    'RetryAttachment',
    'AttachmentOpenFailed',
    'AttachmentLoadFailed',
    'DetailTruncated',
    'ExportFullMessage',
    'Close',
    'TruncatedMessage',
    'DiagnosticId',
  ] as const;
  it.each(
    [
      [zhCN, '工作流'],
      [en, 'workflow'],
      [ja, 'ワークフロー'],
    ] as const,
  )('uses consistent workflow terms for the selector, settings and device transfers', (translation, term) => {
    const { Label, Title, Builtin } = translation.Workflow;
    for (const label of [Label, Title, Builtin, translation.DeviceNetwork.SyncWorkflow]) {
      expect(label.toLowerCase()).toContain(term);
    }
  });
  const timelineLabelKeys = [
    'TimelineNavigation',
    'TimelineTurn',
    'TimelineCompacted',
    'BackToLatest',
    'TimelineSeek',
    'TimelineClose',
    'NewMessages',
    'TimelineMoreResponses',
  ] as const;
  const directoryLabelKeys = [
    'LoadNewerConversations',
    'LoadOlderConversations',
    'LoadingConversations',
    'ConversationDirectoryStatus',
  ] as const;

  it.each(
    [
      ['en', en],
      ['ja', ja],
      ['zh_CN', zhCN],
    ] as const,
  )('%s supplies every participant timeline label', (_locale, translation) => {
    expect(translation.AgentChat.TimelineMoreResponses).toContain('{{count}}');
    expect(translation.AgentChat.TimelineNavigation).not.toHaveLength(0);
    expect(translation.AgentChat.TimelineTurn).not.toHaveLength(0);
  });

  it.each(
    [
      ['en', en],
      ['ja', ja],
      ['zh_CN', zhCN],
    ] as const,
  )('%s supplies every shared native chat, timeline and directory label', (_locale, translation) => {
    for (const key of [...nativeChatLabelKeys, ...timelineLabelKeys, ...directoryLabelKeys]) {
      expect(translation.AgentChat[key]).not.toHaveLength(0);
    }
    expect(translation.AgentChat.TruncatedMessage).toContain('{{characters}}');
    expect(translation.AgentChat.DiagnosticId).toContain('{{id}}');
    expect(translation.AgentChat.Attachment).toContain('{{filename}}');
    expect(translation.AgentChat.ConversationDirectoryStatus).toContain('{{resident}}');
    expect(translation.AgentChat.ConversationDirectoryStatus).toContain('{{total}}');
  });

  it.each(
    [
      ['ja', ja],
      ['zh_CN', zhCN],
    ] as const,
  )('%s keeps the AgentChat locale contract in parity with English', (_locale, translation) => {
    expect(Object.keys(translation.AgentChat).sort()).toEqual(Object.keys(en.AgentChat).sort());
  });

  it.each(
    [
      ['en', en, 'Attachment: report.png'],
      ['zh-Hans', zhCN, '附件：report.png'],
    ] as const,
  )('%s interpolates the native attachment filename', async (locale, translation, expected) => {
    const instance = createInstance();
    await instance.init({
      fallbackLng: false,
      lng: locale,
      resources: { [locale]: { translation } },
    });

    expect(instance.t('AgentChat.Attachment', { filename: 'report.png' })).toBe(expected);
  });

  it.each(
    [
      ['en', en, '7 loaded tool calls'],
      ['zh_CN', zhCN, '已载入 7 次工具调用'],
      ['ja', ja, '読み込み済みのツール呼び出し 7 回'],
    ] as const,
  )('%s distinguishes loaded tool counts from complete groups without a fallback', async (locale, translation, expected) => {
    const instance = createInstance();
    await instance.init({ fallbackLng: false, lng: locale, resources: { [locale]: { translation } } });
    expect(instance.t('AgentChat.LoadedToolCalls', { count: 7 })).toBe(expected);
    expect(instance.t('AgentChat.BackToLatest')).toBe({ en: 'Back to latest', zh_CN: '回到最新消息', ja: '最新のメッセージに戻る' }[locale]);
    expect(instance.t('AgentChat.LoadedToolCalls', { count: 7 })).not.toBe(instance.t('AgentChat.ToolGroup', { steps: 7 }));
  });

  it('does not silently fall back to the English participant label', () => {
    expect(ja.AgentChat.TimelineMoreResponses).not.toBe(en.AgentChat.TimelineMoreResponses);
    expect(zhCN.AgentChat.TimelineMoreResponses).not.toBe(en.AgentChat.TimelineMoreResponses);
  });

  it.each(
    [
      ['en', en, 'Completed work · 3 steps', '2 tool calls'],
      ['zh_CN', zhCN, '已完成 · 3 步', '2 次工具调用'],
      ['ja', ja, '完了 · 3 ステップ', '2 回のツール呼び出し'],
    ] as const,
  )('%s renders localized work and tool counts without a fallback locale', async (locale, translation, completed, tools) => {
    const instance = createInstance();
    await instance.init({
      fallbackLng: false,
      lng: locale,
      resources: { [locale]: { translation } },
    });

    expect(instance.t('AgentChat.CompletedWork', { steps: 3 })).toBe(completed);
    expect(instance.t('AgentChat.ToolGroup', { steps: 2 })).toBe(tools);
    for (const key of ['Working', 'ToolInput', 'ToolResult', 'ToolInputTruncated', 'LoadMoreDetails'] as const) {
      expect(instance.t(`AgentChat.${key}`)).toBe(translation.AgentChat[key]);
      if (locale !== 'en') expect(translation.AgentChat[key]).not.toBe(en.AgentChat[key]);
    }
  });

  it.each(
    [
      ['en', en],
      ['ja', ja],
      ['zh_CN', zhCN],
    ] as const,
  )('%s localizes bounded-input and in-progress compaction errors', (_locale, translation) => {
    expect(translation.agent.run.error.userMessageTooLarge).toContain('{{requested}}');
    expect(translation.agent.run.error.userMessageTooLarge).toContain('{{limit}}');
    expect(translation.agent.run.error.contextCompactionPending).not.toHaveLength(0);
  });

  it.each(
    [
      ['en', en],
      ['ja', ja],
      ['zh_CN', zhCN],
    ] as const,
  )('%s supplies the complete shared scheduled-task surface', (_locale, translation) => {
    expect(translation.ScheduledTask.SourceOnline).toContain('{{executionTarget}}');
    expect(translation.ScheduledTask.SourceCached).toContain('{{executionTarget}}');
    expect(translation.ScheduledTask.ExecutionTargetUnavailable).not.toHaveLength(0);
    expect(translation.ScheduledTask.ThisPhoneEditorOnly).not.toHaveLength(0);
    for (const value of Object.values(translation.ScheduledTask)) expect(value).not.toHaveLength(0);
  });
});
