import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import type { createAgentDeviceRpcClient } from 'memeloop/mobile';
import {
  type AgentAttachmentInput,
  type AgentAttachmentUploadSource,
  type AgentConversationDeleteTurnRequest,
  type AgentConversationDeleteTurnResponse,
  type AgentConversationRetryTurnRequest,
  type AgentConversationRetryTurnResponse,
  type AgentDeviceRpcPendingUserMessage,
  type AgentModelConfig,
  assertAgentModelConfig,
  ATTACHMENT_UPLOAD_LIMITS,
  type AttachmentReference,
  buildAttachmentUploadChunkRequest,
  type ConversationForkRequest,
  RemoteAgentExecutionCoordinator,
  RemoteAgentExecutionError,
  type RemoteAgentExecutionResult,
  type RemoteAgentExecutionSnapshot,
  type RemoteAgentExecutionTarget,
  type WikiTiddlerAttachment,
} from 'memeloop/mobile';

import type { MobileAgentLoopService } from '../../services/AgentLoopService';
import type { MobileAgentStorage } from '../../services/AgentStorageService';
import { saveConversationModel } from './conversationModels';

export type MobileAgentDeviceRpcClient = Pick<
  ReturnType<typeof createAgentDeviceRpcClient>,
  | 'beginAttachmentUpload'
  | 'cancel'
  | 'commitAttachmentUpload'
  | 'deleteTurn'
  | 'getRunStatus'
  | 'retryTurn'
  | 'continueConversation'
  | 'runTurn'
  | 'uploadAttachmentChunk'
>;

export interface MobileRemoteExecutionAdapterOptions {
  createId(): string;
  createRemoteClient(peerId: string): MobileAgentDeviceRpcClient;
  getActiveLocalLoopService(): MobileAgentLoopService | undefined;
  getLocalLoopService(): Promise<MobileAgentLoopService>;
  getDefaultModel?(definitionId: string): Promise<AgentModelConfig | undefined>;
  localPeerId: string;
  storage: MobileAgentStorage;
  syncConversation(peerId: string, conversationId: string, signal: AbortSignal): Promise<void>;
}

interface ActiveRemoteRun {
  readonly client: MobileAgentDeviceRpcClient;
  readonly conversationId: string;
  readonly peerId: string;
  readonly runId: string;
}

interface MutationResult {
  readonly fingerprint: string;
  readonly value: AgentConversationDeleteTurnResponse | AgentConversationRetryTurnResponse;
}

const MAX_MUTATION_RESULTS = 4_096;

function targetFingerprint(target: RemoteAgentExecutionTarget): string {
  return target.kind === 'local' ? 'local' : `remote:${target.peerId}`;
}

function safeRemoteRunError(error: unknown): Error {
  return error instanceof Error ? error : new Error('mobile_remote_run_failed');
}

function sameAttachmentReference(left: AttachmentReference, right: AttachmentReference): boolean {
  return left.contentHash === right.contentHash &&
    left.filename === right.filename &&
    left.mimeType === right.mimeType &&
    left.size === right.size;
}

function attachmentOperationRequestId(executionRequestId: string, suffix: string): string {
  return `mobile-attachment:${bytesToHex(sha256(new TextEncoder().encode(executionRequestId)))}:${suffix}`;
}

async function waitForRemoteRun(
  client: MobileAgentDeviceRpcClient,
  runId: string,
  signal: AbortSignal,
  syncProgress: () => Promise<void>,
): Promise<void> {
  let failures = 0;
  for (;;) {
    signal.throwIfAborted();
    let response: Awaited<ReturnType<MobileAgentDeviceRpcClient['getRunStatus']>>;
    try {
      response = await client.getRunStatus({ runId }, { signal });
      signal.throwIfAborted();
      if (response.status?.state === 'running' || response.status?.state === 'accepted') await syncProgress();
      failures = 0;
    } catch {
      signal.throwIfAborted();
      await waitForNextPoll(Math.min(500 * 2 ** failures++, 15_000), signal);
      continue;
    }
    const { status } = response;
    if (!status) throw new Error('mobile_remote_run_status_missing');
    if (status.state === 'completed' || status.state === 'cancelled') return;
    if (status.state === 'failed') throw safeRemoteRunError(status.error);
    await waitForNextPoll(500, signal);
  }
}

