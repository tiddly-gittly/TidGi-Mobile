import { useNavigation } from '@react-navigation/native';
import type { StackNavigationProp } from '@react-navigation/stack';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, View } from 'react-native';
import { Button, Text, TextInput } from 'react-native-paper';
import type { RootStackParameterList } from '../../../App';
import { removeAIProvider, saveAIProvider } from '../../../services/ExternalAPIService/config';
import { useConfigFocus } from '../focus';
import { AISettingsSelect } from './AISettingsSelect';
import { styles } from './styles';
import { useAISettings } from './useAISettings';

export function AIProviderSettings() {
  const { t } = useTranslation();
  const navigation = useNavigation<StackNavigationProp<RootStackParameterList>>();
  const { settings, ready, busy, error, catalog, run } = useAISettings();
  const focus = useConfigFocus();
  const [id, setId] = useState<string | undefined>(focus.providerId);
  const [name, setName] = useState('');
  const [baseURL, setBaseURL] = useState('');
  const [apiKey, setAPIKey] = useState('');
  const [catalogProviderId, setCatalogProviderId] = useState<string>();
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!ready || adding) return;
    if (id && !settings.providers.some(provider => provider.id === id)) {
      setAdding(true);
      setId(undefined);
    } else if (!id && settings.providers.length) setId(settings.providers[0].id);
  }, [ready, adding, id, settings.providers]);
  useEffect(() => {
    const provider = settings.providers.find(item => item.id === id);
    setName(provider?.name ?? '');
    setBaseURL(provider?.baseURL ?? '');
    setAPIKey(provider?.apiKey ?? '');
    setCatalogProviderId(provider?.catalogProviderId);
  }, [id, settings.providers]);
  return (
    <View style={styles.container}>
      <Text>{t('AISettings.ProviderHelp')}</Text>
      {!!settings.providers.length && (
        <AISettingsSelect
          label={t('AISettings.Providers')}
          value={id}
          options={settings.providers.map(provider => ({ value: provider.id, label: provider.name, description: provider.baseURL }))}
          disabled={busy}
          onChange={value => {
            setAdding(false);
            setId(value);
          }}
        />
      )}
      {!!settings.providers.length && (
        <Button
          disabled={busy || !ready}
          onPress={() => {
            setAdding(true);
            setId(undefined);
          }}
        >
          {t('AISettings.AddProvider')}
        </Button>
      )}
      {!id && !!catalog?.providers.length && (
        <AISettingsSelect
          label={t('AISettings.ProviderPreset')}
          value={catalogProviderId}
          disabled={busy}
          options={catalog.providers.map(provider => ({ value: provider.id, label: provider.name, description: provider.api }))}
          onChange={value => {
            const preset = catalog.providers.find(provider => provider.id === value);
            if (preset) {
              setName(preset.name);
              setBaseURL(preset.api ?? '');
              setCatalogProviderId(preset.id);
            }
          }}
        />
      )}
      <TextInput label={t('AISettings.ProviderName')} value={name} onChangeText={setName} disabled={busy || !ready} />
      <TextInput
        label={t('ExternalAPI.BaseURL')}
        value={baseURL}
        onChangeText={setBaseURL}
        autoCapitalize='none'
        autoCorrect={false}
        autoFocus={focus.field === 'base-url'}
        disabled={busy || !ready}
      />
      <TextInput
        label={t('ExternalAPI.APIKey')}
        value={apiKey}
        onChangeText={setAPIKey}
        secureTextEntry
        autoCapitalize='none'
        autoCorrect={false}
        autoFocus={focus.field === 'api-key'}
        disabled={busy || !ready}
      />
      {!!error && <Text accessibilityRole='alert'>{t(error)}</Text>}
      <Button
        mode='contained'
        loading={busy}
        disabled={busy || !ready}
        onPress={() => {
          void run(() => saveAIProvider({ id, name, baseURL, apiKey, catalogProviderId })).then(value => {
            if (value) {
              setAdding(false);
              setId(id ?? value.providers[value.providers.length - 1].id);
            }
          });
        }}
      >
        {t('AISettings.SaveProvider')}
      </Button>
      {!!id && (
        <Button
          mode='outlined'
          disabled={busy}
          onPress={() => {
            navigation.navigate('ConfigDetail', { page: 'models', providerId: id });
          }}
        >
          {t('AISettings.ConfigureModels')}
        </Button>
      )}
      {!!id && (
        <Button
          disabled={busy}
          onPress={() => {
            Alert.alert(t('AISettings.DeleteProvider'), t('AISettings.DeleteProviderHelp'), [{ text: t('AISettings.Cancel'), style: 'cancel' }, {
              text: t('AISettings.Delete'),
              style: 'destructive',
              onPress: () => {
                void run(() => removeAIProvider(id)).then(value => {
                  if (value) setId(undefined);
                });
              },
            }]);
          }}
        >
          {t('AISettings.DeleteProvider')}
        </Button>
      )}
    </View>
  );
}
