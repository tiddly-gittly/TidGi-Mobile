import { type AgentDeviceRpcClient, type AgentModelConfig, assertAgentModelConfig, listSharedModelAccounts, prioritizeModels, sameModelSelection } from 'memeloop/mobile';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, Modal, StyleSheet, View } from 'react-native';
import { ActivityIndicator, Appbar, List, Searchbar, Text, useTheme } from 'react-native-paper';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { deviceNetworkService } from '../../services/DeviceNetworkService';
import { loadAISettings } from '../../services/ExternalAPIService/config';
import { createSecureDurableId } from '../../services/SecureIdService';
import { useConfigStore } from '../../store/config';
import { type ConversationModelOption, defaultConversationModel, executionModelOptions, modelOptions, saveConversationModel } from './conversationModels';

export function ConversationModelPicker({ conversationId, localPeerId, client, onClose }: {
  conversationId: string;
  localPeerId: string;
  client?: AgentDeviceRpcClient;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [availableOptions, setOptions] = useState<ConversationModelOption[]>([]);
  const shortcuts = useConfigStore(state => state.sharedModelShortcuts);
  const options = useMemo(() => prioritizeModels(availableOptions, shortcuts, item => item.selection), [availableOptions, shortcuts]);
  const [selected, setSelected] = useState<AgentModelConfig>();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const localName = t('AgentChat.ThisPhone');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    setOptions([]);
    void (async () => {
      const meta = await mobileAgentStorage.getConversationMeta(conversationId, { signal });
      if (!meta) throw new Error('mobile_conversation_not_found');
      const settings = client ? undefined : await loadAISettings();
      const active = meta.instanceDelta?.modelConfig ??
        await defaultConversationModel(mobileAgentStorage, meta.definitionId, localPeerId, () => settings ? Promise.resolve(settings) : loadAISettings());
      if (active !== undefined) assertAgentModelConfig(active);
      signal.throwIfAborted();
      setSelected(active);
      if (settings) setOptions(modelOptions(settings, localPeerId, localName, []));
      const available = await executionModelOptions({
        client,
        conversationId,
        definitionId: meta.definitionId,
        signal,
        localPeerId,
        localName,
        loadLocal: () => settings ? Promise.resolve(settings) : loadAISettings(),
        listShared: () => listSharedModelAccounts(deviceNetworkService, signal),
      });
      if (!signal.aborted) setOptions(available);
    })().catch(() => {
      if (!signal.aborted) setFailed(true);
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
    };
  }, [client, conversationId, generation, localName, localPeerId]);

  const select = async (selection: AgentModelConfig) => {
    if (saving) return;
    setSaving(true);
    try {
      const choice = selected && sameModelSelection(selected, selection) ? selected : selection;
      await saveConversationModel(mobileAgentStorage, conversationId, localPeerId, choice, createSecureDurableId('model-choice'));
      onClose();
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };
  const search = query.trim().toLowerCase();
  const filtered = options.filter(item => `${item.name} ${item.source} ${item.selection.modelId}`.toLowerCase().includes(search));
  return (
    <Modal visible animationType='slide' onRequestClose={onClose}>
      <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
        <Appbar.Header>
          <Appbar.BackAction onPress={onClose} />
          <Appbar.Content title={t('AgentChat.ChooseModel')} />
          <Appbar.Action
            icon='refresh'
            accessibilityLabel={t('AgentChat.RefreshModels')}
            disabled={loading || saving}
            onPress={() => {
              setGeneration(value => value + 1);
            }}
          />
        </Appbar.Header>
        <Searchbar style={styles.search} placeholder={t('AgentChat.SearchModels')} value={query} onChangeText={setQuery} />
        <Text variant='bodySmall' style={[styles.hint, { color: theme.colors.onSurfaceVariant }]}>{t('AgentChat.ModelSourceHint')}</Text>
        {(loading || saving) && <ActivityIndicator />}
        {failed && <Text accessibilityRole='alert' style={[styles.hint, { color: theme.colors.error }]}>{t('AgentChat.GenericErrorMessage')}</Text>}
        {!loading && selected?.ownerPeerId && !options.some(item => sameModelSelection(selected, item.selection)) && (
          <Text style={styles.hint}>{t('AgentChat.SharedModelUnavailable', { model: selected.modelId })}</Text>
        )}
        <FlatList
          data={filtered}
          keyboardShouldPersistTaps='handled'
          keyExtractor={item => JSON.stringify([item.selection.ownerPeerId, item.selection.providerId, item.selection.modelId])}
          ListEmptyComponent={loading || failed ? null : (
            <Text style={styles.hint}>
              {t(options.length ? 'AgentChat.NoMatchingModels' : 'AgentChat.ConfigureModelSharing')}
            </Text>
          )}
          renderItem={({ item }) => (
            <List.Item
              title={item.name}
              description={item.source}
              disabled={saving}
              accessibilityState={{ selected: sameModelSelection(selected, item.selection) }}
              onPress={() => {
                void select(item.selection);
              }}
              right={props => sameModelSelection(selected, item.selection) ? <List.Icon {...props} icon='check' color={theme.colors.primary} /> : null}
            />
          )}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  search: { marginHorizontal: 16 },
  hint: { marginHorizontal: 20, marginVertical: 12 },
});
