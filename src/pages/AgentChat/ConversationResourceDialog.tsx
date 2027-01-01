import { Directory } from 'expo-file-system';
import type { Device } from 'memeloop';
import type { ConversationResource, ConversationResources } from 'memeloop/mobile';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, ScrollView, StyleSheet, View } from 'react-native';
import { ActivityIndicator, Appbar, Button, Chip, Divider, List, Text, useTheme } from 'react-native-paper';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { useWorkspaceStore } from '../../store/workspace';
import { childPath, type FolderPage, localWikis, pairedDevice, remoteResourceBrowser, type WikiResource } from './conversationResourceBrowser';
import { readConversationResources, type ResourceChange, resourceDefault, resourceKey, saveConversationResource } from './conversationResources';

interface Props {
  mode: 'folder' | 'wiki' | 'open';
  conversationId: string;
  localPeerId: string;
  executionPeerId: string;
  devices: readonly Device[];
  onDismiss: () => void;
  onOpen: (wiki: { peerId: string; workspaceId: string; name?: string }) => void;
  onChanged: () => void;
}

function label(item: ConversationResource, defaultName: string) {
  if (item.type === 'wiki' && item.workspaceId === 'default') return defaultName;
  return item.name || (item.type === 'wiki' ? item.workspaceId : item.path);
}

function Retry({ retry }: { retry: () => void }) {
  const { t } = useTranslation();
  const theme = useTheme();
  return (
    <View style={styles.section}>
      <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>
        {t('AgentResources.LoadFailed', { defaultValue: 'Could not load resources. Check the connection and permissions.' })}
      </Text>
      <Button onPress={retry}>{t('AgentResources.Retry', { defaultValue: 'Retry' })}</Button>
    </View>
  );
}

interface PickerProps extends Pick<Props, 'conversationId' | 'localPeerId' | 'mode'> {
  peerId: string;
  listed: Set<string>;
  disabled: boolean;
  choose: (item: ConversationResource) => void;
}