function waitForNextPoll(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason instanceof Error ? signal.reason : new Error('mobile_remote_run_cancelled'));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Mobile ports for the shared Core coordinator. This adapter owns transport
 * handles only; target generations, operation queues, retry idempotency and
 * public snapshots remain exclusively in RemoteAgentExecutionCoordinator.
 */
export class MobileRemoteExecutionAdapter {
  private readonly activeRemoteRuns = new Map<string, ActiveRemoteRun & { poll: AbortController }>();
  private readonly pendingAdmissions = new Map<string, AbortController>();
  private readonly branchAcceptances = new Map<string, () => void>();
  private readonly coordinator: RemoteAgentExecutionCoordinator;
  private readonly mutationResults = new Map<string, MutationResult>();

  public constructor(private readonly options: MobileRemoteExecutionAdapterOptions) {
    this.coordinator = new RemoteAgentExecutionCoordinator({
      allowConcurrentSends: true,
      localPeerId: options.localPeerId,
      createId: () => options.createId(),
      executeLocal: async (request, callOptions) => {
        const attachment = await this.resolveLocalAttachment(
          request.provenance.conversationId,
          request.provenance.requestId,
          request.attachment,
          callOptions.signal,
        );
        const service = await options.getLocalLoopService();
        callOptions.signal.throwIfAborted();
        const result = await service.executePreparedMessage(
          {
            ...request.provenance,
            ...(request.modelConfig && { modelConfig: request.modelConfig }),
            ...(request.sendMode === undefined ? {} : { sendMode: request.sendMode }),
            ...(attachment === undefined ? {} : { attachment }),
            message: request.message,
            ...(request.wikiTiddlers === undefined ? {} : { wikiTiddlers: request.wikiTiddlers }),
          },
          callOptions.signal,
          () => {
            this.branchAcceptances.get(request.provenance.requestId)?.();
            callOptions.onRunAccepted?.();
          },
        );
        if (result.error) throw result.error;
        return { runId: result.runId };
      },
      executeRemote: async (request, callOptions) => {
        if (request.target.kind !== 'remote') throw new Error('mobile_remote_target_required');
        const client = options.createRemoteClient(request.target.peerId);
        const attachment = await this.resolveRemoteAttachment(
          request.provenance.conversationId,
          request.provenance.requestId,
          request.attachment,
          client,
          callOptions.signal,
        );
        const replacement = await options.storage.getPendingConversationBranchReplacement(request.provenance.conversationId);
        let pending = this.pendingUserMessage(request.message, attachment, request.wikiTiddlers);
        if (replacement?.turnId === request.provenance.turnId) {
          if (replacement.content !== request.message) throw new Error('conversation_branch_replacement_changed');
          const { messageId: _messageId, turnId: _turnId, originNodeId: _originNodeId, timestamp: _timestamp, ...userMessage } = replacement;
          pending = { userMessage };
        }
        // Keep the admission reply even if stop is pressed in flight. A late
        // run must be cancelled by its own handle, not by conversation.
        callOptions.signal.throwIfAborted();
        const accepted = await client.runTurn({
          ...(request.modelConfig && { modelConfig: request.modelConfig }),
          conversationId: request.provenance.conversationId,
          definitionId: request.provenance.definitionId,
          message: request.message,
          ...(request.sendMode === undefined ? {} : { sendMode: request.sendMode }),
          requestId: request.provenance.requestId,
          turnId: request.provenance.turnId,
          ...pending,
        });
        await this.trackRemoteRun(
          {
            client,
            conversationId: request.provenance.conversationId,
            peerId: request.target.peerId,
            runId: accepted.runId,
          },
          callOptions.signal,
          () => {
            this.branchAcceptances.get(request.provenance.requestId)?.();
            callOptions.onRunAccepted?.();
          },
        );
        return { runId: accepted.runId };
      },
      continueLocal: async (request, callOptions) => {
        const { conversationId, requestId } = request.provenance;
        const result = await this.withAdmission(conversationId, callOptions.signal, async (signal, accepted) => {
          const service = await options.getLocalLoopService();
          signal.throwIfAborted();
          return service.continueConversation(conversationId, requestId, signal, request.modelConfig, accepted);
        });
        if (result.error) throw result.error;
        return { runId: result.runId };
      },
      continueRemote: async (request, callOptions) => {
        if (request.target.kind !== 'remote') throw new Error('mobile_remote_target_required');
        const { peerId } = request.target;
        const { conversationId, requestId } = request.provenance;
        const client = options.createRemoteClient(peerId);
        return this.withAdmission(conversationId, callOptions.signal, async (signal, accepted) => {
          const { runId } = await client.continueConversation({
            ...(request.modelConfig && { modelConfig: request.modelConfig }),
            conversationId,
            requestId,
          }, { signal: callOptions.signal });
          await this.trackRemoteRun({ client, conversationId, peerId, runId }, signal, accepted);
          return { runId };
        });
      },
      retryLocal: async (request, callOptions) => {
        const result = await this.withAdmission(request.provenance.conversationId, callOptions.signal, async (signal, accepted) => {
          const service = await options.getLocalLoopService();
          signal.throwIfAborted();
          return service.retryMessage(
            request.provenance.conversationId,
            {
              ...(request.modelConfig && { modelConfig: request.modelConfig }),
              newTurnId: request.provenance.turnId,
              requestId: request.provenance.requestId,
              retryTurnId: request.sourceTurnId,
            },
            signal,
            accepted,
          );
        });
        if (result.error) throw result.error;
        const response = await this.localRetryResponse(
          request.provenance.conversationId,
          request.sourceTurnId,
          result.runId,
          request.provenance.requestId,
          request.provenance.turnId,
        );
        this.rememberMutation(
          request.provenance.requestId,
          this.retryFingerprint(request.target, request.provenance.conversationId, request.sourceTurnId, request.provenance.turnId),
          response,
        );
        return { runId: result.runId };
      },
      retryRemote: async (request, callOptions) => {
        if (request.target.kind !== 'remote') throw new Error('mobile_remote_target_required');
        const { peerId } = request.target;
        const { conversationId, definitionId, turnId, requestId } = request.provenance;
        const client = options.createRemoteClient(peerId);
        const response = await this.withAdmission(conversationId, callOptions.signal, async (signal, accepted) => {
          const handle = await client.retryTurn({
            ...(request.modelConfig && { modelConfig: request.modelConfig }),
            conversationId,
            definitionId,
            newTurnId: turnId,
            requestId,
            turnId: request.sourceTurnId,
          }, { signal: callOptions.signal });
          await this.trackRemoteRun({ client, conversationId, peerId, runId: handle.runId }, signal, accepted);
          return handle;
        });
        this.rememberMutation(
          request.provenance.requestId,
          this.retryFingerprint(request.target, request.provenance.conversationId, request.sourceTurnId, request.provenance.turnId),
          response,
        );
        return { runId: response.runId };
      },
      deleteLocal: async (request) => {
        const tombstone = await options.storage.deleteTurn(
          request.provenance.conversationId,
          request.provenance.turnId,
          options.localPeerId,
        );
        const response: AgentConversationDeleteTurnResponse = {
          ok: true,
          conversationId: request.provenance.conversationId,
          requestId: request.provenance.requestId,
          tombstone,
          turnId: request.provenance.turnId,
        };
        this.rememberMutation(request.provenance.requestId, this.deleteFingerprint(request.target, request.provenance.conversationId, request.provenance.turnId), response);
        return { ok: true };
      },
      deleteRemote: async (request, callOptions) => {
        if (request.target.kind !== 'remote') throw new Error('mobile_remote_target_required');
        const response = await options.createRemoteClient(request.target.peerId).deleteTurn({
          conversationId: request.provenance.conversationId,
          requestId: request.provenance.requestId,
          turnId: request.provenance.turnId,
        }, { signal: callOptions.signal });
        this.rememberMutation(request.provenance.requestId, this.deleteFingerprint(request.target, request.provenance.conversationId, request.provenance.turnId), response);
        return { ok: true };
      },
      cancelLocal: async (request) => {
        if (this.stopPendingAdmission(request.provenance.conversationId)) return;
        await options.getActiveLocalLoopService()?.cancel(request.provenance.conversationId);
      },
      cancelRemote: async (request, { signal }) => {
        if (request.target.kind !== 'remote') throw new Error('mobile_remote_target_required');
        if (this.stopPendingAdmission(request.provenance.conversationId)) return;
        const { peerId } = request.target;
        const runs = [...this.activeRemoteRuns.values()].filter(run => run.conversationId === request.provenance.conversationId && run.peerId === peerId);
        // A single remote turn can be stopped even if its status poll is stuck.
        // For overlapping sends, never mistake a queued draft for the running turn.
        let current = runs.at(0);
        if (runs.length > 1) {
          const statuses = await Promise.all(runs.map(async run => ({ run, ...(await run.client.getRunStatus({ runId: run.runId }, { signal })) })));
          current = statuses.find(item => item.status?.state === 'running')?.run;
        }
        if (current && this.activeRemoteRuns.get(current.runId) === current) {
          await current.client.cancel({ runId: current.runId });
          current.poll.abort();
        }
      },
      syncConversation: (peerId, conversationId, callOptions) => options.syncConversation(peerId, conversationId, callOptions.signal),
      onListenerError: error => {
        console.warn('[MobileAgentExecution] snapshot observer failed', error);
      },
    });
  }

