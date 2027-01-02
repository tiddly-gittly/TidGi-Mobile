import type { MemeLoopChatErrorPresentation } from '@memeloop/react-ui/chat/core';
import {
  AgentSessionProvider,
  ConversationTimelineWindowController,
  createAgentRunLogDetailLoader,
  createMessageTextDetailLoader,
  getBackgroundTaskLabels,
  getGoalPanelLabels,
  type MemeLoopChatAdapter,
  type MemeLoopMessageDetailLoader,
  NativeAgentChatView,
  NativeBackgroundTaskDialog,
  NativeConversationBindingDialog,
  NativeGoalDialog,
  type NativeMemeLoopSendMessageInput,
  useAgentSession,
  useAgentSessionCoreAdapter,
} from '@memeloop/react-ui/native';
import { useIsFocused } from '@react-navigation/native';
import type { StackScreenProps } from '@react-navigation/stack';
import { setStringAsync } from 'expo-clipboard';
import { readAgentRpcMessageDetailPage } from 'memeloop/mobile';
import {
  type AgentDeviceRpcClient,
  agentRunErrorFromUnknown,
  AgentRunFailure,
  AgentSessionController,
  type ConversationMessageListProjection,
  createAgentDeviceRpcClient,
  createConversationEditingAdapter,
  type Device,
  type GoalClient,
  type MessageDetailPageRequest,
  type RemoteAgentExecutionTarget,
} from 'memeloop/mobile';
import { type FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, Text, View } from 'react-native';
import { Button, IconButton, Menu, useTheme } from 'react-native-paper';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { RootStackParameterList } from '../../App';
import { getActiveMobileAgentLoopService, type MobileAgentLoopService, observeActiveMobileAgentMessages } from '../../services/AgentLoopService';
import { getConfiguredMobileAgentLoopService } from '../../services/AgentLoopService/configuredRuntime';
import { localizedMode } from '../../services/AgentLoopService/workflows';
import { mobileAgentStorage } from '../../services/AgentStorageService';
import { attachmentCacheBytes } from '../../services/AgentStorageService/attachmentCachePolicy';
import { createMobileBackgroundTaskClient } from '../../services/BackgroundTaskService';
import { mobileConversationBindings } from '../../services/ConversationEntryService';
import { selectConversationEntry } from '../../services/ConversationEntryService/entrySelection';
import { deviceNetworkService } from '../../services/DeviceNetworkService';
import { loadAISettings } from '../../services/ExternalAPIService/config';
import { createSecureDurableId } from '../../services/SecureIdService';
import { useConfigStore } from '../../store/config';
import { navigationReference } from '../../utils/RootNavigation';
import { createMobileAgentSessionClients, type MobileAgentSessionClients, startMobileAgentSession } from './agentSessionClients';
import { mobileAttachmentRecovery, presentMobileAttachment } from './attachmentAccess';
import {
  createMobileAttachmentOpener,
  createMobileVisibleAttachmentLoader,
  MOBILE_COMPOSER_ATTACHMENT_MAX_BYTES,
  pickMobileAttachment,
  prepareMobileSendMessage,
  releaseMobilePickedAttachment,
} from './attachmentAdapter';
import { changeMobileExecutionTarget, executionChangeMessageKey } from './changeExecutionTarget';
import { MobileConversationDirectoryController, mobileConversationDirectoryErrorMessageKey } from './conversationDirectory';
import { ConversationHistoryDialog } from './ConversationHistoryDialog';
import { ConversationModelPicker } from './ConversationModelPicker';
import { defaultConversationModel } from './conversationModels';
import { ConversationResourceDialog } from './ConversationResourceDialog';
import { ConversationSettings } from './ConversationSettings';
import { ConversationWikiLayout, type OpenWiki, ResourceMenu, type ResourceMode } from './ConversationWikiLayout';
import { useConversationWikiText, WikiTextProvider } from './ConversationWikiText';
import { ConversationWorkflowSelector } from './ConversationWorkflowSelector';
import { resolveMobileAgentErrorPresentation } from './errorPresentation';
import { getMobileExecutionRuntime } from './executionRuntime';
import { formatMobileTimelineTimestamp, mobileMessageRoleKey } from './localizedFormatting';
import { exportStoredMessage } from './messageExport';
import { RemoteAgentPicker } from './RemoteAgentPicker';
import { mobileExecutionTarget, MobileRemoteExecutionAdapter } from './remoteExecutionAdapter';
import { useConversationBranches } from './useConversationBranches';
import {
  executionHosts,
  LOCAL_EXECUTION_TARGET_ID,
  persistMobileExecutionTarget,
  REMOTE_EXECUTION_TARGET_PREFIX,
  restoredExecutionTargetId,
  selectMobileExecutionTarget,
  useExecutionTargetSelection,
} from './useExecutionTargetSelection';
import { useWorkflowAvailability } from './useLocalGoalAvailability';
import { useMobileExecutionSnapshot } from './useMobileExecutionSnapshot';
import { useMobileParticipants } from './useMobileParticipants';
import { useRemoteConversationSync } from './useRemoteConversationSync';
import { useSessionResource } from './useSessionResource';

const DEFAULT_AGENT_DEFINITION_ID = 'memeloop:general-assistant';

const styles = StyleSheet.create({
  container: { flex: 1 },
  headerTitle: { maxWidth: '100%' },
  headerTitleContent: { flexDirection: 'row-reverse' },
  initializationError: { padding: 16 },
});

type AgentExecutionTarget = NonNullable<MemeLoopChatAdapter['executionTargets']>[number];

function remoteExecutionTargetId(peerId: string): string {
  return `${REMOTE_EXECUTION_TARGET_PREFIX}${peerId}`;
}

function createPortableRequestId(): string {
  return createSecureDurableId('mobile-rpc-request');
}

async function syncExecutionConversation(peerId: string, conversationId: string, signal?: AbortSignal): Promise<void> {
  const result = await deviceNetworkService.syncWithDevice(peerId, { conversationIds: [conversationId], signal });
  if (!result.complete) throw new Error('conversation_sync_incomplete');
}