function ResourcePicker({ conversationId, localPeerId, mode, peerId, disabled, choose, listed }: PickerProps) {
  const { t } = useTranslation();
  const local = peerId === localPeerId;
  const workspaces = useWorkspaceStore(state => state.workspaces);
  const [request, setRequest] = useState<{ path?: string; offset?: number }>({});
  const [page, setPage] = useState<FolderPage>();
  const [remoteWikis, setRemoteWikis] = useState<WikiResource[]>([]);
  const [loading, setLoading] = useState(!local);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ConversationResource>();
  useEffect(() => {
    if (local) return;
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    setLoading(true);
    void (async () => {
      const browser = remoteResourceBrowser(conversationId, localPeerId, peerId, signal);
      if (mode === 'folder') {
        const next = await browser.folders(request.path, request.offset);
        if (!signal.aborted) {
          setPage(previous => previous && next.offset ? { ...next, folders: [...previous.folders, ...next.folders] } : next);
        }
      } else {
        const wikis = await browser.wikis();
        if (!signal.aborted) setRemoteWikis(wikis);
      }
    })().catch(() => {
      if (!signal.aborted) setFailed(true);
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
    };
  }, [conversationId, local, localPeerId, mode, peerId, request]);

  const pickFolder = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const directory = await Directory.pickDirectoryAsync();
      setPicked({ type: 'folder', nodeId: localPeerId, path: directory.uri });
    } catch (error) {
      if (!(error instanceof Error && /cancel/i.test(error.message))) setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  if (loading) return <ActivityIndicator />;
  if (failed) {
    return (
      <Retry
        retry={() => {
          if (local) void pickFolder();
          else setRequest({ ...request });
        }}
      />
    );
  }
  if (mode !== 'folder') {
    const catalog = local ? localWikis(workspaces, localPeerId) : remoteWikis;
    const wikis = catalog.filter(item => !listed.has(resourceKey(item)) && (mode !== 'open' || item.workspaceId !== 'default'));
    const names = new Map<string | undefined, number>();
    for (const item of catalog) names.set(item.name, (names.get(item.name) ?? 0) + 1);
    return (
      <>
        {!catalog.length && mode !== 'open' && <Text style={styles.section}>{t('AgentResources.NoWikis', { defaultValue: 'No wikis on this device.' })}</Text>}
        {wikis.map(item => (
          <List.Item
            key={resourceKey(item)}
            title={label(item, t('AgentWiki.Default'))}
            description={names.get(item.name) === 1 ? undefined : item.workspaceId}
            disabled={disabled}
            onPress={() => {
              choose(item);
            }}
            left={props => <List.Icon {...props} icon='book-open-outline' />}
          />
        ))}
      </>
    );
  }
  const folder: ConversationResource | undefined = local ? picked : page && { type: 'folder', nodeId: peerId, path: page.path };
  return (
    <>
      {local && (
        <Button icon='folder-open-outline' disabled={disabled} onPress={() => void pickFolder()}>
          {t('AgentResources.ChooseFolder', { defaultValue: 'Choose folder' })}
        </Button>
      )}
      {folder?.type === 'folder' && (
        <View style={styles.section}>
          <Text selectable>{folder.path}</Text>
          <Button
            mode='outlined'
            disabled={disabled}
            onPress={() => {
              choose(folder);
            }}
          >
            {t('AgentResources.UseFolder', { defaultValue: 'Use this folder' })}
          </Button>
        </View>
      )}
      {page?.parent && (
        <Button
          icon='arrow-up'
          disabled={disabled}
          onPress={() => {
            setRequest({ path: page.parent ?? undefined });
          }}
        >
          {t('AgentResources.ParentFolder', { defaultValue: 'Parent folder' })}
        </Button>
      )}
      {page?.folders.map(name => (
        <List.Item
          key={name}
          title={name}
          disabled={disabled}
          left={props => <List.Icon {...props} icon='folder-outline' />}
          onPress={() => {
            setRequest({ path: childPath(page.path, name) });
          }}
        />
      ))}
      {page?.nextOffset !== undefined && (
        <Button
          disabled={disabled}
          onPress={() => {
            setRequest({ path: page.path, offset: page.nextOffset });
          }}
        >
          {t('AgentResources.MoreFolders', { defaultValue: 'Load more folders' })}
        </Button>
      )}
    </>
  );
}

export function ConversationResourceDialog(props: Props) {
  return <ResourceDialog key={JSON.stringify([props.conversationId, props.localPeerId, props.mode])} {...props} />;
}

function ResourceDialog({ mode, conversationId, localPeerId, executionPeerId, devices, onDismiss, onChanged, onOpen }: Props) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [peerId, setPeerId] = useState(executionPeerId || localPeerId);
  const [meta, setMeta] = useState<ConversationResources>();
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [candidate, setCandidate] = useState<ConversationResource>();
  const writing = useRef(false);
  const peers = devices.filter(device => device.peerId !== localPeerId && pairedDevice(device));
  const online = (id: string) => id === localPeerId || peers.some(device => device.peerId === id && device.reachability.state !== 'offline');
  const deviceName = (id: string) =>
    id === localPeerId
      ? t('AgentResources.ThisPhone', { defaultValue: 'This phone' })
      : devices.find(device => device.peerId === id)?.displayName || id;
  const title = mode === 'open'
    ? t('AgentResources.OpenWiki', { defaultValue: 'Open wiki' })
    : mode === 'wiki'
    ? t('AgentResources.AttachWiki', { defaultValue: 'Attach wiki' })
    : t('AgentResources.AttachFolder', { defaultValue: 'Attach folder' });
  const kind = mode === 'folder' ? 'folder' : 'wiki';
  const defaultName = t('AgentWiki.Default');
  const references = meta?.resources?.filter(item => item.type === kind) ?? [];
  const current = meta && resourceDefault(meta, kind);
  const currentItem = current && (references.find(item => resourceKey(item) === resourceKey(current)) ?? current);
  const attached = references.filter(item => item !== currentItem);
  const listed = new Set(references.map(resourceKey));
  if (currentItem) listed.add(resourceKey(currentItem));
  const showDeviceDefault = mode === 'open' && !listed.has(resourceKey({ type: 'wiki', nodeId: peerId, workspaceId: 'default' }));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoadFailed(false);
    void readConversationResources(mobileAgentStorage, conversationId, signal).then(value => {
      if (!signal.aborted) setMeta(value);
    }).catch(() => {
      if (!signal.aborted) setLoadFailed(true);
    });
    return () => {
      controller.abort();
    };
  }, [attempt, conversationId]);

  const change = async (action: ResourceChange['action'], item: ConversationResource) => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      const saved = await saveConversationResource(mobileAgentStorage, conversationId, localPeerId, { action, item });
      setMeta(saved);
      setCandidate(undefined);
      onChanged();
    } catch {
      setSaveFailed(true);
      setAttempt(value => value + 1);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  const choose = (item: ConversationResource) => {
    if (mode === 'open' && item.type === 'wiki') {
      onOpen({ peerId: item.nodeId, workspaceId: item.workspaceId, name: item.workspaceId === 'default' ? defaultName : item.name });
    } else {
      setCandidate(item);
    }
  };
  const setDefault = (item: ConversationResource) => (
    <Button disabled={saving || !online(item.nodeId)} onPress={() => void change('default', item)}>
      {t('AgentResources.SetDefault', { defaultValue: 'Set as default' })}
    </Button>
  );
  return (
    <Modal visible animationType='slide' onRequestClose={saving ? undefined : onDismiss}>
      <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
        <Appbar.Header>
          <Appbar.BackAction disabled={saving} onPress={onDismiss} />
          <Appbar.Content title={title} />
        </Appbar.Header>
        <ScrollView contentContainerStyle={styles.content}>
          {saveFailed && (
            <Text accessibilityRole='alert' style={{ color: theme.colors.error }}>
              {t('AgentResources.SaveFailed', { defaultValue: 'Could not save the change. Check the current resources and try again.' })}
            </Text>
          )}
          {loadFailed && (
            <Retry
              retry={() => {
                setAttempt(value => value + 1);
              }}
            />
          )}
          {((!meta && !loadFailed) || saving) && <ActivityIndicator />}
          {currentItem && (
            <View style={styles.section}>
              <Text variant='titleSmall'>{t('AgentResources.Default', { defaultValue: 'Conversation default' })}</Text>
              <Text>{deviceName(currentItem.nodeId)} · {label(currentItem, defaultName)}</Text>
              {mode === 'open'
                ? (
                  <Button
                    disabled={!online(currentItem.nodeId)}
                    onPress={() => {
                      choose(currentItem);
                    }}
                  >
                    {title}
                  </Button>
                )
                : (
                  <Button disabled={saving} onPress={() => void change('clear', currentItem)}>
                    {t('AgentResources.ClearDefault', { defaultValue: 'Clear default' })}
                  </Button>
                )}
            </View>
          )}
          {attached.length > 0 && <Text variant='titleSmall'>{t('AgentResources.Attached', { defaultValue: 'Attached to this conversation' })}</Text>}
          {attached.map(item => (
            <View key={resourceKey(item)} style={styles.section}>
              <Text>{deviceName(item.nodeId)} · {label(item, defaultName)}</Text>
              <View style={styles.row}>
                {mode === 'open'
                  ? (
                    <Button
                      disabled={!online(item.nodeId)}
                      onPress={() => {
                        choose(item);
                      }}
                    >
                      {title}
                    </Button>
                  )
                  : (
                    <>
                      {(!current || resourceKey(item) !== resourceKey(current)) && setDefault(item)}
                      <Button disabled={saving} onPress={() => void change('remove', item)}>
                        {t('AgentResources.Remove', { defaultValue: 'Remove' })}
                      </Button>
                    </>
                  )}
              </View>
            </View>
          ))}
          <Divider />
          <Text variant='titleSmall'>{t('AgentResources.Device', { defaultValue: 'Device' })}</Text>
          <View style={styles.row}>
            {[localPeerId, ...peers.map(device => device.peerId)].map(id => (
              <Chip
                key={id}
                selected={peerId === id}
                disabled={saving || !online(id)}
                onPress={() => {
                  setCandidate(undefined);
                  setPeerId(id);
                }}
              >
                {deviceName(id)}
              </Chip>
            ))}
          </View>
          {showDeviceDefault && online(peerId) && (
            <List.Item
              title={defaultName}
              description={deviceName(peerId)}
              onPress={() => {
                choose({ type: 'wiki', nodeId: peerId, workspaceId: 'default' });
              }}
              left={props => <List.Icon {...props} icon='book-open-outline' />}
            />
          )}
          {!online(peerId)
            ? <Text>{t('AgentResources.Unavailable', { defaultValue: '{{device}} is unavailable.', device: deviceName(peerId) })}</Text>
            : candidate
            ? (
              <View style={styles.section}>
                <Text>{deviceName(peerId)} · {label(candidate, defaultName)}</Text>
                <View style={styles.row}>
                  <Button mode='contained' disabled={saving} onPress={() => void change('attach', candidate)}>
                    {t('AgentResources.Attach', { defaultValue: 'Attach to conversation' })}
                  </Button>
                  {setDefault(candidate)}
                  <Button
                    disabled={saving}
                    onPress={() => {
                      setCandidate(undefined);
                    }}
                  >
                    {t('AgentResources.Cancel', { defaultValue: 'Cancel' })}
                  </Button>
                </View>
              </View>
            )
            : (meta || mode === 'open') && <ResourcePicker key={peerId} {...{ conversationId, localPeerId, peerId, mode, choose, listed }} disabled={saving} />}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  section: { gap: 6 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
