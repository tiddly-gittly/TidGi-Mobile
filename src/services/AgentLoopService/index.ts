/** Mobile host assembly for the shared durable MemeLoop runtime. */
import type { ProviderModelRoute } from 'memeloop';
import type {
  AgentInstanceState,
  AgentModelConfig,
  AttachmentReference,
  ChatMessage,
  ConversationInboxCoordinator,
  ConversationModelParameters,
  ILLMProvider,
  MemeLoopRunHandle,
  MemeLoopRuntime,
  MemeLoopRuntimeUpdate,
  PromptNode,
  WikiTiddlerAttachment,
  WorkflowContext,
} from 'memeloop/mobile';
import {
  agentRunErrorFromUnknown,
  AgentRunFailure,
  assertAgentModelConfig,
  assertPersonaContributions,
  createAttachmentImageToolHost,
  createConversationInboxCoordinator,
  createMemeLoopRuntime,
  GoalCoordinator,
  isConversationInboxDisabled,
  LatestModelRequests,
  resolveAgentLoopCapabilities,
  resolveAgentModelConfig,
  resolveAgentModelRoute,
  sameModelSelection,
} from 'memeloop/mobile';
import { createMobileScriptWorkerSession } from './scriptWorkers';

import { type MobileAgentStorage, mobileAgentStorage } from '../AgentStorageService';
import { sameStoredValue } from '../AgentStorageService/storedJson';
import { mobileSha256Hex } from '../MobileCryptoService';
import { createSecureDurableId, type DurableIdFactory } from '../SecureIdService';
import { initializeMobileGoalLifecycle } from './goalLifecycle';
import { createMobileToolRegistry } from './mobileTools';
import { createMobileModelRegistry, type MobileModelRegistry, resolveMobileCatalogModel } from './modelRoutes';
import { instanceOverrides, mobileDefinition, resolveMobilePersona } from './persona';
import { promptAtPath } from './promptSource';

export interface SendMessageResult {
  messages: ChatMessage[];
  requestId: string;
  runId: string;
  state: AgentInstanceState;
  turnId: string;
  error?: Error;
}

export interface RetryMessageOptions {
  modelConfig?: AgentModelConfig;
  newTurnId: string;
  requestId: string;
  retryTurnId: string;
}

export interface PreparedMobileAgentExecution {
  modelConfig?: AgentModelConfig;
  attachment?: AttachmentReference;
  conversationId: string;
  definitionId: string;
  message: string;
  requestId: string;
  sendMode?: string;
  turnId: string;
  wikiTiddlers?: readonly WikiTiddlerAttachment[];
}

export type MobileAgentModelRoute = ProviderModelRoute & { providerId: string };

const activeMessageObservers = new Map<string, Set<(message: ChatMessage) => void>>();

/**
 * Process-stable bridge from the currently selected runtime generation into a
 * mounted session controller. Runtime reconfiguration must not force the UI to
 * subscribe to an obsolete service instance.
 */
export function observeActiveMobileAgentMessages(
  conversationId: string,
  listener: (message: ChatMessage) => void,
): () => void {
  const listeners = activeMessageObservers.get(conversationId) ?? new Set<(message: ChatMessage) => void>();
  listeners.add(listener);
  activeMessageObservers.set(conversationId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) activeMessageObservers.delete(conversationId);
  };
}

