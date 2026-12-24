import { StackScreenProps } from '@react-navigation/stack';
import * as Haptics from 'expo-haptics';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import { Button, Text } from 'react-native-paper';
import { styled } from 'styled-components/native';
import { useShallow } from 'zustand/react/shallow';
import type { RootStackParameterList } from '../../App';
import { ServerList } from '../../components/ServerList';
import { SyncTextButton } from '../../components/SyncButton';
import { gitBackgroundSyncService } from '../../services/BackgroundSyncService';
import { type PairedPullResult, pairedWikiSource } from '../../services/GitService/pairedPull';
import { useServerStore } from '../../store/server';
import { useWorkspaceStore } from '../../store/workspace';
import { WorkspaceSyncModalContent } from '../MainMenu/EditItemModel/WorkspaceSyncModalContent';
import { PageContainer, useSyncableWorkspace, useWorkspaceTitle } from './shared';

const SectionTitle = styled(Text)`
  margin-top: 16px;
  margin-bottom: 4px;
  margin-horizontal: 8px;
`;

const AddServerButton = styled(Button)`
  margin: 4px 8px;
`;

const pullLabels = {
  updated: 'Sync.UpdateReceived',
  unchanged: 'Sync.AlreadyUpToDate',
  'needs-merge': 'Sync.PairedPullNeedsMerge',
  'wiki-open': 'Sync.PairedPullWikiOpen',
  failed: 'Sync.PairedPullFailed',
} as const;

function PairedPullButton({ workspaceId, lastPullAt }: { workspaceId: string; lastPullAt?: number }) {
  const { t } = useTranslation();
  const [operation, setOperation] = useState<AbortController>();
  const [result, setResult] = useState<PairedPullResult | 'failed'>();
  useEffect(() => () => operation?.abort(), [operation]);

  async function pull() {
    const controller = new AbortController();
    setOperation(controller);
    setResult(undefined);
    try {
      const outcome = await gitBackgroundSyncService.pullFromPairedDevice(workspaceId, controller.signal);
      if (!controller.signal.aborted) setResult(outcome);
    } catch {
      if (!controller.signal.aborted) setResult('failed');
    } finally {
      setOperation(undefined);
    }
  }

  return (
    <>
      <AddServerButton icon='download' mode='outlined' loading={!!operation} disabled={!!operation} onPress={pull}>
        {t('Sync.PairedPull')}
      </AddServerButton>
      <Text variant='bodySmall' accessibilityLiveRegion='polite'>{t(result ? pullLabels[result] : 'Sync.PairedPullHint')}</Text>
      {lastPullAt !== undefined && <Text variant='bodySmall'>{t('Sync.PairedLastPull')}: {new Date(lastPullAt).toLocaleString()}</Text>}
    </>
  );
}

export function WorkspaceSyncPage({ route, navigation }: StackScreenProps<RootStackParameterList, 'WorkspaceSync'>): JSX.Element {
  const { t } = useTranslation();
  const wiki = useSyncableWorkspace(route.params.id);
  const servers = useServerStore(state => state.servers);
  useWorkspaceTitle({ route, navigation } as StackScreenProps<RootStackParameterList, keyof RootStackParameterList>, wiki, t('Sync.WorkspaceSync'));

  const [setServerActive] = useWorkspaceStore(useShallow(state => [state.setServerActive]));

  if (!wiki) {
    return (
      <PageContainer>
        <Text>{t('EditWorkspace.NotFound')}</Text>
      </PageContainer>
    );
  }
  const isWiki = wiki.type === undefined || wiki.type === 'wiki';

  return (
    <PageContainer testID='workspace-sync-page'>
      <WorkspaceSyncModalContent
        workspace={wiki}
        showCloseButton={false}
        onOpenChanges={isWiki
          ? () => {
            navigation.navigate('WorkspaceChanges', { id: wiki.id });
          }
          : undefined}
        onClose={() => {
          navigation.goBack();
        }}
      />

      {/* ── Sync Now button ─────────────────────────────────────── */}
      <SyncTextButton workspaceID={wiki.id} />
      {Platform.OS === 'android' && isWiki && pairedWikiSource(wiki, servers) && !gitBackgroundSyncService.getSubWikisForMainWorkspace(wiki).length && (
        <PairedPullButton key={wiki.id} workspaceId={wiki.id} lastPullAt={wiki.remoteSource?.lastPullAt} />
      )}

      {/* ── Server list ─────────────────────────────────────────── */}
      {(!isWiki || wiki.isSubWiki !== true) && (
        <>
          <SectionTitle variant='titleSmall'>{t('AddWorkspace.ServerList')}</SectionTitle>
          <ServerList
            serverIDs={wiki.syncedServers.map(server => server.serverID)}
            activeIDs={wiki.syncedServers.filter(s => s.syncActive).map(s => s.serverID)}
            workspace={wiki}
            onPress={(server) => {
              const serverInWiki = wiki.syncedServers.find(s => s.serverID === server.id);
              if (serverInWiki) {
                setServerActive(wiki.id, server.id, !serverInWiki.syncActive);
              }
            }}
            onSettings={(server) => {
              void Haptics.selectionAsync();
              navigation.navigate('WorkspaceServerEdit', { id: wiki.id, serverId: server.id });
            }}
          />
          <AddServerButton
            mode='text'
            icon='plus'
            onPress={() => {
              void gitBackgroundSyncService.updateServerOnlineStatus();
              navigation.navigate('WorkspaceAddServer', { id: wiki.id });
            }}
          >
            {t('EditWorkspace.AddNewServer')}
          </AddServerButton>
        </>
      )}
    </PageContainer>
  );
}
