import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, StyleSheet, View } from 'react-native';
import { Button, Dialog, List, Portal, Searchbar, Text } from 'react-native-paper';

export interface AISelectOption {
  value: string;
  label: string;
  description?: string;
}
export function AISettingsSelect({ label, value, options, onChange, disabled = false, compact = false }: {
  label: string;
  value?: string;
  options: AISelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const selected = options.find(option => option.value === value);
  const filtered = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    return options.filter(option => `${option.label} ${option.description ?? ''}`.toLocaleLowerCase().includes(search));
  }, [options, query]);
  return (
    <View style={compact ? selectStyles.compact : selectStyles.field}>
      {!compact && <Text variant='labelLarge'>{label}</Text>}
      <Button
        mode='outlined'
        disabled={disabled || !options.length}
        compact={compact}
        accessibilityLabel={compact ? `${label}: ${selected?.label ?? ''}` : label}
        onPress={() => {
          setQuery('');
          setOpen(true);
        }}
      >
        {compact ? `${label}: ${selected?.label ?? ''}` : selected?.label ?? t('AISettings.Choose')}
      </Button>
      <Portal>
        <Dialog
          visible={open}
          onDismiss={() => {
            setOpen(false);
          }}
          style={selectStyles.dialog}
        >
          <Dialog.Title>{label}</Dialog.Title>
          <Dialog.Content>
            <Searchbar placeholder={t('AISettings.Search')} value={query} onChangeText={setQuery} autoFocus />
          </Dialog.Content>
          <Dialog.ScrollArea style={selectStyles.results}>
            <FlatList
              keyboardShouldPersistTaps='handled'
              data={filtered}
              keyExtractor={option => option.value}
              ListEmptyComponent={<Text>{t('AISettings.NoMatches')}</Text>}
              renderItem={({ item }) => (
                <List.Item
                  disabled={disabled}
                  title={item.label}
                  description={item.description}
                  titleNumberOfLines={2}
                  accessibilityState={{ selected: item.value === value }}
                  onPress={() => {
                    onChange(item.value);
                    setOpen(false);
                  }}
                />
              )}
            />
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button
              onPress={() => {
                setOpen(false);
              }}
            >
              {t('AISettings.Cancel')}
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </View>
  );
}
const selectStyles = StyleSheet.create({
  field: { gap: 6 },
  compact: { flexShrink: 1, maxWidth: 180 },
  dialog: { width: '92%', maxWidth: 640, alignSelf: 'center' },
  results: { height: 320 },
});