function waitForPoll(signal: AbortSignal, milliseconds = 50): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('agent_run_cancelled'));
      return;
    }
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => {
      finish(() => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('agent_run_cancelled'));
      });
    };
    const timeout = setTimeout(() => {
      finish(() => {
        resolve();
      });
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function terminalState(state: string): state is 'cancelled' | 'completed' | 'failed' {
  return state === 'cancelled' || state === 'completed' || state === 'failed';
}

export class MobileAgentLoopService {
  public readonly goals: GoalCoordinator;
  private readonly localNodeId: string;
  private readonly idFactory: DurableIdFactory;
  private readonly runtime: MemeLoopRuntime;
  private readonly workflowContext: WorkflowContext;
  private readonly recent = new LatestModelRequests(1);
  private readonly activeRuns = new Map<string, {
    cancelError?: unknown;
    cancelPromise?: Promise<void>;
    cancelRequested?: boolean;
    cancelSettled?: boolean;
    conversationId: string;
    controller: AbortController;
    executionSettled?: boolean;
    runId: string;
  }>();
  private readonly onMessageCallbacks = new Map<string, Set<(message: ChatMessage) => void>>();
  private readonly onProgressCallbacks = new Map<string, Set<(status: string) => void>>();
  private readonly pendingStarts = new Set<Promise<MemeLoopRunHandle>>();
  private readonly progressSubscriptions = new Map<string, () => void>();
  private shutdownRequested = false;
  private shutdownPromise: Promise<void> | undefined;
  private shutdownCompleted = false;
  private goalLifecycle?: () => void;
  private readonly inbox: ConversationInboxCoordinator;
  private readonly unsubscribeInactive: () => void;
  private goalInitialization?: Promise<void>;

  public constructor(
    llmProvider: ILLMProvider,
    localNodeId: string,
    private readonly storage: MobileAgentStorage = mobileAgentStorage,
    idFactory: DurableIdFactory = createSecureDurableId,
    modelRoute: MobileAgentModelRoute | null = {
      apiMode: 'chat-completions',
      modelId: 'test-model',
      wireModelId: 'test-model',
      providerId: llmProvider.name || 'test-provider',
    },
    private readonly modelProviderRegistry?: MobileModelRegistry,
    workflow?: Pick<WorkflowContext, 'getWorkflowSettings' | 'resolvePeerModelRoute' | 'defaultModelConfig'> & { getSmallModel?: () => AgentModelConfig | undefined },
  ) {
    if (localNodeId.trim() === '') throw new Error('mobile_agent_local_peer_id_required');
    this.localNodeId = localNodeId.trim();
    this.idFactory = idFactory;
    if (modelRoute && llmProvider.name && modelRoute.providerId !== llmProvider.name) throw new Error('mobile_agent_provider_route_mismatch');
    this.goals = new GoalCoordinator({
      store: storage.goals,
      executionNodeId: this.localNodeId,
      idFactory: () => this.idFactory('mobile-agent-goal'),
      getRuntime: () => Promise.resolve(this.runtime),
      supportsGoal: input => resolveAgentLoopCapabilities(this.workflowContext, input),
      onError: error => {
        console.warn('[MobileAgentLoop] Goal continuation failed', error);
      },
    });
    const scriptWorker = createMobileScriptWorkerSession();
    const context: WorkflowContext = {
      createScriptWorker: scriptWorker.createWorker,
      onModelRequest: this.recent.capture,
      imageTools: createAttachmentImageToolHost({
        storage: () => storage,
        localNodeId: this.localNodeId,
        createEventId: () => this.idFactory('mobile-avatar'),
      }),
      conversationInbox: createConversationInboxCoordinator({
        localNodeId: this.localNodeId,
        store: storage.inbox,
        lifecycle: {
          acceptsInbox: async conversationId => {
            const meta = await storage.getConversationMeta(conversationId);
            if (!meta || (meta.lifecycle && meta.lifecycle.state !== 'active')) return false;
            const definition = await context.resolveAgentDefinition?.(meta.definitionId, { conversationId });
            return Boolean(
              definition && !isConversationInboxDisabled(definition) && (await resolveAgentLoopCapabilities(context, { conversationId, definitionId: meta.definitionId })).inbox,
            );
          },
          isBusy: conversationId => storage.hasActiveConversationRun(conversationId),
          subscribe: (conversationId, onTerminal) =>
            Promise.resolve(this.runtime.subscribeToUpdates(conversationId, update => {
              if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') onTerminal();
            })),
          onError: error => {
            console.warn('[MobileAgentLoop] Inbox wake failed', error);
          },
        },
        wake: async (delivery, requestId) => {
          const root = await storage.getMessageById(delivery.targetConversationId, requestId);
          if (!root) throw new Error('conversation_inbox_wake_snapshot_missing');
          await this.runtime.sendMessage({ conversationId: delivery.targetConversationId, message: root.content, requestId, requestPeerId: this.localNodeId, turnId: requestId });
        },
        storage,
        canAccessConversation: async id => {
          const meta = await storage.getConversationMeta(id);
          return !!meta && (meta.lifecycle?.state ?? 'active') === 'active';
        },
      }),
      goals: this.goals,
      storage,
      localNodeId: this.localNodeId,
      defaultModelConfig: modelRoute ? { providerId: modelRoute.providerId, modelId: modelRoute.modelId, ownerPeerId: this.localNodeId } : workflow?.defaultModelConfig,
      resolvePeerModelRoute: workflow?.resolvePeerModelRoute,
      getWorkflowSettings: workflow?.getWorkflowSettings,
      resolveSmallModelRoute: async () => {
        const registry = context.modelProviderRegistry!;
        const selection = workflow?.getSmallModel?.() ?? context.defaultModelConfig;
        if (selection?.ownerPeerId && selection.ownerPeerId !== this.localNodeId) {
          const remote = await context.resolvePeerModelRoute?.(selection);
          if (!remote) throw new Error('peer_model_route_unavailable');
          return remote;
        }
        if (selection && registry.getConfig(selection.providerId)?.models.some(model => model.modelId === selection.modelId)) {
          return resolveAgentModelRoute(registry, selection);
        }
        if (!context.defaultModelConfig) throw new Error('mobile_agent_model_route_not_found');
        return resolveAgentModelRoute(registry, context.defaultModelConfig);
      },
      modelProviderRegistry: modelProviderRegistry ?? createMobileModelRegistry(modelRoute ? [{ provider: llmProvider, route: modelRoute }] : []),
      tools: createMobileToolRegistry(storage, this.localNodeId),
      promptPlugins: new Map(),
      logger: {
        debug() {},
        info() {},
        warn(message, error) {
          console.warn(`[MobileAgentLoop] ${message}`, error);
        },
        error(message, error) {
          console.error(`[MobileAgentLoop] ${message}`, error);
        },
      },
      onTransientMessage: (message) => {
        this.notifyIsolated(this.onMessageCallbacks.get(message.conversationId), message, 'message');
        if (singleton?.service === this) {
          this.notifyIsolated(activeMessageObservers.get(message.conversationId), message, 'active-message');
        }
      },
      agentToolLoop: {
        autoCompact: {
          recentTurnsToKeep: 32,
          maxTokens: 128_000,
        },
      },
      resolveAgentDefinition: async (definitionId, options) => {
        options?.signal?.throwIfAborted();
        const definition = await mobileDefinition(storage, definitionId);
        if (!definition) return null;
        const unavailableTools = scriptWorker.available() ? [] : ['run-tool-script'];
        if (!options?.conversationId) return resolveMobilePersona(definition, undefined, { unavailableTools });
        const metadata = await storage.getConversationMeta(options.conversationId);
        if (metadata?.lifecycle && metadata.lifecycle.state !== 'active') return null;
        options.signal?.throwIfAborted();
        if (metadata && metadata.definitionId !== definitionId) throw new Error('conversation_definition_changed');
        const delta = metadata?.instanceDelta;
        const modelConfig = delta?.modelConfig ?? definition.modelConfig ?? context.defaultModelConfig;
        if (modelConfig !== undefined) assertAgentModelConfig(modelConfig);
        return {
          ...resolveMobilePersona(definition, delta, {
            disabledTools: metadata?.disabledTools,
            unavailableTools,
          }),
          ...(modelConfig ? { modelConfig } : {}),
        };
      },
      resolveAgentRuntimeView: async (conversationId, messages) => {
        const metadata = await storage.getConversationMeta(conversationId);
        if (!metadata) throw new Error(`mobile_conversation_not_found:${conversationId}`);
        const profile = await context.resolveAgentDefinition!(metadata.definitionId, { conversationId });
        if (!profile) throw new Error(`mobile_agent_definition_not_found:${metadata.definitionId}`);
        return {
          ...profile,
          id: conversationId,
          agentDefId: profile.id,
          messages,
          status: { state: 'working' as const, modified: new Date() },
          created: new Date(),
        };
      },
    };
    this.inbox = context.conversationInbox as ConversationInboxCoordinator;
    this.workflowContext = context;
    this.runtime = createMemeLoopRuntime(context, {
      idFactory: () => this.idFactory('mobile-agent-runtime'),
      runStateStore: storage,
      sha256Hex: mobileSha256Hex,
    });
    this.unsubscribeInactive = storage.observeInactiveConversations(id => {
      void this.stopConversation(id).catch((error: unknown) => {
        console.warn('[MobileAgentLoop] Stop conversation', error);
      });
    });
  }

  private async stopConversation(id: string) {
    this.recent.clear(id);
    await this.goals.pauseConversation(id);
    for (const active of this.activeRuns.values()) {
      if (active.conversationId === id) await this.cancelActiveRun(active);
    }
    await this.runtime.cancelAgent(id);
  }

  /** UI and local continuation both inspect the effective admitted MJS workflow. */
  public async supportsGoal(input: { conversationId: string; definitionId: string }): Promise<boolean> {
    return (await resolveAgentLoopCapabilities(this.workflowContext, input)).goal === true;
  }

  public initializeGoals(): Promise<void> {
    this.goalInitialization ??= initializeMobileGoalLifecycle(this.goals, error => {
      console.warn('[MobileAgentLoop] Goal foreground recovery failed', error);
    }).then(dispose => {
      this.goalLifecycle = dispose;
    }).then(() =>
      this.inbox.restore(error => {
        console.warn('[MobileAgentLoop] Inbox wake recovery failed', error);
      })
    );
    return this.goalInitialization;
  }

  public deliverConversationMention(input: Parameters<ConversationInboxCoordinator['deliverMention']>[0]): Promise<void> {
    return this.inbox.deliverMention(input);
  }

  public preparePromptPreview(conversationId: string, inputText: string | undefined, signal: AbortSignal) {
    return this.runtime.preparePromptPreview({ conversationId, inputText, signal });
  }

  public getConversationToolGroups(conversationId: string): Promise<string[]> {
    return this.runtime.getConversationToolGroups(conversationId);
  }

  public getLatestModelRequest(conversationId: string) {
    return this.isShuttingDown() ? undefined : this.recent.get(conversationId);
  }

  public async savePromptSource(conversationId: string, definitionId: string, prompts: PromptNode[], path: string[], text: string) {
    const updated = structuredClone(prompts);
    const node = promptAtPath(updated, path);
    if (!node) throw new Error('prompt_source_not_found');
    node.text = text;
    await this.savePromptTree(conversationId, definitionId, prompts, updated, path[0] === 'promptTrees' ? path[1] : undefined);
  }

  public async savePromptTree(conversationId: string, definitionId: string, prompts: PromptNode[], updated: PromptNode[], slot?: string) {
    const definition = await mobileDefinition(this.storage, definitionId);
    const meta = await this.storage.getConversationMeta(conversationId);
    if (!definition || meta?.definitionId !== definitionId || (meta.lifecycle && meta.lifecycle.state !== 'active') || this.isShuttingDown()) {
      throw new Error('conversation_definition_changed');
    }
    const delta = instanceOverrides(meta.instanceDelta);
    const effective = resolveMobilePersona(definition, delta).contributions;
    const current = slot === undefined ? effective?.prompts ?? [] : effective?.promptTrees && Object.hasOwn(effective.promptTrees, slot) ? effective.promptTrees[slot] : undefined;
    if (!sameStoredValue(current, prompts)) throw new Error('prompt_source_changed');
    const update = slot === undefined ? { prompts: updated } : { promptTrees: { ...delta.contributions?.promptTrees, [slot]: updated } };
    const contributions = { ...delta.contributions, ...update };
    assertPersonaContributions(contributions);
    await this.storage.appendPromptEdit(
      {
        kind: 'metadataPatch',
        conversationId,
        eventId: this.idFactory('prompt-source'),
        originNodeId: this.localNodeId,
        timestamp: Date.now(),
        patch: { instanceDelta: { ...delta, contributions } },
      },
      definitionId,
      meta.instanceDelta,
    );
  }

  public async getConversationModelParameters(conversationId: string): Promise<ConversationModelParameters> {
    const meta = await this.storage.getConversationMeta(conversationId);
    if (!meta) throw new Error('mobile_conversation_not_found');
    const definition = await mobileDefinition(this.storage, meta.definitionId);
    const override = meta.instanceDelta?.modelConfig;
    if (override !== undefined) assertAgentModelConfig(override);
    if (!definition && !override) throw new Error('mobile_agent_definition_not_found');
    const selection = resolveAgentModelConfig({
      definition: definition ?? {},
      instanceDelta: override === undefined ? undefined : { modelConfig: override },
      hostDefault: this.workflowContext.defaultModelConfig,
    });
    if (selection.ownerPeerId && selection.ownerPeerId !== this.localNodeId) {
      const route = await this.workflowContext.resolvePeerModelRoute?.(selection);
      if (!route) throw new Error('peer_model_route_unavailable');
      return { selection, model: route.catalogModel ?? resolveMobileCatalogModel(selection.providerId, route.wireModelId) };
    }
    const route = this.workflowContext.modelProviderRegistry?.resolve(selection.providerId, selection.modelId);
    const model = this.modelProviderRegistry?.getCatalogModel
      ? this.modelProviderRegistry.getCatalogModel(selection.providerId, selection.modelId)
      : resolveMobileCatalogModel(selection.providerId, route?.wireModelId ?? selection.modelId);
    return { selection, ...(model ? { model } : {}) };
  }

  public async setConversationModelParameters(conversationId: string, selection: AgentModelConfig): Promise<ConversationModelParameters> {
    assertAgentModelConfig(selection);
    const current = await this.getConversationModelParameters(conversationId);
    if (!selection.ownerPeerId && current.selection.ownerPeerId === this.localNodeId) selection = { ...selection, ownerPeerId: this.localNodeId };
    if (!sameModelSelection(current.selection, selection)) throw new Error('conversation_model_changed');
    const meta = await this.storage.getConversationMeta(conversationId);
    if (!meta) throw new Error('mobile_conversation_not_found');
    const latest = meta.instanceDelta?.modelConfig;
    if (latest !== undefined) {
      assertAgentModelConfig(latest);
      if (!sameModelSelection(current.selection, latest)) throw new Error('conversation_model_changed');
    }
    await this.storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId,
      eventId: this.idFactory('model-parameters'),
      originNodeId: this.localNodeId,
      timestamp: Date.now(),
      patch: { instanceDelta: { ...instanceOverrides(meta.instanceDelta), modelConfig: selection } },
    });
    return this.getConversationModelParameters(conversationId);
  }

  public onMessage(conversationId: string, callback: (message: ChatMessage) => void): () => void {
    const callbacks = this.onMessageCallbacks.get(conversationId) ?? new Set();
    callbacks.add(callback);
    this.onMessageCallbacks.set(conversationId, callbacks);
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) this.onMessageCallbacks.delete(conversationId);
    };
  }

  public onProgress(conversationId: string, callback: (status: string) => void): () => void {
    const callbacks = this.onProgressCallbacks.get(conversationId) ?? new Set();
    callbacks.add(callback);
    this.onProgressCallbacks.set(conversationId, callbacks);
    if (!this.progressSubscriptions.has(conversationId)) {
      this.progressSubscriptions.set(
        conversationId,
        this.runtime.subscribeToUpdates(
          conversationId,
          update => {
            this.handleRuntimeUpdate(update);
          },
        ),
      );
    }
    return () => {
      callbacks.delete(callback);
      if (callbacks.size > 0) return;
      this.onProgressCallbacks.delete(conversationId);
      this.progressSubscriptions.get(conversationId)?.();
      this.progressSubscriptions.delete(conversationId);
    };
  }

  public async cancel(conversationId: string): Promise<void> {
    await this.goals.pauseConversation(conversationId);
    await this.cancelCurrentRun(conversationId);
  }

  private async cancelCurrentRun(conversationId: string): Promise<void> {
    // The most recently admitted request may still be queued. Stop only the
    // current turn, including one recovered before this view was mounted.
    const runs = (await this.storage.listActive()).filter(run => run.conversationId === conversationId);
    const current = runs.find(run => run.state === 'running') ?? runs.find(run => run.state === 'accepted');
    if (!current) return;
    const active = this.activeRuns.get(current.runId);
    if (active) await this.cancelActiveRun(active);
    else await this.runtime.cancelRun(current.runId);
  }

  /** Release host observers and abort every in-flight turn before replacing runtime configuration. */
  public shutdown(): Promise<void> {
    if (this.shutdownCompleted) return Promise.resolve();
    if (!this.shutdownPromise) {
      this.shutdownRequested = true;
      const attempt = this.performShutdown();
      this.shutdownPromise = attempt.catch((error: unknown) => {
        this.shutdownPromise = undefined;
        throw error;
      });
    }
    return this.shutdownPromise;
  }

  public createMessage(
    conversationId: string,
    role: ChatMessage['role'],
    content: string,
  ): Promise<ChatMessage> {
    const messageId = this.idFactory('mobile-agent-message');
    return Promise.resolve({
      content,
      parts: [{ type: 'text', text: content }],
      conversationId,
      lamportClock: 0,
      messageId,
      originNodeId: this.localNodeId,
      originSequence: 0,
      role,
      timestamp: Date.now(),
      turnId: messageId,
    });
  }

  public async sendMessage(
    conversationId: string,
    text: string,
    preparedUserMessage?: ChatMessage,
    signal?: AbortSignal,
    sendMode?: string,
  ): Promise<SendMessageResult> {
    return this.executeMessage(conversationId, text, preparedUserMessage, signal, sendMode);
  }

  /** Execute a coordinator-prepared turn without replacing its durable IDs. */
  public async executePreparedMessage(
    input: PreparedMobileAgentExecution,
    signal?: AbortSignal,
    onAccepted?: () => void,
  ): Promise<SendMessageResult> {
    if (
      input.conversationId.trim() === '' ||
      input.definitionId.trim() === '' ||
      input.turnId.trim() === '' ||
      input.requestId.trim() === '' ||
      typeof input.message !== 'string'
    ) throw new Error('invalid_prepared_mobile_agent_execution');
    const pendingBranch = await this.storage.getPendingConversationBranchReplacement(input.conversationId);
    const replacement = pendingBranch?.messageId === input.turnId ? pendingBranch : undefined;
    if (replacement && replacement.content !== input.message) throw new Error('conversation_branch_replacement_mismatch');
    const userMessage: ChatMessage = {
      ...(input.attachment === undefined ? {} : {
        attachments: [input.attachment],
      }),
      content: input.message,
      parts: [
        ...(input.message === '' ? [] : [{ text: input.message, type: 'text' as const }]),
        ...(input.attachment === undefined ? [] : [{ attachment: input.attachment, type: 'attachment' as const }]),
      ],
      conversationId: input.conversationId,
      lamportClock: 0,
      messageId: input.turnId,
      originNodeId: this.localNodeId,
      originSequence: 0,
      role: 'user',
      timestamp: Date.now(),
      turnId: input.turnId,
      ...(input.wikiTiddlers === undefined || input.wikiTiddlers.length === 0 ? {} : {
        metadata: { wikiTiddlers: input.wikiTiddlers.map(item => ({ ...item })) },
      }),
      ...replacement,
    };
    return this.executeRuntimeTurn(
      input.conversationId,
      input.turnId,
      input.requestId,
      () =>
        this.runtime.sendMessage({
          ...(input.modelConfig && { modelConfig: input.modelConfig }),
          conversationId: input.conversationId,
          message: input.message,
          ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
          requestId: input.requestId,
          requestPeerId: this.localNodeId,
          turnId: input.turnId,
          userMessage: {
            ...(userMessage.attachments === undefined ? {} : { attachments: userMessage.attachments }),
            content: userMessage.content,
            ...(userMessage.metadata === undefined ? {} : { metadata: userMessage.metadata }),
            messageId: userMessage.messageId,
            originNodeId: userMessage.originNodeId,
            parts: userMessage.parts,
            timestamp: userMessage.timestamp,
            turnId: userMessage.turnId,
          },
        }),
      signal,
      onAccepted,
    );
  }

  public async continueConversation(
    conversationId: string,
    requestId: string,
    signal?: AbortSignal,
    modelConfig?: AgentModelConfig,
    onAccepted?: () => void,
  ): Promise<SendMessageResult> {
    signal?.throwIfAborted();
    const page = await this.storage.getMessagePage(conversationId, { limit: 1, maxBytes: 256 * 1024 });
    if (page.reset || !page.items.length) throw new Error('conversation_continue_unavailable');
    return this.executeRuntimeTurn(
      conversationId,
      page.items[0].turnId,
      requestId,
      () => this.runtime.continueConversation({ conversationId, requestId, requestPeerId: this.localNodeId, ...(modelConfig && { modelConfig }) }),
      signal,
      onAccepted,
    );
  }

  public async retryMessage(
    conversationId: string,
    options: RetryMessageOptions,
    signal?: AbortSignal,
    onAccepted?: () => void,
  ): Promise<SendMessageResult> {
    if (
      conversationId.trim() === '' ||
      options.retryTurnId.trim() === '' ||
      options.newTurnId.trim() === '' ||
      options.requestId.trim() === '' ||
      options.retryTurnId === options.newTurnId
    ) throw new Error('invalid_mobile_retry_identity');
    return this.executeRuntimeTurn(
      conversationId,
      options.newTurnId,
      options.requestId,
      async () =>
        (await this.runtime.retryTurn({
          ...(options.modelConfig && { modelConfig: options.modelConfig }),
          conversationId,
          turnId: options.retryTurnId,
          newTurnId: options.newTurnId,
          requestId: options.requestId,
          requestPeerId: this.localNodeId,
        })).handle,
      signal,
      onAccepted,
    );
  }

  private async executeMessage(
    conversationId: string,
    text: string,
    preparedUserMessage?: ChatMessage,
    signal?: AbortSignal,
    sendMode?: string,
  ): Promise<SendMessageResult> {
    signal?.throwIfAborted();
    const userMessage = preparedUserMessage ?? await this.createMessage(conversationId, 'user', text);
    const requestId = this.idFactory('mobile-agent-request');
    return this.executeRuntimeTurn(
      conversationId,
      userMessage.turnId,
      requestId,
      () =>
        this.runtime.sendMessage({
          conversationId,
          message: text,
          ...(sendMode === undefined ? {} : { sendMode }),
          requestId,
          requestPeerId: this.localNodeId,
          turnId: userMessage.turnId,
          userMessage: {
            content: userMessage.content,
            messageId: userMessage.messageId,
            originNodeId: this.localNodeId,
            timestamp: userMessage.timestamp,
            turnId: userMessage.turnId,
            parts: userMessage.parts,
            ...(userMessage.toolCalls === undefined ? {} : { toolCalls: userMessage.toolCalls }),
            ...(userMessage.attachments === undefined ? {} : { attachments: userMessage.attachments }),
            ...(userMessage.detailRef === undefined ? {} : { detailRef: userMessage.detailRef }),
            ...(userMessage.reasoning_content === undefined ? {} : { reasoning_content: userMessage.reasoning_content }),
            ...(userMessage.contentType === undefined ? {} : { contentType: userMessage.contentType }),
            ...(userMessage.hidden === undefined ? {} : { hidden: userMessage.hidden }),
            ...(userMessage.duration === undefined ? {} : { duration: userMessage.duration }),
            ...(userMessage.metadata === undefined ? {} : { metadata: userMessage.metadata }),
          },
        }),
      signal,
    );
  }

  private async executeRuntimeTurn(
    conversationId: string,
    turnId: string,
    requestId: string,
    start: () => Promise<MemeLoopRunHandle>,
    signal?: AbortSignal,
    onAccepted?: () => void,
  ): Promise<SendMessageResult> {
    signal?.throwIfAborted();
    if (this.isShuttingDown()) throw new Error('mobile_agent_runtime_shutting_down');
    const turnMessages: ChatMessage[] = [];
    const unsubscribe = this.onMessage(conversationId, message => {
      if (message.turnId === turnId) turnMessages.push(message);
    });
    const controller = new AbortController();
    let runId: string | undefined;
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('agent_run_cancelled');
      controller.abort(reason);
      const active = runId === undefined ? undefined : this.activeRuns.get(runId);
      if (active?.controller === controller) {
        void this.cancelActiveRun(active, reason).catch((error: unknown) => {
          console.warn('[MobileAgentLoop] Failed to cancel aborted run', { error, runId: active.runId });
        });
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const startPromise = start();
      this.pendingStarts.add(startPromise);
      let handle: MemeLoopRunHandle;
      try {
        handle = await startPromise;
      } finally {
        this.pendingStarts.delete(startPromise);
      }
      const active = { conversationId, controller, runId: handle.runId };
      runId = handle.runId;
      this.activeRuns.set(runId, active);
      if (controller.signal.aborted) {
        const reason = controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('agent_run_cancelled');
        await this.cancelActiveRun(active, reason);
        controller.signal.throwIfAborted();
      }
      onAccepted?.();
      for (;;) {
        const status = await this.runtime.getRunStatus(handle.runId);
        if (!status) throw new Error('mobile_agent_run_status_missing');
        if (terminalState(status.state)) {
          if (status.state === 'failed') {
            const error = new AgentRunFailure(agentRunErrorFromUnknown(status.error));
            return { messages: turnMessages, requestId: handle.requestId, runId: handle.runId, state: 'failed', turnId: handle.turnId, error };
          }
          return {
            messages: turnMessages,
            requestId: handle.requestId,
            runId: handle.runId,
            state: status.state === 'cancelled' ? 'canceled' : 'completed',
            turnId: handle.turnId,
          };
        }
        await waitForPoll(controller.signal);
      }
    } catch (error) {
      const normalized = new AgentRunFailure(agentRunErrorFromUnknown(error));
      return {
        messages: turnMessages,
        requestId,
        runId: '',
        state: 'failed',
        turnId,
        error: normalized,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      unsubscribe();
      const active = runId === undefined ? undefined : this.activeRuns.get(runId);
      if (active?.controller === controller) {
        active.executionSettled = true;
        if (
          !active.cancelRequested ||
          (active.cancelSettled === true && active.cancelError === undefined)
        ) this.activeRuns.delete(active.runId);
      }
    }
  }

  private handleRuntimeUpdate(update: MemeLoopRuntimeUpdate): void {
    if (update.type !== 'agent-step' || update.step.type !== 'thinking') return;
    const data = update.step.data;
    if (data === null || typeof data !== 'object') return;
    const status = (data as Record<string, unknown>).status;
    if (typeof status !== 'string') return;
    this.notifyIsolated(this.onProgressCallbacks.get(update.conversationId), status, 'progress');
  }

  private cancelActiveRun(
    active: {
      cancelError?: unknown;
      cancelPromise?: Promise<void>;
      cancelRequested?: boolean;
      cancelSettled?: boolean;
      conversationId: string;
      controller: AbortController;
      executionSettled?: boolean;
      runId: string;
    },
    reason?: Error,
  ): Promise<void> {
    if (reason && !active.controller.signal.aborted) active.controller.abort(reason);
    if (!active.cancelPromise) {
      active.cancelRequested = true;
      active.cancelSettled = false;
      active.cancelPromise = Promise.resolve()
        .then(() => this.runtime.cancelRun(active.runId))
        .then(() => {
          active.cancelError = undefined;
          active.cancelSettled = true;
          if (active.executionSettled && this.activeRuns.get(active.runId) === active) {
            this.activeRuns.delete(active.runId);
          }
        })
        .catch((error: unknown) => {
          active.cancelError = error;
          active.cancelSettled = true;
          throw error;
        })
        .finally(() => {
          active.cancelPromise = undefined;
        });
    }
    return active.cancelPromise;
  }

  private async performShutdown(): Promise<void> {
    this.goalLifecycle?.();
    await this.goals.suspend();
    const reason = new Error('agent_runtime_reconfigured');
    // A runtime start may not have returned its run handle yet. Wait for those
    // starts before detaching subscriptions so a late handle cannot escape the
    // generation being replaced. `shutdownRequested` prevents new starts while
    // this bounded hand-off is in progress.
    const pendingStarts = [...this.pendingStarts];
    if (pendingStarts.length > 0) await Promise.allSettled(pendingStarts);
    const activeRuns = [...this.activeRuns.entries()];
    // Let core dispose preserve the unclaimed outbox. An explicit cancelRun on
    // an accepted draft would withdraw it permanently before its user event.
    const cancellations = await Promise.allSettled(
      activeRuns.map(async ([runId, active]) => {
        if (!active.cancelRequested && (await this.runtime.getRunStatus(runId))?.state === 'accepted') {
          active.controller.abort(reason);
          return;
        }
        await this.cancelActiveRun(active, reason);
      }),
    );
    const failures: unknown[] = [];
    for (const [index, [runId, active]] of activeRuns.entries()) {
      const result = cancellations[index];
      if (result.status === 'fulfilled') {
        if (this.activeRuns.get(runId) === active && active.cancelError === undefined) {
          this.activeRuns.delete(runId);
        }
      } else {
        failures.push(result.reason ?? new Error(`mobile_agent_shutdown_cancel_failed:${runId}`));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'mobile_agent_shutdown_cancel_failed');
    }

    this.unsubscribeInactive();
    this.inbox.dispose();
    await this.runtime.dispose();
    this.recent.clear();
    for (const unsubscribe of this.progressSubscriptions.values()) unsubscribe();
    this.progressSubscriptions.clear();
    this.onMessageCallbacks.clear();
    this.onProgressCallbacks.clear();
    this.shutdownCompleted = true;
  }

  private notifyIsolated<T>(callbacks: Set<(value: T) => void> | undefined, value: T, kind: string): void {
    if (!callbacks) return;
    for (const callback of callbacks) {
      try {
        callback(value);
      } catch (error) {
        console.warn(`[MobileAgentLoop] ${kind} observer failed`, error);
      }
    }
  }

  private isShuttingDown(): boolean {
    return this.shutdownRequested || this.shutdownCompleted;
  }
}

