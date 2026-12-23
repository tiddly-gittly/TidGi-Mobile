import { getReasoningEffortLabels, NativeModelParameterFields, NativePromptExecutionInspector, type NativePromptExecutionInspectorHandle } from '@memeloop/react-ui/native';
import { randomUUID } from 'expo-crypto';
import type { AgentDeviceRpcClient, ConversationModelParameters, PromptNode, PromptPreviewPreparedExecution } from 'memeloop/mobile';
import { assertAgentModelConfig, PromptPreviewAuditSessionStore } from 'memeloop/mobile';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, ScrollView, StyleSheet, View } from 'react-native';
import { ActivityIndicator, Appbar, Button, Text, TextInput, useTheme } from 'react-native-paper';
import { getActiveMobileAgentLoopService, type MobileAgentLoopService } from '../../services/AgentLoopService';
import { resolveMobileCatalogModel } from '../../services/AgentLoopService/modelRoutes';
import { promptAtPath } from '../../services/AgentLoopService/promptSource';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { createSecureDurableId } from '../../services/SecureIdService';
import { saveConversationModel } from './conversationModels';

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
  mode: 'prompt' | 'parameters';
  draft?: string;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const [source, setSource] = useState<'next' | 'latest'>('next');
  const [template, setTemplate] = useState<{ definitionId: string; prompts: PromptNode[] }>();
  const [edit, setEdit] = useState<{ path: string[]; label: string; text: string; initial: string }>();
  const [refresh, setRefresh] = useState(0);
  const [audit, setAudit] = useState<PromptPreviewPreparedExecution>();
  const [model, setModel] = useState<ConversationModelParameters>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const remoteParameters = useRef(false);
  const inspectorReference = useRef<NativePromptExecutionInspectorHandle>(null);
  // Audit tokens cannot contain the ':' separator used by durable event IDs.
  const store = useMemo(() => new PromptPreviewAuditSessionStore({ createSessionId: randomUUID, createRevision: randomUUID }), []);
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    setFailed(false);
    setAudit(undefined);
    setTemplate(undefined);
    setEdit(undefined);
    const requestId = createSecureDurableId('prompt-request');
    let prepared: PromptPreviewPreparedExecution | undefined;
    const release = (value: PromptPreviewPreparedExecution) => {
      const request = { sessionId: value.sessionId, expectedRevision: value.revision };
      if (client) void client.releasePromptPreviewAuditSession({ ...request, conversationId }).catch(() => undefined);
      else store.release(request);
    };
    void (async () => {
      if (mode === 'parameters') {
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
        if (client) {
          prepared = await client.preparePromptPreviewExecutionModelRequest(
            { conversationId, requestId, ...(source === 'latest' ? { source: 'last-request' as const } : draft === undefined ? {} : { inputText: draft }) },
            { signal: abort.signal },
          );
        } else if (source === 'latest') {
          // Inspecting history must not create a runtime or reconfigure an active provider.
          const snapshot = getActiveMobileAgentLoopService()?.getLatestModelRequest(conversationId);
          if (!snapshot) return;
          prepared = store.createSession(snapshot);
        } else {
          const result = await (await getLoopService()).preparePromptPreview(conversationId, draft, abort.signal);
          abort.signal.throwIfAborted();
          prepared = store.createSession({ request: result.prepared.request, provenance: result.prepared.provenance });
          const prompts = result.definition.agentFrameworkConfig?.prompts;
          if (prompts?.length) setTemplate({ definitionId: result.definitionId, prompts });
        }
        if (abort.signal.aborted) release(prepared);
        else setAudit(prepared);
      }
    })().catch((error: unknown) => {
      if (client && source === 'latest' && error instanceof Error && error.message === 'prompt_preview_last_request_unavailable') return;
      if (!abort.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!abort.signal.aborted) setBusy(false);
    });
    return () => {
      abort.abort();
      if (prepared) release(prepared);
      else if (client && mode === 'prompt') void client.cancelPromptPreview({ conversationId, requestId }).catch(() => undefined);
    };
  }, [client, conversationId, draft, getLoopService, mode, refresh, source, store]);
  const back = () => {
    if (edit) {
      if (!busy) {
        setEdit(undefined);
        setFailed(false);
      }
    } else if (!inspectorReference.current?.handleBack()) onClose();
  };
  const saveSource = async () => {
    if (!template || !edit || busy || client || source !== 'next') return;
    setBusy(true);
    setFailed(false);
    try {
      const service = await getLoopService();
      await service.savePromptSource(conversationId, template.definitionId, template.prompts, edit.path, edit.text);
      setRefresh(value => value + 1);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const save = async () => {
    if (!model) return;
    setBusy(true);
    setFailed(false);
    try {
      if (!client) await (await getLoopService()).setConversationModelParameters(conversationId, model.selection);
      else if (remoteParameters.current) await client.setConversationModelParameters({ conversationId, selection: model.selection });
      else await saveConversationModel(mobileAgentStorage, conversationId, localPeerId, model.selection, createSecureDurableId('model-parameters'), { expected: model.selection });
      onClose();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <Modal visible animationType='slide' onRequestClose={back}>
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Appbar.Header>
          <Appbar.BackAction accessibilityLabel={t('AgentChat.Preview.Back')} onPress={back} />
          <Appbar.Content title={t(mode === 'prompt' ? 'AgentChat.Prompt' : 'AgentChat.ModelParameters')} />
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
        {mode === 'prompt' && source === 'latest' && !busy && !failed && !audit && (
          <Text testID='prompt-preview-no-latest' style={styles.content}>{t(client ? 'AgentChat.Preview.NoRemoteLatest' : 'AgentChat.Preview.NoLatest')}</Text>
        )}
        {edit && (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            <Text>{t('AgentChat.Preview.EditScope')}</Text>
            <TextInput
              testID='prompt-source-text'
              label={edit.label}
              multiline
              editable={!busy}
              value={edit.text}
              onChangeText={text => {
                setEdit({ ...edit, text });
              }}
            />
            <Button testID='prompt-source-save' mode='contained' disabled={busy || edit.text === edit.initial} onPress={saveSource}>
              {t('Common.Save')}
            </Button>
            <Button disabled={busy} onPress={back}>{t('Common.Cancel')}</Button>
          </ScrollView>
        )}
        {audit && !edit && (
          <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps='handled'>
            {source === 'next' && <Text variant='bodySmall'>{t('AgentChat.Preview.NextDescription')}</Text>}
            <NativePromptExecutionInspector
              key={audit.sessionId}
              ref={inspectorReference}
              onFieldSelect={!client && source === 'next' && template
                ? path => {
                  const node = promptAtPath(template.prompts, path);
                  if (!node) {
                    setFailed(true);
                    return;
                  }
                  const text = node.text ?? '';
                  setEdit({ path, label: node.caption || node.id, initial: text, text });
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
              audit={audit}
              controller={{
                getAuditPage: async (request, options) => client ? client.getPromptPreviewAuditPage({ ...request, conversationId }, options) : store.getPage(request),
                getAuditDetail: async (request, options) => client ? client.getPromptPreviewAuditDetail({ ...request, conversationId }, options) : store.getDetail(request),
              }}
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
