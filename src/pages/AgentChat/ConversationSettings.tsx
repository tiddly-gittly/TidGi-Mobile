import {
  getReasoningEffortLabels,
  NativeModelParameterFields,
  NativePromptExecutionInspector,
  type NativePromptExecutionInspectorHandle,
  NativePromptTreeEditor,
} from '@memeloop/react-ui/native';
import type { AgentDeviceRpcClient, ConversationModelParameters, PersonaContributions, PromptNode } from 'memeloop/mobile';
import { assertAgentModelConfig } from 'memeloop/mobile';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, ScrollView, StyleSheet, View } from 'react-native';
import { ActivityIndicator, Appbar, Button, Checkbox, Text, TextInput, useTheme } from 'react-native-paper';
import type { MobileAgentLoopService } from '../../services/AgentLoopService';
import { resolveMobileCatalogModel } from '../../services/AgentLoopService/modelRoutes';
import { promptAtPath, promptTreeAtPath } from '../../services/AgentLoopService/promptSource';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { createSecureDurableId } from '../../services/SecureIdService';
import { saveConversationModel } from './conversationModels';
import { type ConversationOptions, readConversationOptions, saveConversationOptions } from './conversationOptions';
import { type ConversationPromptAudit, openConversationPromptAudit, promptComparisonProps } from './conversationPromptAudit';

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, gap: 16 },
  tabs: { flexDirection: 'row', paddingHorizontal: 16, gap: 8 },
  scroll: { flex: 1 },
});