let singleton: { configurationIdentity: string; service: MobileAgentLoopService } | undefined;
let singletonTransition: Promise<void> = Promise.resolve();

/** Read the process-owned service without creating or reconfiguring it. */
export function getActiveMobileAgentLoopService(): MobileAgentLoopService | undefined {
  return singleton?.service;
}

/**
 * One durable runtime per effective provider/device configuration for the
 * process. Callers may mount and unmount multiple native views without
 * accidentally creating competing runtimes over the same run-state store.
 */
export function getMobileAgentLoopService(
  configurationIdentity: string,
  create: () => MobileAgentLoopService,
): Promise<MobileAgentLoopService> {
  if (configurationIdentity.trim() === '') throw new Error('mobile_agent_runtime_configuration_identity_required');
  const transition = singletonTransition.then(async () => {
    if (singleton?.configurationIdentity === configurationIdentity) return singleton.service;
    const previous = singleton?.service;
    if (previous) {
      await previous.shutdown();
      if (singleton?.service === previous) singleton = undefined;
    }
    const service = create();
    try {
      await service.initializeGoals();
    } catch (error) {
      await service.shutdown();
      throw error;
    }
    singleton = { configurationIdentity, service };
    return service;
  });
  singletonTransition = transition.then(() => undefined, () => undefined);
  return transition;
}

/** Abort the active runtime before clearing its durable conversation store. */
export async function shutdownMobileAgentLoopService(): Promise<void> {
  const transition = singletonTransition.then(async () => {
    const active = singleton?.service;
    if (!active) return;
    await active.shutdown();
    if (singleton?.service === active) singleton = undefined;
  });
  singletonTransition = transition.then(() => undefined, () => undefined);
  await transition;
}