  public readonly getSnapshot = (conversationId: string): RemoteAgentExecutionSnapshot => this.coordinator.getSnapshot(conversationId);

  public subscribe(conversationId: string, listener: () => void): () => void {
    return this.coordinator.subscribe(snapshot => {
      if (snapshot.conversationId === conversationId) listener();
    });
  }

  public switchTarget(conversationId: string, target: RemoteAgentExecutionTarget): void {
    const current = this.coordinator.getSnapshot(conversationId).target;
    if (current?.kind === 'local' && target.kind === 'local') return;
    if (current?.kind === 'remote' && target.kind === 'remote' && current.peerId === target.peerId) return;
    this.coordinator.switchTarget(conversationId, target);
  }

  public async execute(
    conversationId: string,
    message: string,
    attachment?: AgentAttachmentInput,
    wikiTiddlers?: readonly WikiTiddlerAttachment[],
    signal?: AbortSignal,
    sendMode?: string,
    onRunAccepted?: () => void,
  ): Promise<RemoteAgentExecutionResult> {
    const { generation } = this.coordinator.getSnapshot(conversationId);
    const { definitionId, modelConfig } = await this.executionSelection(conversationId, generation, signal);
    const target = this.currentTarget(conversationId, generation);
    // Once admitted, only an explicit cancel or target change owns the run lifetime.
    return this.coordinator.execute({
      target,
      ...(modelConfig && { modelConfig }),
      provenance: this.coordinator.prepareProvenance({
        conversationId,
        definitionId,
      }),
      message,
      ...(sendMode === undefined ? {} : { sendMode }),
      ...(attachment === undefined ? {} : { attachment }),
      ...(wikiTiddlers === undefined ? {} : { wikiTiddlers }),
    }, { onRunAccepted });
  }