export function ConversationSettings({ conversationId, localPeerId, client, getLoopService, mode, draft, onClose }: {
  conversationId: string;
  localPeerId: string;
  client?: AgentDeviceRpcClient;
  getLoopService: () => Promise<MobileAgentLoopService>;
  mode: 'prompt' | 'parameters' | 'conversation';
  draft?: string;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const [source, setSource] = useState<'next' | 'latest'>('next');
  const promptContext = useMemo(() => ({ conversationId, client, getLoopService, draft }), [conversationId, client, getLoopService, draft]);
  const [session, setSession] = useState<ConversationPromptAudit>();
  const audit = session?.audit;
  const [edit, setEdit] = useState<{ path?: string[]; slot?: string; updated?: PersonaContributions; initial: PromptNode[] }>();
  const editedTree = edit?.slot === undefined ? edit?.updated?.prompts : edit.updated?.promptTrees?.[edit.slot];
  const [refresh, setRefresh] = useState(0);
  const [model, setModel] = useState<ConversationModelParameters>();
  const [options, setOptions] = useState<ConversationOptions>();
  const template = session?.template ?? options?.template;
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const remoteParameters = useRef(false);
  const inspectorReference = useRef<NativePromptExecutionInspectorHandle>(null);
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    setFailed(false);
    setSession(undefined);
    setEdit(undefined);
    let prepared: ConversationPromptAudit | null = null;
    void (async () => {
      if (mode === 'conversation') {
        const value = await readConversationOptions(mobileAgentStorage, conversationId, abort.signal, getLoopService, client);
        if (!abort.signal.aborted) setOptions(value);
      } else if (mode === 'parameters') {
        // A newly picked model may not have reached the execution host yet.
        // Explicit owners are editable here even for a remote-only definition.
        const meta = await mobileAgentStorage.getConversationMeta(conversationId, { signal: abort.signal });
        if (!meta) throw new Error('mobile_conversation_not_found');
        const override = meta.instanceDelta?.modelConfig;
        if (override !== undefined) assertAgentModelConfig(override);
        abort.signal.throwIfAborted();
        remoteParameters.current = Boolean(client && !override?.ownerPeerId);
        if (client && override?.ownerPeerId) {
          const { accounts } = await client.listExecutionModels({ conversationId, definitionId: meta.definitionId }, { signal: abort.signal });
          const account = accounts.find(item => item.ownerPeerId === override.ownerPeerId && item.providerId === override.providerId);
          const route = account?.models.find(item => item.modelId === override.modelId);
          if (!route) throw new Error('peer_model_route_unavailable');
          const catalog = account?.catalogProvider?.models.find(item => item.id === route.modelId || item.id === route.wireModelId);
          if (!abort.signal.aborted) setModel({ selection: override, model: catalog ?? resolveMobileCatalogModel(override.providerId, route.wireModelId) });
          return;
        }
        const value = client
          ? await client.getConversationModelParameters({ conversationId }, { signal: abort.signal })
          : await (await getLoopService()).getConversationModelParameters(conversationId);
        if (!abort.signal.aborted) setModel(value);
      } else {
        prepared = await openConversationPromptAudit(promptContext, source, abort.signal);
        if (!prepared) return;
        if (abort.signal.aborted) prepared.release();
        else setSession(prepared);
      }
    })().catch(() => {
      if (!abort.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!abort.signal.aborted) setBusy(false);
    });
    return () => {
      abort.abort();
      prepared?.release();
    };
  }, [client, conversationId, getLoopService, mode, promptContext, refresh, source]);
  const back = () => {
    if (edit) {
      if (!busy) {
        setEdit(undefined);
        setFailed(false);
      }
    } else if (!inspectorReference.current?.handleBack()) onClose();
  };
  const saveSource = async () => {
    if (!template || !edit?.updated || !editedTree || editedTree === edit.initial || busy || client || source !== 'next') return;
    setBusy(true);
    setFailed(false);
    try {
      const service = await getLoopService();
      await service.savePromptTree(conversationId, template.definitionId, edit.initial, editedTree, edit.slot);
      if (options?.template) {
        setOptions({ ...options, template: { ...options.template, contributions: edit.updated } });
        setEdit(undefined);
        setBusy(false);
      } else setRefresh(value => value + 1);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const save = async () => {
    if (busy || (!model && !options)) return;
    setBusy(true);
    setFailed(false);
    try {
      if (options) await saveConversationOptions(mobileAgentStorage, options, localPeerId, createSecureDurableId('conversation-settings'));
      else if (model) {
        if (!client) await (await getLoopService()).setConversationModelParameters(conversationId, model.selection);
        else if (remoteParameters.current) await client.setConversationModelParameters({ conversationId, selection: model.selection });
        else {
          await saveConversationModel(mobileAgentStorage, conversationId, localPeerId, model.selection, createSecureDurableId('model-parameters'), {
            expected: model.selection,
          });
        }
      }
      onClose();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const treeActions = template && !client && source === 'next' && (
    <View>
      {[undefined, ...Object.keys(template.contributions?.promptTrees ?? {})].map(slot => (
        <Button
          key={slot ?? ''}
          testID={slot === undefined ? 'prompt-tree-main' : `prompt-tree-named-${slot}`}
          disabled={busy}
          onPress={() => {
            const initial = (slot === undefined ? template.contributions?.prompts : template.contributions?.promptTrees?.[slot]) ?? [];
            setEdit({ slot, initial });
          }}
        >
          {slot ? t('Persona.NamedTree', { slot }) : t('Persona.EditTree')}
        </Button>
      ))}
    </View>
  );
  return (
    <Modal visible animationType='slide' onRequestClose={back}>
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Appbar.Header>
          <Appbar.BackAction accessibilityLabel={t('AgentChat.Preview.Back')} onPress={back} />
          <Appbar.Content title={t(mode === 'conversation' ? 'AgentChat.ConversationSettings' : mode === 'prompt' ? 'AgentChat.Prompt' : 'AgentChat.ModelParameters')} />
        </Appbar.Header>
        {mode === 'prompt' && !edit && (
          <View style={styles.tabs}>
            {(['next', 'latest'] as const).map(tab => (
              <Button
                key={tab}
                testID={`prompt-preview-${tab}`}
                style={styles.container}
                mode={source === tab ? 'contained-tonal' : 'outlined'}
                accessibilityState={{ selected: source === tab }}
                onPress={() => {
                  setSource(tab);
                }}
              >
                {t(tab === 'next' ? 'AgentChat.Preview.Next' : 'AgentChat.Preview.Latest')}
              </Button>
            ))}
          </View>
        )}
        {failed && <Text accessibilityRole='alert'>{t(edit ? 'AgentChat.Preview.SaveFailed' : 'AgentChat.GenericErrorMessage')}</Text>}
        {busy && <ActivityIndicator />}
        {options && !edit && (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            <TextInput
              testID='conversation-title'
              label={t('Title')}
              value={options.title}
              editable={!busy}
              onChangeText={title => {
                setOptions({ ...options, title });
              }}
            />
            {treeActions}
            {options.tools.length > 0 && <Text variant='titleMedium'>{t('AgentChat.ConversationTools')}</Text>}
            {options.tools.map(id => {
              const disabled = options.disabledTools.includes(id);
              return (
                <Checkbox.Item
                  key={id}
                  label={id}
                  status={disabled ? 'unchecked' : 'checked'}
                  disabled={busy}
                  onPress={() => {
                    setOptions({ ...options, disabledTools: disabled ? options.disabledTools.filter(tool => tool !== id) : [...options.disabledTools, id] });
                  }}
                />
              );
            })}
            <Button testID='conversation-settings-save' mode='contained' disabled={busy || (options.title !== options.initial.title && !options.title.trim())} onPress={save}>
              {t('Common.Save')}
            </Button>
          </ScrollView>
        )}
        {mode === 'prompt' && source === 'latest' && !busy && !failed && !audit && (
          <Text testID='prompt-preview-no-latest' style={styles.content}>{t(client ? 'AgentChat.Preview.NoRemoteLatest' : 'AgentChat.Preview.NoLatest')}</Text>
        )}
        {edit && (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            <Text>{t('AgentChat.Preview.EditScope')}</Text>
            <NativePromptTreeEditor
              slot={edit.slot}
              contributions={edit.updated ?? template?.contributions}
              formFieldsToScrollTo={edit.path}
              disabled={busy}
              labels={{
                addPrompt: t('Persona.AddPrompt'),
                addGroup: t('Persona.AddGroup'),
                group: t('Persona.Group'),
                insertAfter: t('Persona.InsertAfter'),
                moveUp: t('Persona.MoveUp'),
                moveDown: t('Persona.MoveDown'),
                enable: t('Persona.Enable'),
                disable: t('Persona.Disable'),
                remove: t('Persona.Remove'),
                caption: t('Persona.Caption'),
                text: t('Persona.Text'),
                inline: t('Persona.Inline'),
                role: (role: NonNullable<PromptNode['role']>) => t(`AgentChat.Preview.Roles.${role}`, { defaultValue: role }),
              }}
              onChange={updated => {
                setEdit({ ...edit, updated });
              }}
            />
            <Button testID='prompt-source-save' mode='contained' disabled={busy || !editedTree || editedTree === edit.initial} onPress={saveSource}>
              {t('Common.Save')}
            </Button>
            <Button disabled={busy} onPress={back}>{t('Common.Cancel')}</Button>
          </ScrollView>
        )}
        {session && !edit && (
          <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            {source === 'next' && <Text variant='bodySmall'>{t('AgentChat.Preview.NextDescription')}</Text>}
            {treeActions}
            <NativePromptExecutionInspector
              key={session.audit.sessionId}
              ref={inspectorReference}
              {...promptComparisonProps(promptContext, source, i18n)}
              onFieldSelect={!client && source === 'next' && template
                ? path => {
                  const prompts = promptTreeAtPath(template.contributions, path);
                  const node = prompts && promptAtPath(prompts, path);
                  if (!node) {
                    setFailed(true);
                    return;
                  }
                  setEdit({ path, slot: path[0] === 'promptTrees' ? path[1] : undefined, initial: prompts });
                }
                : undefined}
              labels={{
                tree: t('AgentChat.Preview.Tree'),
                flat: t('AgentChat.Preview.Flat'),
                request: t('AgentChat.Preview.Request'),
                back: t('AgentChat.Preview.Back'),
                earlier: t('AgentChat.Preview.Earlier'),
                later: t('AgentChat.Preview.Later'),
                loading: t('AgentChat.Loading'),
                error: t('AgentChat.GenericErrorMessage'),
                empty: t('AgentChat.Preview.Empty'),
                editSource: t('AgentChat.Preview.EditSource'),
                source: source => t(`AgentChat.Preview.Sources.${source}`),
                role: role => t(`AgentChat.Preview.Roles.${role}`, { defaultValue: role }),
              }}
              audit={session.audit}
              controller={session.controller}
            />
          </ScrollView>
        )}
        {model && (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            <Text variant='titleMedium'>{model.model?.name ?? model.selection.modelId}</Text>
            <NativeModelParameterFields
              reasoningEffortLabels={getReasoningEffortLabels(i18n.language)}
              labels={{
                reasoningEffort: t('AgentChat.Parameters.ReasoningEffort'),
                temperature: t('AgentChat.Parameters.Temperature'),
                maxOutputTokens: t('AgentChat.Parameters.MaxOutputTokens'),
                defaultValue: t('AgentChat.Parameters.Default'),
                unavailable: t('AgentChat.Parameters.Unavailable'),
              }}
              model={model.model}
              value={model.selection.parameters ?? {}}
              disabled={busy}
              onChange={parameters => {
                setModel({ ...model, selection: { ...model.selection, parameters } });
              }}
            />
            <Button
              mode='contained'
              disabled={busy}
              onPress={() => {
                void save();
              }}
            >
              {t('Common.Save', { defaultValue: 'Save' })}
            </Button>
          </ScrollView>
        )}
      </View>
    </Modal>
  );
}
