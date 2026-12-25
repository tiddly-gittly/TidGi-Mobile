import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { Button, Dialog, List, Portal, Switch, Text, TextInput } from 'react-native-paper';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { useConfigStore } from '../../../store/config';

const styles = StyleSheet.create({ panel: { gap: 8 } });

export function AttachmentCacheSettings() {
  const { t } = useTranslation();
  const enabled = useConfigStore(state => state.autoDownloadAttachments);
  const limit = useConfigStore(state => state.attachmentCacheLimitMiB);
  const set = useConfigStore(state => state.set);
  const [input, setInput] = useState(String(limit));
  const [status, setStatus] = useState<'confirming' | 'busy' | 'error' | 'cleared'>();
  const clearPending = useRef(false);
  const valid = /^[1-9]\d*$/u.test(input) && Number.isSafeInteger(Number(input) * 1024 ** 2);
  const busy = status === 'busy' || status === 'confirming';
  const apply = async (mib: number) => {
    setStatus('busy');
    try {
      await mobileAgentStorage.attachmentCache.resize(mib * 1024 ** 2);
      if (mib) set({ attachmentCacheLimitMiB: mib });
      setStatus(mib ? undefined : 'cleared');
    } catch {
      setStatus('error');
    }
  };
  const finishClear = (confirmed: boolean) => {
    // Consume the request synchronously, even if two taps arrive before React renders.
    if (!clearPending.current) return;
    clearPending.current = false;
    if (confirmed) return apply(0);
    setStatus(undefined);
  };
  return (
    <View style={styles.panel}>
      <Text variant='titleMedium'>{t('AttachmentCache.Title')}</Text>
      <List.Item
        title={t('AttachmentCache.Automatic')}
        titleNumberOfLines={3}
        right={() => (
          <Switch
            accessibilityLabel={t('AttachmentCache.Automatic')}
            value={enabled}
            onValueChange={value => {
              set({ autoDownloadAttachments: value });
            }}
          />
        )}
      />
      <Text>{t('AttachmentCache.Description')}</Text>
      <TextInput
        label={t('AttachmentCache.Limit')}
        keyboardType='number-pad'
        value={input}
        editable={!busy}
        error={!valid}
        onChangeText={value => {
          setInput(value);
          setStatus(undefined);
        }}
      />
      {!valid && <Text accessibilityRole='alert'>{t('AttachmentCache.Invalid')}</Text>}
      {input !== String(limit) && <Button disabled={busy || !valid} onPress={() => apply(Number(input))}>{t('Common.Save')}</Button>}
      <Button
        testID='attachment-cache-clear'
        accessibilityLabel={t('AttachmentCache.Clear')}
        mode='outlined'
        disabled={busy}
        onPress={() => {
          clearPending.current = true;
          setStatus('confirming');
        }}
      >
        {t('AttachmentCache.Clear')}
      </Button>
      <Portal>
        <Dialog testID='attachment-cache-clear-dialog' visible={status === 'confirming'} onDismiss={() => finishClear(false)}>
          <Dialog.Title>{t('AttachmentCache.Clear')}</Dialog.Title>
          <Dialog.Content>
            <Text>{t('AttachmentCache.ClearDescription')}</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button testID='attachment-cache-clear-cancel' accessibilityLabel={t('Common.Cancel')} onPress={() => finishClear(false)}>
              {t('Common.Cancel')}
            </Button>
            <Button testID='attachment-cache-clear-confirm' accessibilityLabel={t('AttachmentCache.ConfirmClear')} onPress={() => finishClear(true)}>
              {t('AttachmentCache.ConfirmClear')}
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      {status === 'cleared' && <Text accessibilityLiveRegion='polite'>{t('AttachmentCache.Cleared')}</Text>}
      {status === 'error' && <Text accessibilityRole='alert'>{t('AttachmentCache.Error')}</Text>}
    </View>
  );
}
