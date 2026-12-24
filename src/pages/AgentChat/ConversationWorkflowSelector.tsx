import { sharedWorkflowId } from 'memeloop/mobile';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'react-native';
import { type MobileWorkflowChoice, mobileWorkflowChoices } from '../../services/AgentLoopService/workflows';
import { mobileAgentStorage } from '../../services/AgentStorageService';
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
    void mobileWorkflowChoices(mobileAgentStorage, definitionId).then(result => {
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
  return (
    <AISettingsSelect
      compact
      label={t('Workflow.Label')}
      value={current.key}
      options={choices.map(choice => ({
        value: choice.key,
        label: choice.key === sharedWorkflowId ? t('Workflow.Builtin') : choice.key.split('/').pop() || choice.key,
        description: choice.assistant,
      }))}
      disabled={disabled || saving}
      onChange={key => {
        const choice = choices.find(item => item.key === key);
        if (!choice || key === current.key || pending.current || disabled) return;
        pending.current = true;
        setSaving(true);
        void switchWorkflow(conversationId, localPeerId, definitionId, choice.definitionId).catch(() => {
          Alert.alert(t('Workflow.Label'), t('AgentChat.GenericErrorMessage'));
        }).finally(() => {
          pending.current = false;
          setSaving(false);
        });
      }}
    />
  );
}
