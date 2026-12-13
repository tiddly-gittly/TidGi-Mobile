import * as Haptics from 'expo-haptics';
import React, { type ComponentType, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { Button, Modal, Portal, SegmentedButtons, useTheme } from 'react-native-paper';
import { styled, ThemeProvider } from 'styled-components/native';
import BackgroundSyncStatus from '../../../components/BackgroundSync';
import { LogViewerDialog } from '../../../components/LogViewerDialog';
import { ImporterButton } from '../../../components/NavigationButtons';
import { ServerList } from '../../../components/ServerList';
import { SyncAllTextButton } from '../../../components/SyncButton';
import { defaultLanguage, detectedLanguage, supportedLanguages } from '../../../i18n';
import { useConfigStore } from '../../../store/config';
import { IServerInfo } from '../../../store/server';
import { IWikiWorkspace, useWorkspaceStore } from '../../../store/workspace';
import { isWikiWorkspace } from '../../../utils/workspaceRelations';
import { StorageLocationSettings } from '../Developer/StorageLocationSettings';
import { ServerEditModalContent } from '../ServerAndSync/ServerEditModal';

const styles = StyleSheet.create({ customItemContainer: { marginBottom: 8 } });

function SyncActionsItem() {
  return (
    <View style={styles.customItemContainer}>
      <ImporterButton />
      <SyncAllTextButton />
      <BackgroundSyncStatus />
    </View>
  );
}

function StorageLocationItem() {
  return (
    <View style={styles.customItemContainer}>
      <StorageLocationSettings />
    </View>
  );
}

function ServerListItem() {
  const theme = useTheme();
  const [serverModalVisible, setServerModalVisible] = useState(false);
  const [selectedServerID, setSelectedServerID] = useState<string>();
  const activeIDs = useMemo(() =>
    useWorkspaceStore.getState().workspaces
      .filter((w): w is IWikiWorkspace => isWikiWorkspace(w))
      .flatMap(wiki => wiki.syncedServers.filter(s => s.syncActive).map(s => s.serverID)), []);
  const onEditServer = useCallback((server: IServerInfo) => {
    void Haptics.selectionAsync();
    setSelectedServerID(server.id);
    setServerModalVisible(true);
  }, []);
  const close = () => {
    setServerModalVisible(false);
  };
  return (
    <View style={styles.customItemContainer}>
      <ServerList onSettings={onEditServer} onPress={onEditServer} activeIDs={activeIDs} />
      <Portal>
        <ThemeProvider theme={theme}>
          <Modal visible={serverModalVisible} onDismiss={close}>
            <ServerEditModalContent id={selectedServerID} onClose={close} />
          </Modal>
        </ThemeProvider>
      </Portal>
    </View>
  );
}

const SegmentedContainer = styled.View`
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 15px;
`;

function LanguageSelectorItem() {
  const currentLanguage = useConfigStore(state => state.preferredLanguage ?? detectedLanguage);
  const setConfig = useConfigStore(state => state.set);
  return (
    <SegmentedContainer>
      <SegmentedButtons
        value={currentLanguage ?? defaultLanguage}
        onValueChange={value => {
          setConfig({ preferredLanguage: currentLanguage === value ? undefined : value });
        }}
        buttons={supportedLanguages}
      />
    </SegmentedContainer>
  );
}

function ViewAppLogItem() {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  return (
    <View style={styles.customItemContainer}>
      <Button
        mode='outlined'
        onPress={() => {
          setVisible(true);
        }}
      >
        {t('Preference.ViewAppLog')}
      </Button>
      <LogViewerDialog
        scope='app'
        visible={visible}
        onDismiss={() => {
          setVisible(false);
        }}
      />
    </View>
  );
}

function DebugInfoItem() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { CopyDebugInfoButton } = require('../Developer/CopyDebugInfoButton') as typeof import('../Developer/CopyDebugInfoButton');
  return (
    <View style={styles.customItemContainer}>
      <CopyDebugInfoButton />
    </View>
  );
}

const customItemRegistry: Record<string, ComponentType> = {
  'sync-actions': SyncActionsItem,
  'storage-location': StorageLocationItem,
  'server-list': ServerListItem,
  'language-selector': LanguageSelectorItem,
  'view-app-log': ViewAppLogItem,
  'debug-info': DebugInfoItem,
};

export function getCustomItem(key: string): ComponentType | undefined {
  return customItemRegistry[key];
}
