import {
  checkState,
  type initialSelection,
  settingsGroups,
  settingsList,
  type SettingsListEntry,
  type SettingsOffer,
  settingsPreviewRows,
  settingsSelection,
} from 'memeloop/mobile';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, StyleSheet, View } from 'react-native';
import { Checkbox, Dialog, IconButton, Searchbar, Text, useTheme } from 'react-native-paper';

type Selection = ReturnType<typeof initialSelection>;
interface Props {
  offer: SettingsOffer;
  current?: SettingsOffer;
  selection: Selection;
  onChange: (next: Selection) => void;
}

const styles = StyleSheet.create({
  toolbar: { paddingHorizontal: 20, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center' },
  flexible: { flex: 1 },
  area: { paddingHorizontal: 8, marginBottom: 0 },
  item: { paddingVertical: 4, paddingHorizontal: 12 },
  group: { paddingHorizontal: 4 },
  label: { textAlign: 'left', flexShrink: 1 },
});

export function TransferChoices({ offer, current, selection, onChange }: Props) {
  const { t } = useTranslation();
  const theme = useTheme();
  const { selected, total, query, collapsed } = selection;
  const catalog = offer.kind === 'models' && !!offer.catalog?.length;
  const groups = useMemo(() => {
    const fields = settingsPreviewRows(offer, current, id => t(`Workflow.${id === 'free' ? 'SmallModel' : id === 'current' ? 'CurrentModel' : id[0].toUpperCase() + id.slice(1)}`));
    return settingsGroups(
      offer,
      fields.map(({ key, text }) => ({ id: key, title: t(`DeviceNetwork.Fields.${key}`), detail: text })),
      catalog ? t('DeviceNetwork.ModelPurposes') : '',
    );
  }, [offer, current, catalog, t]);
  const { entries, matches } = useMemo(() => settingsList(groups, query, collapsed), [groups, query, collapsed]);
  const toggle = (ids: string[]) => {
    onChange(settingsSelection(selection, { toggle: ids }));
  };
  const renderEntry = (item: SettingsListEntry) => {
    if ('ids' in item) {
      return (
        <View style={[styles.row, { backgroundColor: theme.colors.surfaceVariant }]}>
          <View style={styles.flexible}>
            <Checkbox.Item
              style={styles.group}
              position='leading'
              labelStyle={styles.label}
              labelVariant='titleSmall'
              label={`${item.title} (${item.ids.length})`}
              status={checkState(item.ids, selected)}
              onPress={() => {
                toggle(item.ids);
              }}
            />
          </View>
          <IconButton
            icon={item.collapsed ? 'chevron-down' : 'chevron-up'}
            accessibilityLabel={`${t(item.collapsed ? 'DeviceNetwork.Expand' : 'DeviceNetwork.Collapse')} ${item.title}`}
            onPress={() => {
              onChange(settingsSelection(selection, { fold: item.id }));
            }}
          />
        </View>
      );
    }
    return (
      <Checkbox.Item
        style={styles.item}
        labelStyle={styles.label}
        label={item.detail ? `${item.title}\n${item.detail}` : item.title}
        status={selected.has(item.id) ? 'checked' : 'unchecked'}
        onPress={() => {
          toggle([item.id]);
        }}
      />
    );
  };
  if (!total) {
    return (
      <Dialog.Content>
        <Text>{t('DeviceNetwork.EmptyOffer')}</Text>
      </Dialog.Content>
    );
  }
  return (
    <>
      <View style={styles.toolbar}>
        {catalog && (
          <>
            <Text variant='bodySmall' style={{ color: theme.colors.onSurfaceVariant }}>{t('DeviceNetwork.ShortcutHint')}</Text>
            <Searchbar
              placeholder={t('DeviceNetwork.SearchModels')}
              value={query}
              onChangeText={search => {
                onChange(settingsSelection(selection, { search }));
              }}
            />
          </>
        )}
        <View style={styles.row}>
          <View style={styles.flexible}>
            <Checkbox.Item
              label={t(query.trim() ? 'DeviceNetwork.SelectMatches' : 'DeviceNetwork.SelectAll')}
              labelStyle={styles.label}
              position='leading'
              style={styles.item}
              disabled={!matches.length}
              status={checkState(matches, selected)}
              onPress={() => {
                toggle(matches);
              }}
            />
          </View>
          <Text variant='labelMedium'>{t('DeviceNetwork.SelectionCount', { selected: selected.size, total })}</Text>
        </View>
      </View>
      <Dialog.ScrollArea style={styles.area}>
        <FlatList
          key={query}
          data={entries}
          extraData={selected}
          keyExtractor={entry => entry.id}
          renderItem={({ item }) => renderEntry(item)}
          keyboardShouldPersistTaps='handled'
          keyboardDismissMode='on-drag'
          initialNumToRender={8}
          windowSize={5}
          persistentScrollbar
          ListEmptyComponent={<Text style={styles.item}>{t('DeviceNetwork.NoMatches')}</Text>}
        />
      </Dialog.ScrollArea>
    </>
  );
}
