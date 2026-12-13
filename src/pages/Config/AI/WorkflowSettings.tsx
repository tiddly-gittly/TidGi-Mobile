import { getBuiltinLoopProfiles, resolveWorkflowSettings, type WorkflowSetting } from 'memeloop/mobile';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { List, Switch, Text, TextInput } from 'react-native-paper';
import { inspectMobileWorkflow, workflowFields, workflowKey, workflowLabel } from '../../../services/AgentLoopService/workflows';
import { mobileAgentStorage } from '../../../services/AgentStorageService';
import { useConfigStore } from '../../../store/config';
import { AISettingsSelect } from './AISettingsSelect';
import { styles } from './styles';
import { useAISettings } from './useAISettings';

interface WorkflowGroup {
  key: string;
  scriptName?: string;
  names: string[];
  fields: Record<string, WorkflowSetting>;
}

/** Inspect admitted scripts without creating a model client or starting a run. */
async function listWorkflows() {
  const groups = new Map<string, WorkflowGroup>();
  const profiles = new Map([...await mobileAgentStorage.listAgentDefinitions(), ...getBuiltinLoopProfiles()].map(profile => [profile.id, profile]));
  for (const profile of profiles.values()) {
    const key = workflowKey(profile);
    const existing = groups.get(key);
    if (existing) {
      existing.names.push(profile.name);
      continue;
    }
    const capabilities = await inspectMobileWorkflow(mobileAgentStorage, profile).catch(() => undefined);
    if (!capabilities) continue;
    const scriptName = profile.scriptReference?.kind === 'source' ? profile.scriptReference.name?.trim() : undefined;
    groups.set(key, { key, scriptName, names: [profile.name], fields: workflowFields(capabilities) });
  }
  return [...groups.values()].filter(group => Object.keys(group.fields).length > 0);
}

function NumberField({ label, percent, value, save }: { label: string; percent: boolean; value?: number; save: (value: number) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(value === undefined ? '' : String(percent ? Number((value * 100).toFixed(6)) : value));
  const number = Number(text);
  const invalid = !text.trim() || !Number.isFinite(number) || (percent && (number <= 0 || number > 100));
  return (
    <>
      <TextInput
        label={percent ? `${label} (%)` : label}
        keyboardType='decimal-pad'
        value={text}
        error={invalid}
        onChangeText={next => {
          setText(next);
          const parsed = Number(next);
          if (next.trim() && Number.isFinite(parsed) && (!percent || (parsed > 0 && parsed <= 100))) save(percent ? parsed / 100 : parsed);
        }}
      />
      {invalid && <Text accessibilityRole='alert'>{t(percent ? 'Workflow.InvalidPercent' : 'Workflow.InvalidNumber')}</Text>}
    </>
  );
}

export function WorkflowSettings() {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<WorkflowGroup[]>();
  const [failed, setFailed] = useState(false);
  const { settings } = useAISettings();
  const saved = useConfigStore(state => state.workflowSettings);
  const smallModel = useConfigStore(state => state.smallModel);
  const set = useConfigStore(state => state.set);
  useEffect(() => {
    let active = true;
    void listWorkflows().then(result => {
      if (active) setGroups(result);
    }, () => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, []);
  const models = settings.providers.flatMap(provider =>
    provider.models.map(model => ({
      value: JSON.stringify([provider.id, model.id]),
      label: `${provider.name} · ${model.name}`,
      description: model.wireModelId,
    }))
  );
  const smallModelId = smallModel ? JSON.stringify([smallModel.providerId, smallModel.modelId]) : '';
  const defaultModel = models.find(model => model.value === JSON.stringify([settings.defaultModel?.providerId, settings.defaultModel?.modelId]));
  return (
    <View style={styles.container}>
      <Text>{t('Workflow.LocalOnly')}</Text>
      {failed && <Text accessibilityRole='alert'>{t('ExternalAPI.ErrorStorage')}</Text>}
      {groups?.some(group => Object.values(group.fields).some(field => field.type === 'model' && field.options?.some(option => option.id === 'free'))) && (
        <AISettingsSelect
          label={t('Workflow.SmallModel')}
          value={models.some(model => model.value === smallModelId) ? smallModelId : ''}
          options={[{ value: '', label: [t('Workflow.UseDefaultModel'), defaultModel?.label].filter(Boolean).join(' · ') }, ...models]}
          onChange={value => {
            const [providerId, modelId] = value ? JSON.parse(value) as [string, string] : [];
            set({ smallModel: providerId && modelId ? { providerId, modelId } : undefined });
          }}
        />
      )}
      {groups?.map(group => (
        <List.Accordion
          key={group.key}
          title={group.key === 'builtin:agent-tool-loop/default' ? t('Workflow.Builtin') : group.scriptName || group.names.join(', ')}
          description={group.key === 'builtin:agent-tool-loop/default' || group.scriptName ? group.names.join(', ') : undefined}
          descriptionNumberOfLines={4}
        >
          <View style={styles.container}>
            {Object.entries(group.fields).map(([key, field]) => {
              const label = workflowLabel(field.label, t);
              const value = resolveWorkflowSettings({ settings: { [key]: field } }, saved[group.key])[key];
              const save = (next: number | string | boolean) => {
                const current = useConfigStore.getState().workflowSettings;
                set({ workflowSettings: { ...current, [group.key]: { ...current[group.key], [key]: next } } });
              };
              if (field.type === 'boolean') {
                return <List.Item key={key} title={label} right={() => <Switch accessibilityLabel={label} value={value === true} onValueChange={save} />} />;
              }
              if (field.type === 'number') {
                return <NumberField key={key} label={label} percent={field.format === 'percent'} value={typeof value === 'number' ? value : undefined} save={save} />;
              }
              return (
                <AISettingsSelect
                  key={key}
                  label={label}
                  value={typeof value === 'string' ? value : undefined}
                  options={(field.options ?? []).map(option => ({ label: workflowLabel(option.label, t), value: option.id }))}
                  onChange={save}
                />
              );
            })}
          </View>
        </List.Accordion>
      ))}
    </View>
  );
}
