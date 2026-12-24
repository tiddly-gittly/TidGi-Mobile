import type { ConversationMeta } from 'memeloop';
import { conversationLifecycleChange } from 'memeloop/mobile';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, ScrollView, StyleSheet, View } from 'react-native';
import { Button, Dialog, IconButton, List, Portal } from 'react-native-paper';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { createSecureDurableId } from '../../services/SecureIdService';
import { MobileConversationDirectoryController } from './conversationDirectory';

const styles = StyleSheet.create({
  historyScroll: { maxHeight: '70%' },
  row: { flexDirection: 'row', alignItems: 'center' },
  summary: { flex: 1 },
});

interface Props {
  conversationId: string;
  localPeerId: string;
  directoryController: MobileConversationDirectoryController;
  onSelect: (id: string) => void;
  onDismiss: () => void;
}

export function ConversationHistoryDialog({ conversationId, localPeerId, directoryController, onSelect, onDismiss }: Props) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const directory = useSyncExternalStore(directoryController.subscribe, directoryController.getSnapshot);
  const [trash, setTrash] = useState(false);
  const trashController = useMemo(() => new MobileConversationDirectoryController(mobileAgentStorage, 'trash'), []);
  const bin = useSyncExternalStore(trashController.subscribe, trashController.getSnapshot, trashController.getSnapshot);
  const changeState = async (item: ConversationMeta, state: 'active' | 'trash' | 'purged') => {
    setFailed(false);
    try {
      const current = await mobileAgentStorage.getConversationMeta(item.conversationId);
      if (!current) return;
      await mobileAgentStorage.appendLocalEvent(conversationLifecycleChange(current, state, localPeerId, createSecureDurableId('state')));
    } catch {
      setFailed(true);
    }
  };
  const history = trash ? bin : directory;
  const historyController = trash ? trashController : directoryController;
  useEffect(() => {
    if (trash && !trashController.getSnapshot().revision) void trashController.start();
  }, [trash, trashController]);
  useEffect(() => () => {
    trashController.dispose();
  }, [trashController]);
  return (
    <Portal>
      <Dialog visible onDismiss={onDismiss}>
        <Dialog.Title>{t(trash ? 'AgentChat.Trash' : 'AgentChat.Conversations')}</Dialog.Title>
        <Button
          icon={trash ? 'history' : 'delete-outline'}
          onPress={() => {
            setTrash(!trash);
          }}
        >
          {t(trash ? 'AgentChat.Conversations' : 'AgentChat.Trash')}
        </Button>
        <Dialog.ScrollArea style={styles.historyScroll}>
          <ScrollView keyboardShouldPersistTaps='handled'>
            {history.hasMoreNewer && (
              <Button
                loading={history.loadingNewer}
                disabled={history.loadingNewer || history.loadingOlder}
                onPress={() => {
                  void historyController.loadNewer();
                }}
              >
                {t('AgentChat.LoadNewerConversations')}
              </Button>
            )}
            {history.items.map(conversation => (
              <View key={conversation.conversationId} style={styles.row}>
                <List.Item
                  style={styles.summary}
                  title={!conversation.title || conversation.title === 'memeloop:general-assistant' ? t('AgentChat.NewConversationTitle') : conversation.title}
                  titleNumberOfLines={2}
                  description={conversation.lastMessagePreview || undefined}
                  descriptionNumberOfLines={1}
                  left={conversation.conversationId === conversationId ? props => <List.Icon {...props} icon='chat' /> : undefined}
                  onPress={trash ? undefined : () => {
                    onSelect(conversation.conversationId);
                    onDismiss();
                  }}
                />
                {trash && (
                  <IconButton
                    icon='restore'
                    accessibilityLabel={t('AgentChat.Restore')}
                    onPress={() => void changeState(conversation, 'active')}
                  />
                )}
                <IconButton
                  icon={trash ? 'delete-forever' : 'delete-outline'}
                  accessibilityLabel={t(trash ? 'AgentChat.Purge' : 'AgentChat.MoveToTrash')}
                  onPress={() => {
                    if (!trash) {
                      void changeState(conversation, 'trash');
                      return;
                    }
                    Alert.alert(t('AgentChat.Purge'), t('AgentChat.ConfirmPurge'), [
                      { text: t('AgentChat.CancelPurge'), style: 'cancel' },
                      { text: t('AgentChat.Purge'), style: 'destructive', onPress: () => void changeState(conversation, 'purged') },
                    ]);
                  }}
                />
              </View>
            ))}
            {history.hasMoreOlder && (
              <Button
                loading={history.loadingOlder}
                disabled={history.loadingNewer || history.loadingOlder}
                onPress={() => {
                  void historyController.loadOlder();
                }}
              >
                {t('AgentChat.LoadOlderConversations')}
              </Button>
            )}
            {(failed || history.error) && (
              <Button
                onPress={() => {
                  setFailed(false);
                  void historyController.refresh();
                }}
              >
                {t('AgentChat.RetryConversations')}
              </Button>
            )}
          </ScrollView>
        </Dialog.ScrollArea>
        <Dialog.Actions>
          <Button onPress={onDismiss}>
            {t('AgentChat.Close')}
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}