  /** Resume the staged branch through the same coordinator and durable turn identity. */
  public startBranch(request: ConversationForkRequest): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.branchAcceptances.set(request.requestId, resolve);
      void this.executeBranch(request).then(() => {
        resolve();
      }, reject).finally(() => {
        this.branchAcceptances.delete(request.requestId);
      });
    });
  }

  public async executeBranch(request: ConversationForkRequest): Promise<RemoteAgentExecutionResult> {
    const { generation } = this.coordinator.getSnapshot(request.targetConversationId);
    const conversation = await this.executionSelection(request.targetConversationId, generation);
    const target = this.currentTarget(request.targetConversationId, generation);
    return this.coordinator.execute({
      target,
      ...(conversation.modelConfig && { modelConfig: conversation.modelConfig }),
      provenance: this.coordinator.prepareProvenance({
        conversationId: request.targetConversationId,
        definitionId: conversation.definitionId,
        requestId: request.requestId,
        turnId: request.replacementMessageId,
      }),
      message: request.text,
    });
  }

  public async continueConversation(conversationId: string, requestId: string, signal?: AbortSignal): Promise<void> {
    const { generation } = this.coordinator.getSnapshot(conversationId);
    const { definitionId, modelConfig } = await this.executionSelection(conversationId, generation, signal);
    this.currentTarget(conversationId, generation);
    const page = await this.options.storage.getMessagePage(conversationId, { limit: 1, direction: 'backward', maxBytes: 256 * 1024 });
    signal?.throwIfAborted();
    const target = this.currentTarget(conversationId, generation);
    if (page.reset || !page.items.length) throw new Error('conversation_continue_unavailable');
    // Like send and retry, the screen owns preflight only. Its session signal
    // is aborted on navigation even when the durable turn is still running.
    await this.coordinator.continueConversation({
      target,
      ...(modelConfig && { modelConfig }),
      provenance: this.coordinator.prepareProvenance({
        conversationId,
        definitionId,
        requestId,
        turnId: page.items[0].turnId,
      }),
    });
  }

  public async retry(
    request: AgentConversationRetryTurnRequest,
    signal?: AbortSignal,
  ): Promise<AgentConversationRetryTurnResponse> {
    const { generation } = this.coordinator.getSnapshot(request.conversationId);
    const { definitionId, modelConfig } = await this.executionSelection(request.conversationId, generation, signal);
    const target = this.currentTarget(request.conversationId, generation);
    const fingerprint = this.retryFingerprint(target, request.conversationId, request.turnId, request.newTurnId);
    await this.coordinator.retry({
      target,
      ...(modelConfig && { modelConfig }),
      provenance: this.coordinator.prepareProvenance({
        conversationId: request.conversationId,
        definitionId,
        requestId: request.requestId,
        turnId: request.newTurnId,
      }),
      sourceTurnId: request.turnId,
    });
    return this.requireMutation(request.requestId, fingerprint, 'retry');
  }

  public async delete(
    request: AgentConversationDeleteTurnRequest,
    signal?: AbortSignal,
  ): Promise<AgentConversationDeleteTurnResponse> {
    const { generation } = this.coordinator.getSnapshot(request.conversationId);
    const definitionId = await this.definitionId(request.conversationId, signal);
    const target = this.currentTarget(request.conversationId, generation);
    const fingerprint = this.deleteFingerprint(target, request.conversationId, request.turnId);
    await this.coordinator.delete({
      target,
      provenance: this.coordinator.prepareProvenance({
        conversationId: request.conversationId,
        definitionId,
        requestId: request.requestId,
        turnId: request.turnId,
      }),
    }, { signal });
    return this.requireMutation(request.requestId, fingerprint, 'delete');
  }

  public async cancel(conversationId: string, signal?: AbortSignal): Promise<void> {
    const snapshot = this.coordinator.getSnapshot(conversationId);
    const provenance = snapshot.provenance ?? this.coordinator.prepareProvenance({
      conversationId,
      definitionId: await this.definitionId(conversationId, signal),
    });
    const target = this.currentTarget(conversationId, snapshot.generation);
    await this.coordinator.cancel({ target, provenance }, { signal });
  }

  private async executionSelection(conversationId: string, generation: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const metadata = await this.options.storage.getConversationMeta(conversationId);
    if (!metadata) throw new Error(`mobile_conversation_not_found:${conversationId}`);
    const override = metadata.instanceDelta?.modelConfig;
    if (override !== undefined) assertAgentModelConfig(override);
    let modelConfig = override ?? await this.options.getDefaultModel?.(metadata.definitionId);
    signal?.throwIfAborted();
    // Pin an implicit default before the first remote sync. A later device
    // opening this conversation must see the same owner, not its own default.
    if (override === undefined && modelConfig?.ownerPeerId && this.currentTarget(conversationId, generation).kind === 'remote') {
      modelConfig = await saveConversationModel(
        this.options.storage,
        conversationId,
        this.options.localPeerId,
        modelConfig,
        `mobile-model:${this.options.createId()}`,
        { onlyIfUnset: true },
      );
      signal?.throwIfAborted();
    }
    return { definitionId: metadata.definitionId, modelConfig };
  }

  private async definitionId(conversationId: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const metadata = await this.options.storage.getConversationMeta(conversationId);
    signal?.throwIfAborted();
    if (!metadata) throw new Error('mobile_conversation_not_found');
    return metadata.definitionId;
  }

  public async dispose(): Promise<void> {
    await this.coordinator.dispose();
    const active = [...this.activeRemoteRuns.values()];
    this.activeRemoteRuns.clear();
    await Promise.all(active.map(run => run.client.cancel({ runId: run.runId }).catch(() => undefined)));
    this.mutationResults.clear();
  }

  private async resolveLocalAttachment(
    conversationId: string,
    executionRequestId: string,
    attachment: AgentAttachmentInput | undefined,
    signal: AbortSignal,
  ): Promise<AttachmentReference | undefined> {
    if (!attachment) return undefined;
    if (attachment.kind === 'committed') {
      const contentHash = attachment.reference.contentHash;
      if (!await this.options.storage.conversationReferencesAttachment(conversationId, contentHash, { signal })) {
        throw new Error('mobile_committed_attachment_not_owned');
      }
      const stored = await this.options.storage.getAttachment(contentHash, { signal });
      if (
        !stored || !sameAttachmentReference(stored, attachment.reference) ||
        !await this.options.storage.verifyAttachment(contentHash, { signal })
      ) {
        throw new Error('mobile_committed_attachment_not_owned');
      }
      return stored;
    }
    const begin = await this.options.storage.beginAttachmentUpload({
      conversationId,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      requestId: attachmentOperationRequestId(executionRequestId, 'begin'),
      totalBytes: attachment.totalBytes,
    }, { ownerPeerId: this.options.localPeerId, signal });
    let committed = false;
    try {
      const digest = await this.streamAttachmentSource(
        attachment,
        Math.min(begin.maxChunkBytes, ATTACHMENT_UPLOAD_LIMITS.chunkBytes),
        signal,
        async (offset, bytes, chunkIndex) => {
          await this.options.storage.writeAttachmentUploadChunk({
            byteLength: bytes.byteLength,
            conversationId,
            data: bytes,
            offset,
            requestId: attachmentOperationRequestId(executionRequestId, `chunk:${chunkIndex}`),
            uploadId: begin.uploadId,
          }, { ownerPeerId: this.options.localPeerId, signal });
        },
      );
      const response = await this.options.storage.commitAttachmentUpload({
        conversationId,
        requestId: attachmentOperationRequestId(executionRequestId, 'commit'),
        sha256: digest,
        size: attachment.totalBytes,
        uploadId: begin.uploadId,
      }, { ownerPeerId: this.options.localPeerId, signal });
      committed = true;
      return response.attachment;
    } finally {
      if (!committed) {
        await this.options.storage.abortAttachmentUpload(
          begin.uploadId,
          conversationId,
          this.options.localPeerId,
        ).catch(() => undefined);
      }
    }
  }

  private async resolveRemoteAttachment(
    conversationId: string,
    executionRequestId: string,
    attachment: AgentAttachmentInput | undefined,
    client: MobileAgentDeviceRpcClient,
    signal: AbortSignal,
  ): Promise<AttachmentReference | undefined> {
    if (!attachment) return undefined;
    const source = attachment.kind === 'committed'
      ? await this.resolveCommittedAttachmentSource(conversationId, attachment, signal)
      : attachment;
    const begin = await client.beginAttachmentUpload({
      conversationId,
      filename: source.filename,
      mimeType: source.mimeType,
      requestId: attachmentOperationRequestId(executionRequestId, 'begin'),
      totalBytes: source.totalBytes,
    }, { signal });
    const digest = await this.streamAttachmentSource(
      source,
      Math.min(begin.maxChunkBytes, ATTACHMENT_UPLOAD_LIMITS.chunkBytes, 512 * 1024),
      signal,
      async (offset, bytes, chunkIndex) => {
        const chunk = await buildAttachmentUploadChunkRequest({
          conversationId,
          data: bytes,
          offset,
          requestId: attachmentOperationRequestId(executionRequestId, `chunk:${chunkIndex}`),
          uploadId: begin.uploadId,
        });
        await client.uploadAttachmentChunk(chunk, { signal });
      },
    );
    const response = await client.commitAttachmentUpload({
      conversationId,
      requestId: attachmentOperationRequestId(executionRequestId, 'commit'),
      sha256: digest,
      size: source.totalBytes,
      uploadId: begin.uploadId,
    }, { signal });
    return response.attachment;
  }

  private async resolveCommittedAttachmentSource(
    conversationId: string,
    attachment: Extract<AgentAttachmentInput, { kind: 'committed' }>,
    signal: AbortSignal,
  ): Promise<AgentAttachmentUploadSource> {
    const contentHash = attachment.reference.contentHash;
    if (!await this.options.storage.conversationReferencesAttachment(conversationId, contentHash, { signal })) {
      throw new Error('mobile_committed_attachment_not_owned');
    }
    const stored = await this.options.storage.getAttachment(contentHash, { signal });
    if (
      !stored || !sameAttachmentReference(stored, attachment.reference) ||
      !await this.options.storage.verifyAttachment(contentHash, { signal })
    ) {
      throw new Error('mobile_committed_attachment_not_owned');
    }
    return {
      kind: 'source',
      filename: stored.filename,
      mimeType: stored.mimeType,
      totalBytes: stored.size,
      readChunk: (offset, maxBytes, options = {}) =>
        this.options.storage.readAttachmentRange(
          contentHash,
          offset,
          maxBytes,
          { signal: options.signal },
        ),
    };
  }

  private async streamAttachmentSource(
    source: AgentAttachmentUploadSource,
    maxChunkBytes: number,
    signal: AbortSignal,
    write: (offset: number, bytes: Uint8Array, chunkIndex: number) => Promise<void>,
  ): Promise<string> {
    if (
      !Number.isSafeInteger(source.totalBytes) || source.totalBytes < 0 ||
      source.totalBytes > ATTACHMENT_UPLOAD_LIMITS.totalBytes ||
      !Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1 || maxChunkBytes > ATTACHMENT_UPLOAD_LIMITS.chunkBytes
    ) throw new Error('mobile_attachment_source_invalid');
    const hasher = sha256.create();
    let chunkIndex = 0;
    let offset = 0;
    while (offset < source.totalBytes) {
      signal.throwIfAborted();
      const requestedBytes = Math.min(maxChunkBytes, source.totalBytes - offset);
      const bytes = await source.readChunk(offset, requestedBytes, { signal });
      signal.throwIfAborted();
      if (!bytes || bytes.byteLength === 0 || bytes.byteLength > requestedBytes) {
        throw new Error('mobile_attachment_source_range_invalid');
      }
      await write(offset, bytes, chunkIndex);
      hasher.update(bytes);
      offset += bytes.byteLength;
      chunkIndex += 1;
    }
    const digest = `sha256:${bytesToHex(hasher.digest())}`;
    if (source.sha256 !== undefined && source.sha256 !== digest) throw new Error('mobile_attachment_source_hash_mismatch');
    return digest;
  }

  private pendingUserMessage(
    message: string,
    attachment: AttachmentReference | undefined,
    wikiTiddlers: readonly WikiTiddlerAttachment[] | undefined,
  ): { userMessage?: AgentDeviceRpcPendingUserMessage } {
    if (!attachment && (!wikiTiddlers || wikiTiddlers.length === 0)) return {};
    return {
      userMessage: {
        ...(attachment === undefined ? {} : {
          attachments: [attachment],
          parts: [
            ...(message === '' ? [] : [{ text: message, type: 'text' as const }]),
            { attachment, type: 'attachment' as const },
          ],
        }),
        content: message,
        ...(wikiTiddlers === undefined || wikiTiddlers.length === 0 ? {} : {
          metadata: { wikiTiddlers: wikiTiddlers.map(item => ({ ...item })) },
        }),
      },
    };
  }

  private currentTarget(conversationId: string, expectedGeneration: number): RemoteAgentExecutionTarget {
    const { target, generation } = this.coordinator.getSnapshot(conversationId);
    if (generation !== expectedGeneration) throw new RemoteAgentExecutionError('STALE_OPERATION', false);
    if (!target) throw new Error('mobile_agent_execution_target_not_selected');
    return target;
  }

  // Core serializes continue/retry per conversation but treats them as dispatched
  // before their run IDs arrive. Stop must not discard a late RPC receipt;
  // only the coordinator's target/lifetime signal belongs on the transport.
  private async withAdmission<T>(
    conversationId: string,
    signal: AbortSignal,
    start: (signal: AbortSignal, accepted: () => void) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const stop = new AbortController();
    this.pendingAdmissions.set(conversationId, stop);
    const accepted = () => {
      if (this.pendingAdmissions.get(conversationId) === stop) this.pendingAdmissions.delete(conversationId);
    };
    try {
      const result = await start(AbortSignal.any([signal, stop.signal]), accepted);
      stop.signal.throwIfAborted();
      return result;
    } finally {
      accepted();
    }
  }

  private stopPendingAdmission(conversationId: string): boolean {
    const pending = this.pendingAdmissions.get(conversationId);
    pending?.abort(new RemoteAgentExecutionError('CANCELLED', false));
    return !!pending;
  }

  private async trackRemoteRun(input: ActiveRemoteRun, signal: AbortSignal, onAccepted?: () => void): Promise<void> {
    const poll = new AbortController();
    // A transport may still be waiting on a non-abortable lookup. Once Stop
    // succeeds, release the coordinator without waiting for that read to return.
    let release!: () => void;
    const stopped = new Promise<void>(resolve => {
      release = resolve;
    });
    poll.signal.addEventListener('abort', release, { once: true });
    const abort = () => {
      poll.abort(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    const run = { ...input, poll };
    this.activeRemoteRuns.set(run.runId, run);
    try {
      signal.throwIfAborted();
      onAccepted?.();
      await Promise.race([
        waitForRemoteRun(run.client, run.runId, poll.signal, () => this.options.syncConversation(run.peerId, run.conversationId, poll.signal)),
        stopped,
      ]);
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted || !poll.signal.aborted) throw error;
    } finally {
      poll.signal.removeEventListener('abort', release);
      signal.removeEventListener('abort', abort);
      if (this.activeRemoteRuns.get(run.runId) === run) {
        this.activeRemoteRuns.delete(run.runId);
        if (signal.aborted) await run.client.cancel({ runId: run.runId }).catch(() => undefined);
      }
    }
  }

  private async localRetryResponse(
    conversationId: string,
    sourceTurnId: string,
    runId: string,
    requestId: string,
    newTurnId: string,
  ): Promise<AgentConversationRetryTurnResponse> {
    const [tombstone, userEvent] = await Promise.all([
      this.options.storage.getConversationEventById(conversationId, `tombstone:retry:${runId}`),
      this.options.storage.getConversationEventById(conversationId, newTurnId),
    ]);
    if (tombstone?.kind !== 'tombstone' || tombstone.targetTurnId !== sourceTurnId || userEvent?.kind !== 'message') {
      throw new Error('mobile_atomic_retry_events_missing');
    }
    return {
      ok: true,
      conversationId,
      requestId,
      runId,
      state: 'accepted',
      tombstone,
      turnId: newTurnId,
      userEvent,
    };
  }

  private rememberMutation(requestId: string, fingerprint: string, value: MutationResult['value']): void {
    const existing = this.mutationResults.get(requestId);
    if (existing && existing.fingerprint !== fingerprint) throw new Error('mobile_agent_mutation_request_id_conflict');
    this.mutationResults.delete(requestId);
    this.mutationResults.set(requestId, { fingerprint, value });
    while (this.mutationResults.size > MAX_MUTATION_RESULTS) {
      const oldest = this.mutationResults.keys().next().value;
      if (oldest === undefined) break;
      this.mutationResults.delete(oldest);
    }
  }

  private requireMutation(
    requestId: string,
    fingerprint: string,
    kind: 'retry',
  ): AgentConversationRetryTurnResponse;
  private requireMutation(
    requestId: string,
    fingerprint: string,
    kind: 'delete',
  ): AgentConversationDeleteTurnResponse;
  private requireMutation(
    requestId: string,
    fingerprint: string,
    kind: 'delete' | 'retry',
  ): MutationResult['value'] {
    const result = this.mutationResults.get(requestId);
    if (!result || result.fingerprint !== fingerprint) throw new Error('mobile_agent_mutation_result_missing');
    if (kind === 'retry' && !('runId' in result.value)) throw new Error('mobile_agent_mutation_result_kind_mismatch');
    if (kind === 'delete' && 'runId' in result.value) throw new Error('mobile_agent_mutation_result_kind_mismatch');
    this.mutationResults.delete(requestId);
    this.mutationResults.set(requestId, result);
    return result.value;
  }

  private retryFingerprint(
    target: RemoteAgentExecutionTarget,
    conversationId: string,
    sourceTurnId: string,
    newTurnId: string,
  ): string {
    return JSON.stringify(['retry', targetFingerprint(target), conversationId, sourceTurnId, newTurnId]);
  }

  private deleteFingerprint(
    target: RemoteAgentExecutionTarget,
    conversationId: string,
    turnId: string,
  ): string {
    return JSON.stringify(['delete', targetFingerprint(target), conversationId, turnId]);
  }
}

export function mobileExecutionTarget(targetId: string): RemoteAgentExecutionTarget {
  if (targetId === 'local') return { kind: 'local' };
  if (targetId.startsWith('peer:') && targetId.length > 'peer:'.length) {
    return { kind: 'remote', peerId: targetId.slice('peer:'.length) };
  }
  throw new Error('invalid_mobile_agent_execution_target');
}