function safeAgentFailure(error: unknown): AgentRunFailure {
  return error instanceof AgentRunFailure ? error : new AgentRunFailure(agentRunErrorFromUnknown(error));
}

interface AgentChatSessionProps {
  activeExecutionTargetId: string;
  persistedId?: string;
  devices: readonly Device[];
  conversationId: string;
  localPeerId: string;
  setActiveExecutionTargetId: (value: string, persisted?: boolean) => void;
  onConversationChange: (conversationId: string) => Promise<void>;
}

function AgentChatSession({
  activeExecutionTargetId,
  persistedId,
  devices,
  conversationId,
  localPeerId,
  setActiveExecutionTargetId,
  onConversationChange,
}: AgentChatSessionProps) {
  const [sessionStartError, setSessionStartError] = useState<Error>();
  const getLoopService = getConfiguredMobileAgentLoopService;

  const remoteClient = useCallback((peerId: string) =>
    createAgentDeviceRpcClient({
      peerId,
      createRequestId: createPortableRequestId,
      sendRpc: (targetPeerId, method, parameters, options) => deviceNetworkService.sendRpc(targetPeerId, method, parameters, options),
    }), []);

  const [executionAdapter] = useState(() => {
    const adapter = getMobileExecutionRuntime({
      createId: createPortableRequestId,
      createRemoteClient: remoteClient,
      getActiveLocalLoopService: getActiveMobileAgentLoopService,
      getLocalLoopService: getLoopService,
      getDefaultModel: id => defaultConversationModel(mobileAgentStorage, id, localPeerId, loadAISettings),
      localPeerId,
      storage: mobileAgentStorage,
      syncConversation: syncExecutionConversation,
    });
    if (!adapter.getSnapshot(conversationId).target) adapter.switchTarget(conversationId, mobileExecutionTarget(activeExecutionTargetId));
    return adapter;
  });

  const clients = useMemo(() =>
    createMobileAgentSessionClients(mobileAgentStorage, {
      isRemote: id => executionAdapter.getSnapshot(id).target?.kind === 'remote',
      // The coordinator's snapshot owns run lifetime and late errors. The
      // composer can safely release a draft once its run has been admitted.
      send: async (targetConversationId, content, attachment, wikiTiddlers, signal, sendMode) => {
        const metadata = await mobileAgentStorage.getConversationMeta(targetConversationId, { signal });
        const target = executionAdapter.getSnapshot(targetConversationId).target;
        if (target && metadata && !metadata.executionPeerId) {
          await persistMobileExecutionTarget(mobileAgentStorage, targetConversationId, localPeerId, target, createSecureDurableId('mobile-execution-host'));
        }
        return new Promise<void>((resolve, reject) => {
          void executionAdapter.execute(targetConversationId, content, attachment, wikiTiddlers, signal, sendMode, resolve).then(() => {
            resolve();
          }, reject);
        });
      },
      cancel: (targetConversationId, signal) => executionAdapter.cancel(targetConversationId, signal),
      delete: (request, signal) => executionAdapter.delete(request, signal),
      retry: (request, signal) => executionAdapter.retry(request, signal),
      continueConversation: (id, requestId, signal) => executionAdapter.continueConversation(id, requestId, signal),
      subscribeToTransientMessages: observeActiveMobileAgentMessages,
    }), [executionAdapter, localPeerId]);

  const controller = useMemo(() =>
    new AgentSessionController({
      agentInstanceClient: clients.instanceClient,
      conversationClient: clients.conversationClient,
      maxResidentMessages: 50,
      maxResidentBytes: 256 * 1024,
    }), [clients]);
  const timelineController = useMemo(
    () => new ConversationTimelineWindowController(clients.timelineClient),
    [clients.timelineClient],
  );
  useSessionResource(timelineController);

  useExecutionTargetSelection(executionAdapter, conversationId, activeExecutionTargetId, setActiveExecutionTargetId, persistedId);

  useEffect(() => {
    let mounted = true;
    setSessionStartError(undefined);
    startMobileAgentSession(controller, { agentId: conversationId, conversationId }, error => {
      if (mounted) setSessionStartError(safeAgentFailure(error));
    });
    return () => {
      mounted = false;
      controller.stop();
    };
  }, [activeExecutionTargetId, controller, conversationId]);

  return (
    <AgentSessionProvider controller={controller}>
      <AgentChatSessionView
        key={conversationId}
        activeExecutionTargetId={activeExecutionTargetId}
        devices={devices}
        conversationId={conversationId}
        executionAdapter={executionAdapter}
        localPeerId={localPeerId}
        remoteClient={remoteClient}
        sessionStartError={sessionStartError}
        setActiveExecutionTargetId={setActiveExecutionTargetId}
        timelineController={timelineController}
        switchWorkflow={clients.switchWorkflow}
        onConversationChange={onConversationChange}
        getLoopService={getLoopService}
      />
    </AgentSessionProvider>
  );
}

interface AgentChatSessionViewProps extends AgentChatSessionProps {
  switchWorkflow: MobileAgentSessionClients['switchWorkflow'];
  getLoopService: () => Promise<MobileAgentLoopService>;
  executionAdapter: MobileRemoteExecutionAdapter;
  remoteClient: (peerId: string) => AgentDeviceRpcClient;
  sessionStartError?: Error;
  timelineController: ConversationTimelineWindowController;
}

