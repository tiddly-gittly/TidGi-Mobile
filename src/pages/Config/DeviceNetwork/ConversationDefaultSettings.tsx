import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Button, Dialog, List, Portal, Searchbar, Text, useTheme } from 'react-native-paper';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { mobileConversationBindings } from '../../../services/ConversationEntryService';
import { useConfigStore } from '../../../store/config';
import { MobileConversationDirectoryController } from '../../AgentChat/conversationDirectory';

export function ConversationDefaultSettings() {
  const { t } = useTranslation();
  const theme = useTheme();
  const defaultId = useConfigStore(state => state.defaultConversationId);
  const [title, setTitle] = useState<string>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Array<{ conversationId: string; title: string; lastMessagePreview?: string }>>();
  const search = query.trim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const directoryController = useMemo(() => new MobileConversationDirectoryController(mobileAgentStorage), []);
  const directory = useSyncExternalStore(directoryController.subscribe, directoryController.getSnapshot, directoryController.getSnapshot);
  useEffect(() => () => {
    directoryController.dispose();
  }, [directoryController]);
  useEffect(() => {
    setMatches(undefined);
    if (!open || !search) return;
    let active = true;
    const timer = setTimeout(() => {
      void mobileAgentStorage.searchMentionableConversations(search, 20).then(rows => {
        if (active) setMatches(rows);
      }).catch(() => {
        if (active) setError(true);
      });
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, search]);
  useEffect(() => {
    let current = true;
    setTitle(undefined);
    if (defaultId) {
      void mobileAgentStorage.getConversationMeta(defaultId).then(meta => {
        if (current) setTitle(meta?.title || t('ConversationEntry.MissingConversation'));
      }).catch(() => {
        if (current) setError(true);
      });
    }
    return () => {
      current = false;
    };
  }, [defaultId, t]);
  const select = async (id: string) => {
    setBusy(true);
    setError(false);
    try {
      await mobileConversationBindings.setDeviceDefault(id, true);
      setOpen(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View testID='conversation-default-settings' style={styles.panel}>
      <Text variant='titleMedium'>{t('ConversationEntry.DefaultConversation')}</Text>
      <Text>{t('ConversationEntry.DefaultDescription')}</Text>
      <Text testID='conversation-default-current'>{defaultId ? title ?? t('Loading') : t('ConversationEntry.CreateNewEveryTime')}</Text>
      <Button
        testID='conversation-default-choose'
        mode='outlined'
        onPress={() => {
          setOpen(true);
          setQuery('');
          setError(false);
          void directoryController.start();
        }}
      >
        {t('ConversationEntry.ChooseConversation')}
      </Button>
      {defaultId && (
        <Button
          testID='conversation-default-clear'
          disabled={busy}
          onPress={() => {
            useConfigStore.getState().set({ defaultConversationId: undefined });
          }}
        >
          {t('ConversationEntry.RestoreNewEveryTime')}
        </Button>
      )}
      {error && !open && <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>{t('ConversationEntry.Error')}</Text>}
      <Portal>
        <Dialog
          visible={open}
          onDismiss={() => {
            if (!busy) setOpen(false);
          }}
        >
          <Dialog.Title>{t('ConversationEntry.ChooseConversation')}</Dialog.Title>
          <Dialog.Content>
            <Searchbar
              placeholder={t('AISettings.Search')}
              value={query}
              maxLength={120}
              onChangeText={value => {
                setError(false);
                setQuery(value);
              }}
              loading={!!search && !matches && !error}
            />
            {error && <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>{t('ConversationEntry.Error')}</Text>}
          </Dialog.Content>
          <Dialog.ScrollArea style={styles.results}>
            <ScrollView keyboardShouldPersistTaps='handled'>
              {!search && directory.hasMoreNewer && (
                <Button
                  disabled={directory.loadingNewer || directory.loadingOlder}
                  onPress={() => {
                    void directoryController.loadNewer();
                  }}
                >
                  {t('AgentChat.LoadNewerConversations')}
                </Button>
              )}
              {(search ? matches ?? [] : directory.items).map(item => (
                <List.Item
                  key={item.conversationId}
                  title={item.title || t('AgentChat.NewConversationTitle')}
                  description={item.lastMessagePreview || undefined}
                  disabled={busy}
                  onPress={() => {
                    void select(item.conversationId);
                  }}
                />
              ))}
              {search && matches?.length === 0 && <Text>{t('AISettings.NoMatches')}</Text>}
              {!search && !directory.items.length && !directory.loadingInitial && <Text>{t('ConversationEntry.EmptyConversations')}</Text>}
              {!search && directory.hasMoreOlder && (
                <Button
                  disabled={directory.loadingNewer || directory.loadingOlder}
                  onPress={() => {
                    void directoryController.loadOlder();
                  }}
                >
                  {t('AgentChat.LoadOlderConversations')}
                </Button>
              )}
              {!search && directory.error && (
                <Button
                  onPress={() => {
                    void directoryController.refresh();
                  }}
                >
                  {t('AgentChat.RetryConversations')}
                </Button>
              )}
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button
              disabled={busy}
              onPress={() => {
                setOpen(false);
              }}
            >
              {t('AgentChat.Close')}
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}

const styles = StyleSheet.create({ panel: { gap: 8 }, results: { maxHeight: 360 } });
