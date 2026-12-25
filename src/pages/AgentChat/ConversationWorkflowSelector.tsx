import { sharedWorkflowId } from 'memeloop/mobile';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'react-native';
import { groupMobileWorkflows, mobilePersonaChoices, type MobileWorkflowChoice } from '../../services/AgentLoopService/workflows';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { ConfirmPersonaSwitch } from '../../services/AgentStorageService/personaSwitch';
import { AISettingsSelect } from '../Config/AI/AISettingsSelect';
import type { MobileAgentSessionClients } from './agentSessionClients';

export function ConversationWorkflowSelector({ conversationId, definitionId, localPeerId, disabled, switchWorkflow }: {
  conversationId: string;
  definitionId: string;
  localPeerId: string;
  disabled: boolean;
  switchWorkflow: MobileAgentSessionClients['switchWorkflow'];
}) {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<MobileWorkflowChoice[]>([]);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    void mobilePersonaChoices(mobileAgentStorage, definitionId).then(result => {
      if (active) setChoices(result);
    }, () => {
      if (active) setChoices([]);
    });
    return () => {
      active = false;
    };
  }, [definitionId]);
  const current = choices.find(choice => choice.definitionId === definitionId);
  if (!current || choices.length < 2) return null;
  const workflows = groupMobileWorkflows(choices, definitionId);
  const personas = choices.filter(choice => choice.key === current.key);
  const select = (choice?: MobileWorkflowChoice, confirmed?: Record<string, unknown>) => {
    if (!choice || choice.definitionId === definitionId || pending.current || disabled) return;
    pending.current = true;
    setSaving(true);
    void switchWorkflow(conversationId, localPeerId, definitionId, choice.definitionId, ...confirmed ? [confirmed] : []).catch((error: unknown) => {
      if (error instanceof ConfirmPersonaSwitch) {
        Alert.alert(t('Persona.Label'), t('Persona.ReplaceEdits'), [
          { text: t('Common.Cancel'), style: 'cancel' },
          {
            text: t('Persona.Switch'),
            onPress: () => {
              select(choice, error.previous);
            },
          },
        ]);
        return;
      }
      Alert.alert(t('Persona.Label'), t('AgentChat.GenericErrorMessage'));
    }).finally(() => {
      pending.current = false;
      setSaving(false);
    });
  };
  return (
    <>
      {workflows.length > 1 && (
        <AISettingsSelect
          compact
          label={t('Workflow.Label')}
          value={current.key}
          options={workflows.map(choice => ({
            value: choice.key,
            label: choice.key === sharedWorkflowId ? t('Workflow.Builtin') : choice.key.split('/').pop() || choice.key,
            description: choice.persona,
          }))}
          disabled={disabled || saving}
          onChange={key => {
            select(workflows.find(item => item.key === key));
          }}
        />
      )}
      {personas.length > 1 && (
        <AISettingsSelect
          compact
          label={t('Persona.Label')}
          value={definitionId}
          options={personas.map(choice => ({ value: choice.definitionId, label: choice.persona }))}
          disabled={disabled || saving}
          onChange={id => {
            select(personas.find(item => item.definitionId === id));
          }}
        />
      )}
    </>
  );
}
