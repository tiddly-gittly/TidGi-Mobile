import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { Button, List, Searchbar, Text } from 'react-native-paper';
import { useDeviceNetwork } from '../../../services/DeviceNetworkService/useDeviceNetwork';
import { isPairedDesktop, loadRemoteWorkspaceImportData, type RemoteWorkspaceEntry } from '../../../services/WorkspaceDirectoryService';
import { importedRemoteWorkspaceIds } from '../../../services/WorkspaceDirectoryService/importedSources';
import { useWorkspaceStore } from '../../../store/workspace';
import type { ImportQRData } from '../../../utils/importQRCode';
import { usePairedWorkspaceDirectory } from './usePairedWorkspaceDirectory';

export interface RemoteWorkspaceSource {
  peerId: string;
  workspaceId: string;
}
export function PairedWorkspaceDirectory({ onSelect, onOpenPairing, onSelectionInvalidated, disabled = false }: {
  onSelect: (data: ImportQRData, source: RemoteWorkspaceSource) => void;
  onOpenPairing: () => void;
  onSelectionInvalidated?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const network = useDeviceNetwork();
  const desktops = network.devices.filter(isPairedDesktop);
  const [query, setQuery] = useState('');
  const [selecting, setSelecting] = useState<string>();
  const [selectedId, setSelectedId] = useState<string>();
  const [selectionError, setSelectionError] = useState(false);
  const directory = usePairedWorkspaceDirectory(desktops, disabled || !!selecting);
  const { peerId, entries, loaded, loading, error, refresh, offline } = directory;
  const workspaces = useWorkspaceStore(state => state.workspaces);
  const imported = importedRemoteWorkspaceIds(peerId, workspaces);
  const request = useRef<AbortController | undefined>(undefined);
  const invalidated = useRef(onSelectionInvalidated);
  invalidated.current = onSelectionInvalidated;
  useEffect(() => {
    request.current?.abort();
    request.current = undefined;
    setSelecting(undefined);
    setSelectedId(undefined);
    setSelectionError(false);
    invalidated.current?.();
    return () => {
      request.current?.abort();
    };
  }, [peerId]);
  useEffect(() => {
    if (loaded && selectedId && !entries.some(entry => entry.workspaceId === selectedId && entry.available)) {
      setSelectedId(undefined);
      invalidated.current?.();
    }
  }, [entries, loaded, selectedId]);
  useEffect(() => {
    if (!directory.visible) {
      request.current?.abort();
      request.current = undefined;
      setSelecting(undefined);
    }
  }, [directory.visible]);
  async function select(entry: RemoteWorkspaceEntry): Promise<void> {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setSelecting(entry.workspaceId);
    setSelectionError(false);
    try {
      const data = await loadRemoteWorkspaceImportData(peerId, entry.workspaceId, controller.signal);
      if (!controller.signal.aborted) {
        setSelectedId(entry.workspaceId);
        onSelect(data, { peerId, workspaceId: entry.workspaceId });
      }
    } catch {
      if (!controller.signal.aborted) setSelectionError(true);
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        setSelecting(undefined);
      }
    }
  }
  return (
    <View style={styles.section} testID='paired-workspace-directory'>
      <Text variant='titleMedium'>{t('WorkspaceDirectory.Title')}</Text>
      {desktops.length > 1 &&
        desktops.map(device => (
          <Button
            key={device.peerId}
            mode={peerId === device.peerId ? 'contained-tonal' : 'outlined'}
            disabled={disabled || !!selecting}
            onPress={() => {
              directory.setPeerId(device.peerId);
            }}
          >
            {device.displayName}
          </Button>
        ))}
      {desktops.length === 1 && <Text>{desktops[0].displayName}</Text>}
      {!desktops.length && !network.initializing && (
        <>
          <Text>{t('WorkspaceDirectory.NoDevices')}</Text>
          <Button mode='outlined' icon='devices' onPress={onOpenPairing}>{t('WorkspaceDirectory.PairDesktop')}</Button>
        </>
      )}
      {!!peerId && (
        <Button
          icon='refresh'
          loading={loading}
          disabled={disabled || loading || !!selecting}
          onPress={() => {
            void refresh();
          }}
        >
          {t('WorkspaceDirectory.Refresh')}
        </Button>
      )}
      {network.error && (
        <Button
          onPress={() => {
            void network.refresh().catch(() => undefined);
          }}
        >
          {t('WorkspaceDirectory.RetryDevices')}
        </Button>
      )}
      {offline && <Text>{t('WorkspaceDirectory.Offline')}</Text>}
      {(error || selectionError) && <Text accessibilityRole='alert'>{t('WorkspaceDirectory.Error')}</Text>}
      {loaded && entries.length === 0 && <Text>{t('WorkspaceDirectory.Empty')}</Text>}
      {!!entries.length && <Searchbar placeholder={t('WorkspaceDirectory.Search')} value={query} onChangeText={setQuery} />}
      {entries.filter(entry => entry.workspaceName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(entry => (
        <List.Item
          key={entry.workspaceId}
          title={entry.workspaceName}
          titleNumberOfLines={2}
          description={imported.has(entry.workspaceId)
            ? t('WorkspaceDirectory.Imported')
            : entry.available
            ? t(entry.syncType === 'html' ? 'WorkspaceDirectory.HTML' : 'WorkspaceDirectory.Git')
            : t('WorkspaceDirectory.Unavailable')}
          right={() => (
            <Button
              loading={selecting === entry.workspaceId}
              disabled={disabled || !!selecting || !entry.available || imported.has(entry.workspaceId) || offline}
              onPress={() => {
                void select(entry);
              }}
            >
              {t(imported.has(entry.workspaceId) ? 'WorkspaceDirectory.Imported' : selectedId === entry.workspaceId ? 'WorkspaceDirectory.Selected' : 'WorkspaceDirectory.Select')}
            </Button>
          )}
        />
      ))}
    </View>
  );
}
const styles = StyleSheet.create({ section: { gap: 8, marginBottom: 20 } });
