import { useNavigation } from '@react-navigation/native';
import type { StackNavigationProp } from '@react-navigation/stack';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, View } from 'react-native';
import { Button, SegmentedButtons, Text, TextInput } from 'react-native-paper';
import type { RootStackParameterList } from '../../../App';
import { AIModel, removeAIModel, saveAIModel, setDefaultAIModel } from '../../../services/ExternalAPIService/config';
import { useConfigFocus } from '../focus';
import { AISettingsSelect } from './AISettingsSelect';
import { styles } from './styles';
import { useAISettings } from './useAISettings';

export function AIModelSettings() {
  const { t } = useTranslation();
  const navigation = useNavigation<StackNavigationProp<RootStackParameterList>>();
  const { settings, ready, busy, error, catalog, run } = useAISettings();
  const focus = useConfigFocus();
  const [providerId, setProviderId] = useState(focus.providerId ?? '');
  const [id, setId] = useState<string>();
  const [name, setName] = useState('');
  const [wireModelId, setWireModelId] = useState('');
  const [apiMode, setAPIMode] = useState<AIModel['apiMode']>('chat-completions');
  const [limits, setLimits] = useState({ context: '', input: '', output: '' });
  const focusApplied = useRef(false);
  const provider = settings.providers.find(item => item.id === providerId);
  useEffect(() => {
    if (ready && !provider) setProviderId(settings.defaultModel?.providerId ?? settings.providers.at(0)?.id ?? '');
    if (!focusApplied.current && ready && provider && (focus.field === 'model' || focus.field === 'api-mode')) {
      focusApplied.current = true;
      setId(
        provider.models.find(model => model.id === focus.modelId)?.id ?? provider.models.find(model => model.id === settings.defaultModel?.modelId)?.id ??
          provider.models.at(0)?.id,
      );
    }
  }, [provider, settings, focus.field, focus.modelId, ready]);
  useEffect(() => {
    const model = provider?.models.find(item => item.id === id);
    setName(model?.name ?? '');
    setWireModelId(model?.wireModelId ?? '');
    setAPIMode(model?.apiMode ?? 'chat-completions');
    setLimits({
      context: model?.limit?.context?.toString() ?? '',
      input: model?.limit?.input?.toString() ?? '',
      output: model?.limit?.output?.toString() ?? '',
    });
  }, [id, provider]);
  return (
    <View style={styles.container}>
      <Text>{t('AISettings.ModelHelp')}</Text>
      {!settings.providers.length && ready && (
        <>
          <Text>{t('AISettings.AddProviderFirst')}</Text>
          <Button
            mode='contained'
            onPress={() => {
              navigation.navigate('ConfigDetail', { page: 'external-api' });
            }}
          >
            {t('AISettings.AddProvider')}
          </Button>
        </>
      )}
      {!!settings.providers.length && (
        <AISettingsSelect
          label={t('AISettings.Providers')}
          value={providerId}
          disabled={busy}
          options={settings.providers.map(item => ({ value: item.id, label: item.name }))}
          onChange={value => {
            setProviderId(value);
            setId(undefined);
          }}
        />
      )}
      {settings.providers.some(item => item.models.length > 0) && (
        <AISettingsSelect
          label={t('AISettings.DefaultModel')}
          value={settings.defaultModel ? JSON.stringify([settings.defaultModel.providerId, settings.defaultModel.modelId]) : undefined}
          disabled={busy}
          options={settings.providers.flatMap(item =>
            item.models.map(model => ({ value: JSON.stringify([item.id, model.id]), label: item.name + ' · ' + model.name, description: model.wireModelId }))
          )}
          onChange={value => {
            const [selectedProvider, selectedModel] = JSON.parse(value) as [string, string];
            void run(() => setDefaultAIModel(selectedProvider, selectedModel));
          }}
        />
      )}
      {settings.providers.some(item => item.models.length > 0) && !settings.defaultModel && <Text>{t('AISettings.NoDefault')}</Text>}
      {!!provider && (
        <>
          {!!provider.models.length && (
            <AISettingsSelect
              label={t('AISettings.Models')}
              value={id}
              disabled={busy}
              options={provider.models.map(model => ({ value: model.id, label: model.name, description: model.wireModelId }))}
              onChange={setId}
            />
          )}
          {!!provider.models.length && (
            <Button
              disabled={busy}
              onPress={() => {
                setId(undefined);
                setName('');
                setWireModelId('');
              }}
            >
              {t('AISettings.AddModel')}
            </Button>
          )}
          {!id && !!catalog?.providers.find(item => item.id === provider.catalogProviderId)?.models.length && (
            <AISettingsSelect
              label={t('AISettings.ModelPreset')}
              disabled={busy}
              options={(catalog.providers.find(item => item.id === provider.catalogProviderId)?.models ?? []).map(model => ({
                value: model.id,
                label: model.name,
                description: model.id,
              }))}
              onChange={value => {
                const model = catalog.providers.find(item => item.id === provider.catalogProviderId)?.models.find(item => item.id === value);
                if (model) {
                  setName(model.name);
                  setWireModelId(model.id);
                }
              }}
            />
          )}
          <TextInput label={t('AISettings.ModelName')} value={name} onChangeText={setName} disabled={busy} />
          <TextInput
            label={t('AISettings.ProviderModelName')}
            value={wireModelId}
            onChangeText={setWireModelId}
            autoCapitalize='none'
            autoCorrect={false}
            autoFocus={focus.field === 'model'}
            disabled={busy}
          />
          <Text>{t('ExternalAPI.ApiMode')}</Text>
          <SegmentedButtons
            value={apiMode}
            onValueChange={value => {
              setAPIMode(value);
            }}
            buttons={[
              { value: 'chat-completions', label: t('ExternalAPI.ApiModeChatCompletions'), disabled: busy },
              { value: 'responses', label: t('ExternalAPI.ApiModeResponses'), disabled: busy },
            ]}
          />
          {(['context', 'input', 'output'] as const).map(key => (
            <TextInput
              key={key}
              label={t(`Workflow.Limit_${key}`)}
              value={limits[key]}
              onChangeText={text => {
                setLimits(previous => ({ ...previous, [key]: text }));
              }}
              keyboardType='number-pad'
              disabled={busy}
            />
          ))}
          <Button
            mode='contained'
            loading={busy}
            disabled={busy}
            onPress={() => {
              const limit = Object.fromEntries(Object.entries(limits).filter(([, text]) => text.trim()).map(([key, text]) => [key, Number(text)]));
              void run(() => saveAIModel(providerId, { id, name, wireModelId, apiMode, limit })).then(value => {
                const saved = value?.providers.find(item => item.id === providerId);
                if (saved) setId(id ?? saved.models[saved.models.length - 1].id);
              });
            }}
          >
            {t('AISettings.SaveModel')}
          </Button>
          {!!id && (
            <Button
              disabled={busy}
              onPress={() => {
                Alert.alert(t('AISettings.DeleteModel'), t('AISettings.DeleteModelHelp'), [{ text: t('AISettings.Cancel'), style: 'cancel' }, {
                  text: t('AISettings.Delete'),
                  style: 'destructive',
                  onPress: () => {
                    void run(() => removeAIModel(providerId, id)).then(value => {
                      if (value) setId(undefined);
                    });
                  },
                }]);
              }}
            >
              {t('AISettings.DeleteModel')}
            </Button>
          )}
        </>
      )}
      {!!error && <Text accessibilityRole='alert'>{t(error)}</Text>}
    </View>
  );
}