function AgentChatSessionView({
  activeExecutionTargetId,
  devices,
  conversationId,
  executionAdapter,
  localPeerId,
  remoteClient,
  sessionStartError,
  setActiveExecutionTargetId,
  timelineController,
  switchWorkflow,
  onConversationChange,
  getLoopService,
}: AgentChatSessionViewProps) {
  const { i18n, t } = useTranslation();
  const isFocused = useIsFocused();
  const { controller, snapshot } = useAgentSession();
  const goalLabels = getGoalPanelLabels(i18n.language);
  const insets = useSafeAreaInsets();
  const [goalOpen, setGoalOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [resourceMode, setResourceMode] = useState<ResourceMode>();
  const [wiki, setWiki] = useState<OpenWiki>();
  const closeWiki = useCallback(() => {
    setWiki(undefined);
  }, []);
  const executionPeerId = activeExecutionTargetId.startsWith(REMOTE_EXECUTION_TARGET_PREFIX)
    ? activeExecutionTargetId.slice(REMOTE_EXECUTION_TARGET_PREFIX.length)
    : localPeerId;
  const [bindingOpen, setBindingOpen] = useState(false);
  const [settings, setSettings] = useState<{ mode: 'prompt' | 'parameters' | 'conversation'; draft?: string }>();
  const [openingMain, setOpeningMain] = useState(false);
  const [mainConversationError, setMainConversationError] = useState<Error>();
  const hosts = useMemo(() => executionHosts(devices, localPeerId, activeExecutionTargetId), [devices, localPeerId, activeExecutionTargetId]);
  const remoteName = hosts.selected?.displayName || t('AgentChat.OtherDevice');
  const settingsClient = useMemo(() =>
    activeExecutionTargetId.startsWith(REMOTE_EXECUTION_TARGET_PREFIX)
      ? remoteClient(activeExecutionTargetId.slice(REMOTE_EXECUTION_TARGET_PREFIX.length))
      : undefined, [activeExecutionTargetId, remoteClient]);
  const taskOwner = hosts.selected?.trusted ? hosts.selected.peerId : undefined;
  const taskClient = useMemo(() =>
    settingsClient && taskOwner && taskOwner !== localPeerId
      ? createMobileBackgroundTaskClient(settingsClient.backgroundTasks, localPeerId, taskOwner)
      : undefined, [settingsClient, localPeerId, taskOwner]);
  const remoteSession = useRemoteConversationSync(
    isFocused ? settingsClient : undefined,
    conversationId,
    settingsClient ? activeExecutionTargetId.slice(REMOTE_EXECUTION_TARGET_PREFIX.length) : undefined,
    snapshot.agent?.agentDefId,
  );
  const { refresh, renderAssistantText, previewWikiId, renderWiki } = useConversationWikiText(conversationId, localPeerId, executionPeerId, remoteSession.recovery);
  const workflow = useWorkflowAvailability({
    conversationId,
    definitionId: snapshot.agent?.agentDefId,
    remoteClient: settingsClient,
    focused: isFocused,
    refreshKey: actionsOpen,
    remoteRecovery: remoteSession.recovery,
  });
  const goalAvailable = workflow.goal;
  const sendModes = useMemo(() => workflow.sendModes?.map(mode => localizedMode(mode, t)), [workflow.sendModes, t]);
  useEffect(() => {
    if (!goalAvailable) setGoalOpen(false);
  }, [goalAvailable]);
  const goalClient = useMemo<GoalClient>(() =>
    settingsClient?.goals ?? ({
      get: async id => (await getLoopService()).goals.get(id),
      start: async input => (await getLoopService()).goals.start(input),
      pause: async input => (await getLoopService()).goals.pause(input),
      resume: async input => (await getLoopService()).goals.resume(input),
      complete: async input => (await getLoopService()).goals.complete(input),
    }), [settingsClient, getLoopService]);
  const resolveErrorPresentation = useCallback((error: Parameters<typeof resolveMobileAgentErrorPresentation>[0]) => {
    const changeMessage = executionChangeMessageKey(error);
    if (changeMessage) {
      return {
        title: t('AgentChat.ExecutionChangeFailed'),
        message: t(changeMessage),
      };
    }
    return resolveMobileAgentErrorPresentation(error, {
      localize: (messageKey, parameters) => ({ title: t('AgentChat.AgentRunErrorTitle'), message: t(messageKey, { ...parameters }) }),
      settingActionLabel: () => t('AgentChat.ConfigureExternalAPI'),
      ...(settingsClient
        ? {
          remoteSettingsHint: t('AgentChat.ConfigureOnExecutionDevice', {
            deviceName: remoteName,
          }),
        }
        : {}),
    });
  }, [t, settingsClient, remoteName]);
  const handleErrorAction = useCallback((presentation: MemeLoopChatErrorPresentation) => {
    if (!navigationReference.isReady() || presentation.actionId !== 'agent-run-setting' || !presentation.settingTarget) return Promise.resolve();
    setGoalOpen(false);
    const target = presentation.settingTarget;
    if (target.kind === 'provider') {
      navigationReference.navigate('ConfigDetail', {
        page: target.field === 'baseUrl' || target.field === 'apiKey' ? 'external-api' : 'models',
        providerId: target.providerId,
        focusField: target.field === 'apiKey' ? 'api-key' : target.field === 'baseUrl' ? 'base-url' : target.field === 'apiMode' ? 'api-mode' : 'model',
      });
    } else if (target.kind === 'model') {
      navigationReference.navigate('ConfigDetail', { page: 'models', providerId: target.providerId, modelId: target.modelId, focusField: 'model' });
    } else if (target.section === 'network') {
      navigationReference.navigate('ConfigDetail', { page: 'device-network' });
    }
    return Promise.resolve();
  }, []);
  const executionSnapshot = useMobileExecutionSnapshot(executionAdapter, conversationId);
  const loadRunLogDetail = useMemo(() =>
    createAgentRunLogDetailLoader({
      pull: async ({ cursor, limit, maxBytes, message, signal }) => {
        const reference = message.detailRef;
        const targetPeerId = reference?.nodeId;
        if (reference?.type === 'agent-run' && reference.runId && targetPeerId && targetPeerId !== localPeerId) {
          const result = await remoteClient(targetPeerId).pullAgentRunLog({
            conversationId: reference.conversationId ?? message.conversationId,
            runId: reference.runId,
            limit,
            maxBytes,
            ...(cursor ? { cursor } : {}),
          }, { signal });
          return {
            items: result.messages.map(entry => ({
              content: entry.content,
              label: t(mobileMessageRoleKey(entry.role)),
            })),
            truncated: result.hasMoreAfter,
            ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
          };
        }
        const result = await controller.getTurnDetail(
          { turnId: message.turnId, cursor, limit, maxBytes },
          { signal },
        );
        return {
          items: (result?.items ?? []).map(entry => ({
            content: entry.content,
            label: t(mobileMessageRoleKey(entry.role)),
          })),
          truncated: result?.hasMoreAfter ?? false,
          ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
        };
      },
    }), [controller, localPeerId, remoteClient, t]);
  const loadTextDetail = useMemo(() =>
    createMessageTextDetailLoader(async (request: MessageDetailPageRequest, options) => {
      if (request.identity.conversationId !== conversationId) throw new Error('message_detail_conversation_mismatch');
      const local = await mobileAgentStorage.readMessageDetailPage(request, options);
      if (local !== null) return local;
      const target = executionAdapter.getSnapshot(conversationId).target;
      if (target?.kind !== 'remote') return null;
      return readAgentRpcMessageDetailPage(remoteClient(target.peerId), request, options);
    }), [conversationId, executionAdapter, remoteClient]);
  const loadMessageDetail = useMemo<MemeLoopMessageDetailLoader>(() => async (message, request) => {
    if (request.toolInput || request.toolResult) return loadTextDetail(message, request);
    return await loadRunLogDetail(message, request) ?? await loadTextDetail(message, request);
  }, [loadRunLogDetail, loadTextDetail]);
  const exportMessage = useCallback((messageId: string, options: { signal: AbortSignal }) =>
    exportStoredMessage({
      conversationId,
      dialogTitle: t('AgentChat.ExportMessageTitle'),
      messageId,
      reader: mobileAgentStorage,
      signal: options.signal,
    }), [conversationId, t]);
  const autoDownloadAttachments = useConfigStore(state => state.autoDownloadAttachments);
  const attachmentAccess = useMemo(() => {
    const recover = mobileAttachmentRecovery(
      mobileAgentStorage,
      localPeerId,
      remoteClient,
      () => deviceNetworkService.listDevices(),
      deviceNetworkService,
      () => attachmentCacheBytes(useConfigStore.getState().attachmentCacheLimitMiB),
    );
    return {
      loadVisibleAttachments: createMobileVisibleAttachmentLoader(mobileAgentStorage, autoDownloadAttachments ? recover : undefined),
      openAttachment: createMobileAttachmentOpener(mobileAgentStorage, recover, presentMobileAttachment),
    };
  }, [autoDownloadAttachments, localPeerId, remoteClient]);
  const conversationMentions = useMemo(() => ({
    createRequestId: createPortableRequestId,
    search: async ({ query, limit, signal }: { query: string; limit: number; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const rows = await mobileAgentStorage.searchMentionableConversations(query, limit);
      signal.throwIfAborted();
      return rows;
    },
    deliver: async (input: { requestId: string; sourceConversationId: string; recipientConversationIds: readonly string[]; text: string }) =>
      (await getLoopService()).deliverConversationMention(input),
  }), [getLoopService]);
  const baseAdapter = useAgentSessionCoreAdapter<NativeMemeLoopSendMessageInput>({
    conversationMentions,
    conversationId,
    timelineController,
    createId: createPortableRequestId,
    exportMessage,
    loadMessageDetail,
    prepareSendMessage: prepareMobileSendMessage,
    sendModes,
    defaultSendMode: workflow.defaultSendMode,
  });
  const branches = useConversationBranches(
    conversationId,
    baseAdapter.messages,
    baseAdapter.timeline,
    snapshot.revision,
    baseAdapter.isRunning || ['queued', 'running', 'cancelling'].includes(executionSnapshot.status),
  );
  const editing = useMemo(() =>
    createConversationEditingAdapter({
      conversationId,
      branches,
      createId: createPortableRequestId,
      port: {
        loadConversationEditSource: (id, messageId) => mobileAgentStorage.loadConversationEditSource(id, messageId),
        saveConversationEditDraft: input => mobileAgentStorage.saveConversationEditDraft(input),
        forkConversation: input => mobileAgentStorage.forkConversation(input, localPeerId),
      },
      acceptBranch: async (request, draftRevision) => {
        executionAdapter.switchTarget(request.targetConversationId, mobileExecutionTarget(activeExecutionTargetId));
        await executionAdapter.startBranch(request);
        await mobileAgentStorage.saveConversationEditDraft({
          conversationId,
          messageId: request.messageId,
          text: null,
          expectedRevision: draftRevision,
        });
        await onConversationChange(request.targetConversationId);
      },
      switchBranch: async id => onConversationChange(id),
    }), [conversationId, branches, localPeerId, executionAdapter, activeExecutionTargetId, onConversationChange]);
  const executionTargets = useMemo<AgentExecutionTarget[]>(() => [
    {
      value: mobileExecutionTarget(LOCAL_EXECUTION_TARGET_ID),
      label: t('AgentChat.ThisPhone'),
      description: t('AgentChat.RunLocallyOnPeer'),
    },
    ...hosts.available.map(device => ({
      value: mobileExecutionTarget(remoteExecutionTargetId(device.peerId)),
      label: device.displayName,
      description: t('AgentChat.RemoteTargetDescription', {
        platform: device.platform,
        reachability: t(`DeviceNetwork.Reachability.${device.reachability.state}`),
      }),
    })),
    ...(hosts.showSavedHost
      ? [{
        value: mobileExecutionTarget(activeExecutionTargetId),
        label: remoteName,
        description: hosts.selected?.trusted ? t('DeviceNetwork.Reachability.offline') : t('AgentChat.PairExecutionDevice'),
        disabled: true,
      }]
      : []),
  ], [activeExecutionTargetId, hosts, remoteName, t]);
  const { participants, composerDraft, participantError } = useMobileParticipants({
    conversationId,
    name: remoteSession.name ?? snapshot.agent?.name,
    messages: snapshot.messages,
    localPeerId,
    controller,
    revision: snapshot.revision,
    ready: Boolean(snapshot.agent) && !snapshot.loading,
    onConversationChange,
  });
  const remoteToolHistory = useMemo(() => ({
    localPeerId,
    client: remoteClient,
    detail: (peerId: string) => createMessageTextDetailLoader((request, options) => readAgentRpcMessageDetailPage(remoteClient(peerId), request, options)),
  }), [localPeerId, remoteClient]);
  const adapter = useMemo(() => ({
    ...baseAdapter,
    remoteToolHistory,
    participants,
    composerDraft,
    isRunning: baseAdapter.isRunning || ['queued', 'running', 'cancelling'].includes(executionSnapshot.status),
    editing,
    executionTargets,
    activeExecutionTarget: mobileExecutionTarget(activeExecutionTargetId),
    setExecutionTarget: async (target: RemoteAgentExecutionTarget, options?: { restartCurrentTurn?: boolean }) => {
      const changed = await changeMobileExecutionTarget({
        conversationId,
        localPeerId,
        current: mobileExecutionTarget(activeExecutionTargetId),
        target,
        storage: mobileAgentStorage,
        remoteClient,
        syncConversation: syncExecutionConversation,
        createId: createSecureDurableId,
      });
      if (!changed) return;
      selectMobileExecutionTarget(executionAdapter, conversationId, target, id => {
        setActiveExecutionTargetId(id, true);
      });
      if (!options?.restartCurrentTurn) return;
      const latestTurnId = await mobileAgentStorage.getLatestVisibleTurnId(conversationId);
      if (latestTurnId) await baseAdapter.retryTurn(latestTurnId);
    },
    ...attachmentAccess,
    error: participantError ?? mainConversationError ?? sessionStartError ?? executionSnapshot.error ?? baseAdapter.error,
  }), [
    activeExecutionTargetId,
    participants,
    composerDraft,
    participantError,
    baseAdapter,
    remoteToolHistory,
    editing,
    conversationId,
    executionAdapter,
    executionSnapshot.error,
    executionSnapshot.status,
    executionTargets,
    attachmentAccess,
    localPeerId,
    remoteClient,
    sessionStartError,
    setActiveExecutionTargetId,
  ]);
  const nativeLabels = useMemo(() => ({
    send: t('AgentChat.SendEditedMessage'),
    sendMode: t('Workflow.SendOptions'),
    continueConversation: t('AgentChat.ContinueConversation'),
    stopGenerating: t('AgentChat.StopGenerating'),
    copyMessage: t('AgentChat.CopyMessage'),
    retryTurn: t('AgentChat.RetryTurn'),
    editing: {
      edit: t('AgentChat.EditMessage'),
      input: t('AgentChat.EditMessageInput'),
      send: t('AgentChat.SendEditedMessage'),
      discard: t('AgentChat.DiscardEdit'),
      saveDraft: t('AgentChat.SaveEditDraft'),
      reloadDraft: t('AgentChat.ReloadEditDraft'),
      conflict: t('AgentChat.EditDraftConflict'),
      previousBranch: t('AgentChat.PreviousBranch'),
      nextBranch: t('AgentChat.NextBranch'),
    },
    user: t('AgentChat.User'),
    agent: t('AgentChat.Agent'),
    working: t('AgentChat.Working'),
    completedWork: (steps: number) => t('AgentChat.CompletedWork', { steps }),
    toolGroup: (steps: number) => t('AgentChat.ToolGroup', { steps }),
    loadedToolCalls: (count: number) => t('AgentChat.LoadedToolCalls', { count }),
    toolScript: t('AgentChat.ToolScript'),
    viewParentCall: t('AgentChat.ViewParentCall'),
    directToolCalls: (count: number) => t('AgentChat.DirectToolCalls', { count }),
    toolHistoryWindow: t('AgentChat.ToolHistoryWindow'),
    toolHistoryFailed: t('AgentChat.ToolHistoryFailed'),
    toolInput: t('AgentChat.ToolInput'),
    toolResult: t('AgentChat.ToolResult'),
    toolInputTruncated: t('AgentChat.ToolInputTruncated'),
    waitingPlaceholder: t('AgentChat.Waiting'),
    loadDetails: t('AgentChat.LoadDetails'),
    reloadDetails: t('AgentChat.ReloadDetails'),
    loadMoreDetails: t('AgentChat.LoadMoreDetails'),
    noDetails: t('AgentChat.NoDetails'),
    attachment: (filename: string) => t('AgentChat.Attachment', { filename }),
    attachmentAlt: t('AgentChat.AttachmentAlt'),
    openAttachment: t('AgentChat.OpenAttachment'),
    openingAttachment: t('AgentChat.OpeningAttachment'),
    retryAttachment: t('AgentChat.RetryAttachment'),
    attachmentOpenFailed: t('AgentChat.AttachmentOpenFailed'),
    attachmentLoadFailed: t('AgentChat.AttachmentLoadFailed'),
    addAttachment: t('AgentChat.AddAttachment'),
    replaceAttachment: (filename: string) => t('AgentChat.ReplaceAttachment', { filename }),
    removeAttachment: (filename: string) => t('AgentChat.RemoveAttachment', { filename }),
    selectedAttachment: (filename: string) => t('AgentChat.SelectedAttachment', { filename }),
    detailTruncated: t('AgentChat.DetailTruncated'),
    exportFullMessage: t('AgentChat.ExportFullMessage'),
    close: t('AgentChat.Close'),
    truncatedMessage: (characters: number) => t('AgentChat.TruncatedMessage', { characters }),
    diagnosticId: (id: string) => t('AgentChat.DiagnosticId', { id }),
    timelineTimestamp: (timestamp: number) => formatMobileTimelineTimestamp(timestamp, i18n.resolvedLanguage ?? i18n.language),
  }), [i18n.language, i18n.resolvedLanguage, t]);
  const timelineLabels = useMemo(() => ({
    navigation: t('AgentChat.TimelineNavigation'),
    turn: (index: number, total: number) => t('AgentChat.TimelineTurn', { index, total }),
    compacted: (count: number) => t('AgentChat.TimelineCompacted', { count }),
    seek: t('AgentChat.TimelineSeek'),
    close: t('AgentChat.TimelineClose'),
    newMessages: (count: number) => t('AgentChat.NewMessages', { count }),
    backToLatest: t('AgentChat.BackToLatest'),
    moreResponses: (count: number) => t('AgentChat.TimelineMoreResponses', { count }),
  }), [t]);

  return (
    <>
      {agentPickerOpen && settingsClient && (
        <RemoteAgentPicker
          key={activeExecutionTargetId}
          client={settingsClient}
          createConversationId={() => createSecureDurableId('mobile-conversation')}
          syncConversation={async (id, signal) => {
            await syncExecutionConversation(activeExecutionTargetId.slice(REMOTE_EXECUTION_TARGET_PREFIX.length), id, signal);
          }}
          onCreated={onConversationChange}
          onClose={() => {
            setAgentPickerOpen(false);
          }}
          labels={{
            title: t('AgentChat.SelectAgent'),
            loading: t('AgentChat.LoadingAgents'),
            empty: t('AgentChat.NoAgents'),
            error: t('AgentChat.AgentSelectionFailed'),
            retry: t('AgentChat.RetryConversations'),
            close: t('AgentChat.Close'),
          }}
        />
      )}
      {tasksOpen && taskClient && taskOwner && (
        <NativeBackgroundTaskDialog
          key={`${taskOwner}:${conversationId}`}
          client={taskClient}
          conversationId={conversationId}
          locale={i18n.language}
          source={remoteName === taskOwner ? t('AgentChat.OtherDevice') : remoteName}
          topInset={insets.top}
          bottomInset={insets.bottom}
          onOpenChild={async id => {
            await syncExecutionConversation(taskOwner, id);
            await onConversationChange(id);
          }}
          onClose={() => {
            setTasksOpen(false);
          }}
        />
      )}
      {goalOpen && goalAvailable && snapshot.agent && (
        <NativeGoalDialog
          key={`${activeExecutionTargetId}:${conversationId}`}
          client={goalClient}
          conversationId={conversationId}
          definitionId={snapshot.agent.agentDefId}
          labels={goalLabels}
          resolveErrorPresentation={resolveErrorPresentation}
          onErrorAction={handleErrorAction}
          topInset={insets.top}
          bottomInset={insets.bottom}
          onClose={() => {
            setGoalOpen(false);
          }}
        />
      )}
      {modelPickerOpen && (
        <ConversationModelPicker
          key={activeExecutionTargetId}
          client={settingsClient}
          conversationId={conversationId}
          localPeerId={localPeerId}
          onClose={() => {
            setModelPickerOpen(false);
          }}
        />
      )}
      {settings && (
        <ConversationSettings
          key={`${activeExecutionTargetId}:${conversationId}:${settings.mode}`}
          localPeerId={localPeerId}
          conversationId={conversationId}
          client={settingsClient}
          getLoopService={getLoopService}
          mode={settings.mode}
          draft={settings.draft}
          onClose={() => {
            setSettings(undefined);
          }}
        />
      )}
      <NativeConversationBindingDialog
        open={bindingOpen}
        conversationId={conversationId}
        port={mobileConversationBindings}
        locale={i18n.language}
        onClose={() => {
          setBindingOpen(false);
        }}
      />
      {resourceMode && (
        <ConversationResourceDialog
          mode={resourceMode}
          conversationId={conversationId}
          devices={devices}
          localPeerId={localPeerId}
          executionPeerId={executionPeerId}
          onDismiss={() => {
            setResourceMode(undefined);
          }}
          onChanged={refresh}
          onOpen={item => {
            setWiki(item);
            setResourceMode(undefined);
          }}
        />
      )}
      <ConversationWikiLayout
        wiki={wiki}
        previewWikiId={previewWikiId}
        close={closeWiki}
        choose={() => {
          setResourceMode('open');
        }}
        localPeerId={localPeerId}
      >
        <WikiTextProvider renderWiki={renderWiki} onOpen={setWiki}>
          <NativeAgentChatView
            adapter={adapter}
            renderAssistantText={renderAssistantText}
            renderAttachmentAction={action => <ResourceMenu {...action} onSelect={setResourceMode} />}
            renderComposerSelectors={({ disabled }) =>
              isFocused && activeExecutionTargetId === LOCAL_EXECUTION_TARGET_ID && snapshot.agent?.agentDefId
                ? (
                  <ConversationWorkflowSelector
                    key={conversationId}
                    conversationId={conversationId}
                    definitionId={snapshot.agent.agentDefId}
                    localPeerId={localPeerId}
                    disabled={disabled}
                    switchWorkflow={switchWorkflow}
                  />
                )
                : null}
            headerActions={({ draftText }) => (
              <Menu
                visible={actionsOpen}
                onDismiss={() => {
                  setActionsOpen(false);
                }}
                anchor={
                  <IconButton
                    icon='dots-vertical'
                    accessibilityLabel={t('AgentChat.ConversationActions')}
                    onPress={() => {
                      setActionsOpen(true);
                    }}
                  />
                }
              >
                <Menu.Item
                  leadingIcon='cog-outline'
                  title={t('AgentChat.ConversationSettings')}
                  onPress={() => {
                    setActionsOpen(false);
                    setSettings({ mode: 'conversation' });
                  }}
                />
                <Menu.Item
                  leadingIcon='link-variant'
                  title={t('ConversationEntry.Title')}
                  onPress={() => {
                    setActionsOpen(false);
                    setBindingOpen(true);
                  }}
                />
                {settingsClient && (
                  <Menu.Item
                    leadingIcon='robot-outline'
                    title={t('AgentChat.NewConversationWithAgent')}
                    onPress={() => {
                      setActionsOpen(false);
                      setAgentPickerOpen(true);
                    }}
                  />
                )}
                {settingsClient && (
                  <Menu.Item
                    leadingIcon='sync'
                    title={t('AgentChat.OpenMainConversation')}
                    disabled={openingMain}
                    onPress={() => {
                      setActionsOpen(false);
                      setOpeningMain(true);
                      setMainConversationError(undefined);
                      void (async () => {
                        const { conversation } = await settingsClient.getMainConversation({});
                        if (!conversation) throw new Error(t('AgentChat.NoMainConversation'));
                        const peerId = activeExecutionTargetId.slice(REMOTE_EXECUTION_TARGET_PREFIX.length);
                        await syncExecutionConversation(peerId, conversation.conversationId);
                        await onConversationChange(conversation.conversationId);
                      })().catch((error: unknown) => {
                        setMainConversationError(safeAgentFailure(error));
                      }).finally(() => {
                        setOpeningMain(false);
                      });
                    }}
                  />
                )}
                {goalAvailable && (
                  <Menu.Item
                    leadingIcon='flag-outline'
                    title={goalLabels.title}
                    disabled={!snapshot.agent}
                    onPress={() => {
                      setActionsOpen(false);
                      setGoalOpen(true);
                    }}
                  />
                )}
                <Menu.Item
                  leadingIcon='brain'
                  title={t('AgentChat.ChooseModel')}
                  onPress={() => {
                    setActionsOpen(false);
                    setModelPickerOpen(true);
                  }}
                />
                <Menu.Item
                  leadingIcon='tune-variant'
                  title={t('AgentChat.ModelParameters')}
                  onPress={() => {
                    setActionsOpen(false);
                    setSettings({ mode: 'parameters' });
                  }}
                />
                <Menu.Item
                  leadingIcon='text-box-search-outline'
                  title={t('AgentChat.Prompt')}
                  onPress={() => {
                    setActionsOpen(false);
                    setSettings({ mode: 'prompt', draft: draftText.trim() ? draftText : undefined });
                  }}
                />
                {taskClient && (
                  <Menu.Item
                    leadingIcon='clipboard-list-outline'
                    title={getBackgroundTaskLabels(i18n.language).title}
                    onPress={() => {
                      setActionsOpen(false);
                      setTasksOpen(true);
                    }}
                  />
                )}
                <Menu.Item
                  leadingIcon='calendar-clock'
                  title={t('ScheduledTask.Open')}
                  onPress={() => {
                    setActionsOpen(false);
                    navigationReference.navigate('AgentSchedule', { conversationId });
                  }}
                />
              </Menu>
            )}
            placeholder={t('AgentChat.Placeholder')}
            emptyMessage={t('AgentChat.Empty')}
            loadingMessage={t('AgentChat.Loading')}
            labels={nativeLabels}
            onCopyMessage={async (message: ConversationMessageListProjection) => {
              const canonical = await mobileAgentStorage.getMessageById(message.conversationId, message.messageId);
              if (!canonical) throw new Error('message_copy_source_not_found');
              await setStringAsync(canonical.content);
            }}
            attachmentPolicy={{ allowedFileTypes: ['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'], maxFileBytes: MOBILE_COMPOSER_ATTACHMENT_MAX_BYTES }}
            pickAttachment={pickMobileAttachment}
            releaseAttachment={releaseMobilePickedAttachment}
            timelineLabels={timelineLabels}
            genericErrorPresentation={{ title: t('AgentChat.GenericErrorTitle'), message: t('AgentChat.GenericErrorMessage') }}
            resolveErrorPresentation={resolveErrorPresentation}
            onErrorAction={handleErrorAction}
          />
        </WikiTextProvider>
      </ConversationWikiLayout>
    </>
  );
}

export const AgentChat: FC<StackScreenProps<RootStackParameterList, 'AgentChat'>> = ({ navigation, route }) => {
  const { t } = useTranslation();
  const theme = useTheme();
  const [conversationId, setConversationId] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [localPeerId, setLocalPeerId] = useState<string>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [selection, setSelection] = useState<{ conversationId: string; targetId: string; persistedId?: string }>();
  const setActiveExecutionTargetId = useCallback((targetId: string, persisted = false) => {
    setSelection(current =>
      current?.conversationId !== conversationId || (current.targetId === targetId && (!persisted || current.persistedId === targetId))
        ? current
        : { ...current, targetId, ...(persisted ? { persistedId: targetId } : {}) }
    );
  }, [conversationId]);
  const [initializationError, setInitializationError] = useState<Error>();
  const resolvedEntry = useRef<{ key: string; conversationId: string } | undefined>(undefined);
  const entryKey = JSON.stringify([route.key, route.params?.entryKey, route.params?.conversationId]);
  const requestedConversationId = route.params?.conversationId;
  const directoryController = useMemo(() => new MobileConversationDirectoryController(mobileAgentStorage), []);
  const directory = useSyncExternalStore(
    directoryController.subscribe,
    directoryController.getSnapshot,
    directoryController.getSnapshot,
  );
  const directoryErrorMessageKey = mobileConversationDirectoryErrorMessageKey(directory.error);
  const directoryPeerId = directory.items.find(item => item.conversationId === conversationId)?.executionPeerId;
  useEffect(() => {
    if (!localPeerId || !conversationId) return;
    let current = true;
    void mobileAgentStorage.getConversationMeta(conversationId).then(meta => {
      if (!current) return;
      const targetId = restoredExecutionTargetId(localPeerId, meta?.executionPeerId);
      setSelection({ conversationId, targetId, ...(meta?.executionPeerId ? { persistedId: targetId } : {}) });
    }).catch((error: unknown) => {
      if (current) setInitializationError(safeAgentFailure(error));
    });
    return () => {
      current = false;
    };
  }, [conversationId, localPeerId, directoryPeerId]);

  useEffect(() => () => {
    directoryController.dispose();
  }, [directoryController]);

  useEffect(() => {
    const controller = new AbortController();
    setInitializationError(undefined);
    setLocalPeerId(undefined);
    let unsubscribe: (() => void) | undefined;
    void (async () => {
      try {
        await deviceNetworkService.start();
        const identity = await deviceNetworkService.getLocalIdentity();
        await directoryController.start();
        const initialDirectoryError = directoryController.getSnapshot().error;
        if (initialDirectoryError) throw initialDirectoryError;
        controller.signal.throwIfAborted();
        const selectedConversationId = resolvedEntry.current?.key === entryKey
          ? resolvedEntry.current.conversationId
          : await selectConversationEntry({
            requestedConversationId,
            defaultConversationId: useConfigStore.getState().defaultConversationId,
            recentConversationId: directoryController.getSnapshot().items[0]?.conversationId,
            exists: async id => {
              const meta = await mobileAgentStorage.getConversationMeta(id);
              return !!meta && (meta.lifecycle?.state ?? 'active') === 'active';
            },
            create: async () => {
              controller.signal.throwIfAborted();
              const id = createSecureDurableId('mobile-conversation');
              await mobileAgentStorage.appendLocalEvent({
                conversationId: id,
                eventId: `metadata:create:${id}`,
                kind: 'metadataPatch',
                originNodeId: identity.peerId,
                patch: { definitionId: DEFAULT_AGENT_DEFINITION_ID, executionPeerId: identity.peerId, isUserInitiated: true, title: t('AgentChat.NewConversationTitle') },
                timestamp: Date.now(),
              });
              return id;
            },
          });
        controller.signal.throwIfAborted();
        resolvedEntry.current = { key: entryKey, conversationId: selectedConversationId };
        await directoryController.refresh();
        setConversationId(selectedConversationId);
        setLocalPeerId(identity.peerId);
        const currentDevices = await deviceNetworkService.listDevices();
        controller.signal.throwIfAborted();
        setDevices(currentDevices);
        unsubscribe = deviceNetworkService.observeDevices(values => {
          setDevices(values);
        });
      } catch (error) {
        if (!controller.signal.aborted) setInitializationError(safeAgentFailure(error));
      }
    })();
    return () => {
      controller.abort(new Error('mobile_agent_chat_unmounted'));
      unsubscribe?.();
    };
  }, [directoryController, entryKey, requestedConversationId, t]);

  const createConversation = useCallback(async () => {
    if (!localPeerId) return;
    const nextConversationId = createSecureDurableId('mobile-conversation');
    await mobileAgentStorage.appendLocalEvent({
      conversationId: nextConversationId,
      eventId: `metadata:create:${nextConversationId}`,
      kind: 'metadataPatch',
      originNodeId: localPeerId,
      patch: { definitionId: DEFAULT_AGENT_DEFINITION_ID, executionPeerId: localPeerId, isUserInitiated: true, title: t('AgentChat.NewConversationTitle') },
      timestamp: Date.now(),
    });
    await directoryController.refresh();
    const directoryError = directoryController.getSnapshot().error;
    if (directoryError) throw directoryError;
    resolvedEntry.current = { key: entryKey, conversationId: nextConversationId };
    setConversationId(nextConversationId);
  }, [directoryController, entryKey, localPeerId, t]);

  const activeTitle = directory.items.find(item => item.conversationId === conversationId)?.title;
  useEffect(() => {
    if (!conversationId || !directory.revision) return;
    let current = true;
    void mobileAgentStorage.getConversationMeta(conversationId).then(async meta => {
      if (!current || !meta?.lifecycle || meta.lifecycle.state === 'active') return;
      const next = directory.items.find(item => item.conversationId !== conversationId);
      if (next) {
        resolvedEntry.current = { key: entryKey, conversationId: next.conversationId };
        setConversationId(next.conversationId);
      } else {
        await createConversation();
      }
    }).catch((error: unknown) => {
      if (current) setInitializationError(safeAgentFailure(error));
    });
    return () => {
      current = false;
    };
  }, [conversationId, directory.revision, directory.items, createConversation, entryKey]);
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <Button
          icon='chevron-down'
          style={styles.headerTitle}
          accessibilityLabel={t('AgentChat.Conversations')}
          contentStyle={styles.headerTitleContent}
          onPress={() => {
            setHistoryOpen(true);
          }}
        >
          {activeTitle && activeTitle !== DEFAULT_AGENT_DEFINITION_ID ? activeTitle : t('AgentChat.Conversations')}
        </Button>
      ),
      headerRight: () => (
        <IconButton
          icon='chat-plus-outline'
          accessibilityLabel={t('AgentChat.NewConversation')}
          onPress={() => {
            void createConversation().catch((error: unknown) => {
              setInitializationError(safeAgentFailure(error));
            });
          }}
        />
      ),
    });
  }, [activeTitle, createConversation, navigation, t]);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {historyOpen && localPeerId && (
        <ConversationHistoryDialog
          conversationId={conversationId}
          localPeerId={localPeerId}
          directoryController={directoryController}
          onDismiss={() => {
            setHistoryOpen(false);
          }}
          onSelect={id => {
            resolvedEntry.current = { key: entryKey, conversationId: id };
            setConversationId(id);
          }}
        />
      )}
      {localPeerId && selection?.conversationId === conversationId
        ? (
          <AgentChatSession
            activeExecutionTargetId={selection.targetId}
            persistedId={selection.persistedId}
            devices={devices}
            conversationId={conversationId}
            localPeerId={localPeerId}
            setActiveExecutionTargetId={setActiveExecutionTargetId}
            onConversationChange={async id => {
              await directoryController.refresh();
              resolvedEntry.current = { key: entryKey, conversationId: id };
              setConversationId(id);
            }}
          />
        )
        : initializationError || directory.error
        ? (
          <Text style={styles.initializationError}>
            {initializationError ? t('AgentChat.GenericErrorMessage') : t(directoryErrorMessageKey)}
          </Text>
        )
        : null}
    </View>
  );
};
